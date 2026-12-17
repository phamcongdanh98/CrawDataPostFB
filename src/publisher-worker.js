const config = require('./config');
const db = require('./db');
const { getBrowserContext, closeBrowserContext, checkPageLogin, extractFacebookCookies, invalidateCookieCache } = require('./facebook-browser');
const { detectPublisher, detectPublisherFastHttp } = require('./publisher-detector');
const { sleep, getRandomDelay, truncate } = require('./utils');

// Trạng thái Job toàn cục trong bộ nhớ (In-memory state cho Dashboard polling)
const jobState = {
  isRunning: false,
  total: 0,
  processed: 0,
  found: 0,
  notFound: 0,
  errors: 0,
  currentPostMessage: '',
  currentPublisher: '',
  lastStatus: '',
  error: null,
  startTime: null,
  stopRequested: false
};

function getJobState() {
  return { ...jobState };
}

function resetJobState() {
  jobState.isRunning = false;
  jobState.total = 0;
  jobState.processed = 0;
  jobState.found = 0;
  jobState.notFound = 0;
  jobState.errors = 0;
  jobState.currentPostMessage = '';
  jobState.currentPublisher = '';
  jobState.lastStatus = '';
  jobState.error = null;
  jobState.startTime = null;
  jobState.stopRequested = false;
}

function stopJob() {
  if (jobState.isRunning) {
    jobState.stopRequested = true;
    console.log('[Worker] Đã gửi yêu cầu dừng tiến trình crawl.');
  }
}

function getCandidateUrls(post) {
  const urls = [];
  const parts = (post.id || '').split('_');
  const pageId = post.page_id || parts[0];
  const storyFbid = parts[1];

  // 1. Ưu tiên tuyệt đối: permalink.php?story_fbid=...&id=...
  // Đây là URL quản trị Fanpage chuẩn của Facebook luôn hiển thị nhãn "Người đăng / Published by" ngay ở lần tải đầu tiên
  if (pageId && storyFbid) {
    urls.push(`https://www.facebook.com/permalink.php?story_fbid=${storyFbid}&id=${pageId}`);
  }

  // 2. URL dạng /{pageId}/posts/{id}: các bài cũ (ảnh album, substory) không mở được bằng permalink.php
  //    nhưng mở được bằng URL này
  if (pageId && storyFbid) {
    urls.push(`https://www.facebook.com/${pageId}/posts/${storyFbid}`);
  }

  // 3. URL dự phòng permalink_url từ Graph API nếu không có storyFbid hoặc cần fallback
  if (post.permalink_url && !urls.includes(post.permalink_url)) {
    urls.push(post.permalink_url);
  }

  return urls;
}

const POST_ATTEMPT_TIMEOUT_MS = 45000;
const PAGE_RECYCLE_INTERVAL = 35; // Tái chế tab Chromium sau mỗi 35 bài để giải phóng V8 heap & chống lag GC

/**
 * Đóng tab an toàn với timeout ngắn để tránh treo khi renderer bị đóng băng
 */
async function safeClosePage(page) {
  if (!page) return;
  try {
    await Promise.race([
      page.close(),
      sleep(2000)
    ]);
  } catch (e) {}
}

/**
 * Thực thi một tác vụ bất đồng bộ với giới hạn thời gian cứng
 */
async function runWithTimeout(promise, timeoutMs, timeoutMessage) {
  let timer = null;
  try {
    return await Promise.race([
      promise,
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error(timeoutMessage)), timeoutMs);
      })
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Xử lý một bài viết đơn lẻ
 */
async function processSinglePost(pageOrContext, post, options = {}) {
  let page = null;
  let shouldClose = false;
  let result = null;

  try {
    if (typeof pageOrContext.newPage === 'function') {
      page = await pageOrContext.newPage();
      shouldClose = true;
    } else {
      page = pageOrContext;
    }

    page.setDefaultTimeout(25000);
    page.setDefaultNavigationTimeout(25000);

    const urls = getCandidateUrls(post);

    for (let i = 0; i < urls.length; i++) {
      if (typeof options.shouldStop === 'function' && options.shouldStop()) {
        return { status: 'ERROR', reason: 'Đã dừng theo yêu cầu người dùng' };
      }

      const targetUrl = urls[i];
      let pageLoaded = true;
      try {
        await page.goto(targetUrl, { waitUntil: 'domcontentloaded', timeout: 20000 });
      } catch (gotoErr) {
        pageLoaded = false;
        console.warn(`[Publisher] Cảnh báo kết nối: ${gotoErr.message}. Tiếp tục trích xuất...`);
      }

      // Chỉ quét DOM lấy tương tác khi bài chưa có số liệu từ Graph API (tiết kiệm hàng nghìn phép duyệt DOM)
      const needMetrics = options.extractMetrics !== undefined
        ? Boolean(options.extractMetrics)
        : ((post.likes_count || 0) === 0 && (post.comments_count || 0) === 0 && (post.shares_count || 0) === 0);

      // Chạy detector trích xuất publisher
      result = await detectPublisher(page, {
        postId: post.id,
        extractMetrics: needMetrics
      });

      // Dừng ngay việc tải tiếp ảnh/comment/script ngầm của Facebook sau khi đã trích xuất xong
      await page.evaluate(() => { try { window.stop(); } catch (e) {} }).catch(() => {});

      if (result.status === 'FOUND' || result.status === 'LOGIN_REQUIRED' || result.status === 'POST_UNAVAILABLE') {
        break;
      }

      // Reel: Facebook không hiển thị nhãn người đăng trên trang reel, thử URL khác cũng vô ích
      if (result.status === 'NOT_FOUND' && /\/reel\//.test(page.url())) {
        result.reason = 'Bài Reel: Facebook không hiển thị người đăng trên trang reel';
        break;
      }

      // NOT_FOUND nhưng còn URL dự phòng -> thử tiếp (permalink.php có thể không hiển thị nhãn với bài cũ)
      if (i < urls.length - 1) {
        await sleep(200);
      }
    }

    // Trang Reel tự tải thêm các reel khác bên dưới -> số like/bình luận/chia sẻ cào được không thuộc bài này
    if (result && /\/reel\//.test(page.url())) {
      delete result.likes;
      delete result.comments;
      delete result.shares;
    }

    return result || { status: 'NOT_FOUND', reason: 'Không tìm thấy thông tin người đăng' };
  } catch (err) {
    return {
      status: 'ERROR',
      reason: err.message
    };
  } finally {
    if (shouldClose && page) {
      try {
        await page.close();
      } catch (e) {}
    }
  }
}

/**
 * Chạy tiến trình trích xuất publisher cho danh sách bài viết
 * @param {Object} options
 * @param {boolean} options.force - quét lại cả bài đã xử lý
 * @param {number} options.limit - giới hạn số bài (nếu có)
 * @param {Array<string>} options.postIds - danh sách bài viết cụ thể cần quét lại
 * @param {Function} options.onProgress - callback khi xong mỗi bài
 */
async function runPublisherWorker(options = {}) {
  if (jobState.isRunning) {
    throw new Error('Tiến trình lấy người đăng đang chạy, vui lòng chờ hoàn thành hoặc dừng lại.');
  }

  const force = Boolean(options.force);
  const limit = options.limit || 10000;
  const since = options.since || null;
  const until = options.until || null;
  const batchId = options.batchId || null;
  const specificPostIds = Array.isArray(options.postIds) && options.postIds.length > 0 ? options.postIds : null;

  // Lấy các bài cần xử lý từ DB
  let postsToProcess = [];
  if (specificPostIds) {
    postsToProcess = db.getPostsByIds(specificPostIds);
  } else {
    const includeNotFound = options.includeNotFound !== undefined ? Boolean(options.includeNotFound) : true;
    postsToProcess = db.getPendingPosts({ limit, force, since, until, batchId, includeNotFound });
  }

  if (postsToProcess.length === 0) {
    console.log('[Worker] Không có bài viết nào cần xử lý.');
    return { total: 0, processed: 0, found: 0, notFound: 0, errors: 0 };
  }

  resetJobState();
  jobState.isRunning = true;
  jobState.total = postsToProcess.length;
  jobState.startTime = Date.now();

  console.log(`[Worker] Bắt đầu xử lý ${postsToProcess.length} bài viết (concurrency: ${config.FB_CONCURRENCY}, chế độ siêu nhẹ HTTP SSR + Fallback Chromium)...`);

  let fastHttpCount = 0;
  let browserFallbackCount = 0;

  function recordResult(workerLabel, post, postPreview, postResult) {
    // Cập nhật Database ngay lập tức (dùng cached prepared statement)
    db.updatePublisherResult(post.id, postResult);

    // Cập nhật thống kê in-memory
    jobState.processed++;
    jobState.lastStatus = postResult.status;

    if (postResult.status === 'FOUND') {
      jobState.found++;
      jobState.currentPublisher = postResult.name;
      console.log(`[Publisher] [${workerLabel}] ${jobState.processed}/${jobState.total} - FOUND: ${postResult.name} | ${postPreview}`);
    } else if (postResult.status === 'NOT_FOUND') {
      jobState.notFound++;
      console.log(`[Publisher] [${workerLabel}] ${jobState.processed}/${jobState.total} - NOT_FOUND | ${postPreview}`);
    } else if (postResult.status === 'LOGIN_REQUIRED') {
      jobState.errors++;
      jobState.error = 'Phiên Facebook đã hết hạn. Hãy chạy: npm run login';
      jobState.stopRequested = true;
      invalidateCookieCache();
      console.error('[Publisher] PHÁT HIỆN HẾT PHIÊN ĐĂNG NHẬP. Dừng toàn bộ tiến trình.');
      console.error('[Publisher] Hãy chạy: npm run login');
    } else {
      jobState.errors++;
      console.log(`[Publisher] [${workerLabel}] ${jobState.processed}/${jobState.total} - ${postResult.status}: ${postResult.reason || ''} | ${postPreview}`);
    }

    if (typeof options.onProgress === 'function') {
      options.onProgress({ ...jobState });
    }
  }

  try {
    // BƯỚC 1: Trích xuất Cookie phiên đăng nhập từ fb-profile (mở Chromium ~0.5s rồi đóng ngay để giải phóng 100% RAM/CPU)
    const { cookieHeader, hasCUser } = await extractFacebookCookies({ closeAfter: true });

    if (!hasCUser) {
      let context = null;
      let testPage = null;
      try {
        context = await getBrowserContext({ headless: config.FB_HEADLESS });
        testPage = await context.newPage();
        await testPage.goto('https://www.facebook.com/', { waitUntil: 'commit', timeout: 10000 });
        const initialLogin = await checkPageLogin(testPage);
        if (!initialLogin.isLoggedIn) {
          console.error('[Worker] CẢNH BÁO: Phiên Facebook chưa đăng nhập hoặc đã hết hạn.');
          console.error('[Worker] Hãy chạy: npm run login');
          jobState.error = 'Phiên Facebook đã hết hạn. Hãy chạy: npm run login';
          jobState.lastStatus = 'LOGIN_REQUIRED';
          return { ...jobState };
        }
      } catch (e) {
        console.warn('[Worker] Cảnh báo kiểm tra trang chủ ban đầu:', e.message, 'Tiến hành xử lý trực tiếp bài viết...');
      } finally {
        if (testPage) await testPage.close().catch(() => {});
        await closeBrowserContext();
      }
    }

    // BƯỚC 2 (FAST-PATH): Quét siêu tốc bằng HTTP Streaming (không chạy Chromium/React, ~1-3% CPU, ~60MB RAM)
    const fallbackPosts = [];
    if (cookieHeader && hasCUser) {
      let fastIndex = 0;
      const fastConcurrency = Math.min(config.FB_CONCURRENCY, postsToProcess.length);

      async function fastWorkerTask(workerId) {
        // Khởi động lệch pha nhẹ để tránh dồn request cùng 1 mili-giây
        if (workerId > 1) {
          await sleep((workerId - 1) * 80);
        }

        while (fastIndex < postsToProcess.length && !jobState.stopRequested) {
          const idx = fastIndex++;
          const post = postsToProcess[idx];
          const postPreview = truncate(post.message || `Post ID: ${post.id}`, 60);
          jobState.currentPostMessage = postPreview;

          const urls = getCandidateUrls(post);
          const fastResult = await detectPublisherFastHttp(urls, cookieHeader, {
            postId: post.id,
            timeoutMs: 15000,
            shouldStop: () => jobState.stopRequested
          });

          if (jobState.stopRequested) break;

          if (
            fastResult.status === 'FOUND' ||
            fastResult.status === 'LOGIN_REQUIRED' ||
            fastResult.status === 'POST_UNAVAILABLE' ||
            (fastResult.status === 'NOT_FOUND' && fastResult.isReel)
          ) {
            fastHttpCount++;
            recordResult(`Fast ${workerId}`, post, postPreview, fastResult);
            if (fastResult.status === 'LOGIN_REQUIRED') break;
          } else {
            // Đưa vào hàng đợi dự phòng để Chromium kiểm tra lại các bài đặc biệt cần render JS
            fallbackPosts.push(post);
          }

          if (!jobState.stopRequested && fastIndex < postsToProcess.length) {
            const delay = getRandomDelay(config.FB_DELAY_MIN_MS, config.FB_DELAY_MAX_MS);
            await sleep(delay);
          }
        }
      }

      const fastWorkers = [];
      for (let i = 1; i <= fastConcurrency; i++) {
        fastWorkers.push(fastWorkerTask(i));
      }
      await Promise.all(fastWorkers);
    } else {
      fallbackPosts.push(...postsToProcess);
    }

    // BƯỚC 3 (LAZY FALLBACK): Chỉ khởi chạy Chromium tối ưu cho những bài hiếm gặp chưa đọc được qua HTTP SSR
    if (fallbackPosts.length > 0 && !jobState.stopRequested) {
      // Giới hạn tối đa 4 tab Chromium cùng lúc khi fallback để đảm bảo máy luôn mượt
      const browserConcurrency = Math.min(config.FB_CONCURRENCY, fallbackPosts.length, 4);
      console.log(`[Worker] Chuyển ${fallbackPosts.length} bài đặc biệt sang Chromium dự phòng (${browserConcurrency} luồng tối ưu)...`);

      const context = await getBrowserContext({ headless: config.FB_HEADLESS });
      let currentIndex = 0;

      async function browserWorkerTask(workerId) {
        if (workerId > 1) {
          await sleep((workerId - 1) * 250);
        }

        let workerPage = null;
        let pagesHandledOnTab = 0;

        async function openFreshTab() {
          await safeClosePage(workerPage);
          workerPage = await context.newPage();
          workerPage.setDefaultTimeout(25000);
          workerPage.setDefaultNavigationTimeout(25000);
          pagesHandledOnTab = 0;
        }

        try {
          await openFreshTab();

          while (currentIndex < fallbackPosts.length && !jobState.stopRequested) {
            // Tái chế tab định kỳ để giải phóng V8 heap và tránh GC làm lag hệ thống
            if (pagesHandledOnTab >= PAGE_RECYCLE_INTERVAL) {
              await openFreshTab();
            }

            const index = currentIndex++;
            const post = fallbackPosts[index];
            const postPreview = truncate(post.message || `Post ID: ${post.id}`, 60);
            jobState.currentPostMessage = postPreview;

            let attempt = 0;
            let postResult = null;

            while (attempt < config.FB_MAX_RETRIES && !jobState.stopRequested) {
              attempt++;
              try {
                postResult = await runWithTimeout(
                  processSinglePost(workerPage, post, { shouldStop: () => jobState.stopRequested }),
                  POST_ATTEMPT_TIMEOUT_MS,
                  `Quá thời gian xử lý bài viết (${POST_ATTEMPT_TIMEOUT_MS / 1000}s)`
                );
              } catch (timeoutErr) {
                postResult = {
                  status: 'ERROR',
                  reason: timeoutErr.message
                };
              }

              if (postResult.status !== 'ERROR') {
                break;
              }

              // Khi gặp lỗi timeout hoặc tab bị đơ, đóng tab cũ và mở tab mới
              try {
                if (!jobState.stopRequested) {
                  await openFreshTab();
                }
              } catch (recreateErr) {
                console.warn(`[Publisher] [Browser ${workerId}] Không thể tạo tab mới:`, recreateErr.message);
                break;
              }

              if (attempt < config.FB_MAX_RETRIES && !jobState.stopRequested) {
                console.warn(`[Publisher] Bài ${post.id} gặp sự cố mạng (lần ${attempt}/${config.FB_MAX_RETRIES}): ${postResult.reason}. Thử lại...`);
                await sleep(300);
              }
            }

            pagesHandledOnTab++;

            if (!postResult) {
              postResult = { status: 'ERROR', reason: 'Không thể khởi tạo tab xử lý' };
            }

            browserFallbackCount++;
            recordResult(`Browser ${workerId}`, post, postPreview, postResult);
            if (postResult.status === 'LOGIN_REQUIRED') break;

            if (!jobState.stopRequested && currentIndex < fallbackPosts.length) {
              const delay = getRandomDelay(config.FB_DELAY_MIN_MS, config.FB_DELAY_MAX_MS);
              await sleep(delay);
            }
          }
        } finally {
          await safeClosePage(workerPage);
        }
      }

      const activeWorkers = [];
      for (let i = 1; i <= browserConcurrency; i++) {
        activeWorkers.push(browserWorkerTask(i));
      }
      await Promise.all(activeWorkers);
    }
  } catch (err) {
    jobState.error = err.message;
    console.error('[Worker] Lỗi nghiêm trọng trong quá trình xử lý:', err);
  } finally {
    jobState.isRunning = false;
    await Promise.race([closeBrowserContext(), sleep(5000)]).catch(() => {});
    console.log(`[Worker] Kết thúc tiến trình. Xử lý: ${jobState.processed}/${jobState.total} (FOUND: ${jobState.found}, NOT_FOUND: ${jobState.notFound}, Lỗi: ${jobState.errors} | Fast-HTTP: ${fastHttpCount}, Browser-Fallback: ${browserFallbackCount})`);
  }

  return { ...jobState };
}

module.exports = {
  runPublisherWorker,
  getJobState,
  stopJob,
  processSinglePost,
  getCandidateUrls
};
