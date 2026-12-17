const { chromium } = require('playwright');
const config = require('./config');
const fs = require('fs');

let globalContext = null;
let isClosing = false;
let cachedCookieHeader = null;
let cachedCookieTimestamp = 0;
const COOKIE_CACHE_TTL_MS = 10 * 60 * 1000; // 10 phút

// Tập loại tài nguyên không cần thiết cho việc trích xuất người đăng (O(1) lookup)
const BLOCKED_RESOURCE_TYPES = new Set([
  'image',
  'font',
  'media',
  'ping',
  'beacon',
  'csp_report',
  'websocket',
  'manifest',
  'texttrack',
  'eventsource'
]);

// 1 RegExp biên dịch sẵn thay cho 35+ lệnh .includes() trên từng request
const BLOCKED_URL_REGEX = /\.(?:mp4|webm|mp3|m4a|m4v|jpg|jpeg|png|gif|webp|svg|ico|woff2?|ttf|eot|otf|css)(?:$|\?)|google-analytics|doubleclick|clarity\.ms|\/ajax\/bz|\/browser_reporting|\/ajax\/haste-response\/|\/chat\/pull|\/pull\/|presence|hsts-pixel|facebook\.com\/tr\/|telemetry|falco|gateway\.facebook\.com|comet_activity|privacy_sandbox|web_speed|logging_client_events|connect\.facebook\.net|instagram\.com|threads\.net|\/video\/|video_channel|\/notifications\/|\/ajax\/mercury/i;

/**
 * Khởi tạo hoặc lấy Browser Context dùng chung với persistent profile
 * Không launch lại browser cho từng bài viết
 */
async function getBrowserContext(customOptions = {}) {
  if (globalContext) {
    try {
      // Kiểm tra context còn sống hay không
      globalContext.pages();
      return globalContext;
    } catch (e) {
      globalContext = null;
    }
  }

  // Đảm bảo thư mục profile tồn tại
  if (!fs.existsSync(config.FB_PROFILE_DIR)) {
    fs.mkdirSync(config.FB_PROFILE_DIR, { recursive: true });
  }

  const headless = customOptions.headless !== undefined ? customOptions.headless : config.FB_HEADLESS;

  console.log(`[Browser] Khởi tạo Chromium (headless: ${headless}, profile: ${config.FB_PROFILE_DIR})...`);

  globalContext = await chromium.launchPersistentContext(config.FB_PROFILE_DIR, {
    headless,
    viewport: { width: 800, height: 600 },
    locale: 'vi-VN',
    timezoneId: config.TZ,
    userAgent: 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36',
    serviceWorkers: 'block',
    args: [
      '--disable-blink-features=AutomationControlled',
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--disable-dev-shm-usage',
      '--disable-infobars',
      '--disable-gpu',
      '--disable-software-rasterizer',
      '--disable-gl-drawing-for-tests',
      '--disable-canvas-aa',
      '--disable-2d-canvas-clip-aa',
      '--disable-extensions',
      '--mute-audio',
      '--blink-settings=imagesEnabled=false',
      '--disable-remote-fonts',
      '--disable-background-networking',
      '--disable-background-timer-throttling',
      '--disable-backgrounding-occluded-windows',
      '--disable-renderer-backgrounding',
      '--disable-breakpad',
      '--disable-component-update',
      '--disable-default-apps',
      '--disable-hang-monitor',
      '--disable-prompt-on-repost',
      '--disable-sync',
      '--js-flags=--max-old-space-size=384',
      // Không dùng NetworkServiceInProcess & không tắt site-per-process để nhiều tab phân tải đều trên nhiều nhân CPU
      '--disable-features=Translate,BackForwardCache,AcceptCHFrame,MediaRouter,OptimizationHints',
      '--no-first-run',
      '--window-size=800,600'
    ]
  });

  // Chặn tải ảnh, font, video, CSS nặng và telemetry để tối ưu CPU/RAM/băng thông tối đa
  await globalContext.route('**/*', (route) => {
    const req = route.request();
    const resourceType = req.resourceType();

    // Trả CSS rỗng 200 OK ngay lập tức để Facebook Bootloader kích hoạt onload tức thì mà không phải tải/parse CSS hay tính layout
    if (resourceType === 'stylesheet') {
      return route.fulfill({ status: 200, contentType: 'text/css', body: '' });
    }

    if (BLOCKED_RESOURCE_TYPES.has(resourceType)) {
      return route.abort('blockedbyclient');
    }

    if (BLOCKED_URL_REGEX.test(req.url())) {
      return route.abort('blockedbyclient');
    }

    route.continue();
  });

  await globalContext.addInitScript(() => {
    delete Object.getPrototypeOf(navigator).webdriver;
  });

  globalContext.on('close', () => {
    globalContext = null;
  });

  return globalContext;
}

/**
 * Đọc danh sách Cookie phiên đăng nhập Facebook từ fb-profile (dùng cho HTTP SSR Fast-Path không cần mở tab Chromium)
 * Tự động đóng Chromium ngay sau khi trích xuất để giải phóng 100% RAM/CPU
 */
async function extractFacebookCookies(options = {}) {
  const forceRefresh = Boolean(options.forceRefresh);
  if (!forceRefresh && cachedCookieHeader && (Date.now() - cachedCookieTimestamp) < COOKIE_CACHE_TTL_MS) {
    return {
      cookieHeader: cachedCookieHeader,
      hasCUser: /(?:^|;\s*)c_user=/.test(cachedCookieHeader)
    };
  }

  const wasOpen = Boolean(globalContext);
  const ctx = await getBrowserContext({ headless: true });
  const cookies = await ctx.cookies('https://www.facebook.com');
  const hasCUser = cookies.some(c => c.name === 'c_user' && c.value);
  const cookieHeader = cookies.map(c => `${c.name}=${c.value}`).join('; ');

  if (hasCUser) {
    cachedCookieHeader = cookieHeader;
    cachedCookieTimestamp = Date.now();
  } else {
    cachedCookieHeader = null;
    cachedCookieTimestamp = 0;
  }

  // Nếu trước đó Chromium chưa mở, đóng ngay để không giữ tiến trình Chromium ăn RAM/CPU trong lúc quét HTTP
  if (!wasOpen && options.closeAfter !== false) {
    await closeBrowserContext();
  }

  return { cookieHeader, hasCUser, cookiesCount: cookies.length };
}

function invalidateCookieCache() {
  cachedCookieHeader = null;
  cachedCookieTimestamp = 0;
}

/**
 * Kiểm tra xem trang có bị chuyển hướng về màn hình đăng nhập hoặc checkpoint không
 */
async function checkPageLogin(page) {
  try {
    const currentUrl = page.url();

    // Kiểm tra URL
    if (
      currentUrl.includes('/login') ||
      currentUrl.includes('/checkpoint') ||
      currentUrl.includes('two_step_verification') ||
      currentUrl.includes('recover/initiate')
    ) {
      return {
        isLoggedIn: false,
        reason: 'Phát hiện URL chuyển hướng về trang đăng nhập hoặc checkpoint'
      };
    }

    // Kiểm tra DOM có các input đăng nhập không
    const loginInputExists = await page.evaluate(() => {
      const emailInput = document.querySelector('input[name="email"], input[id="email"]');
      const passInput = document.querySelector('input[name="pass"], input[id="pass"]');
      const loginButton = document.querySelector('button[name="login"], button[id="loginbutton"]');

      if (emailInput && passInput) return true;
      if (loginButton && (emailInput || passInput)) return true;

      // Kiểm tra văn bản thông báo cần đăng nhập
      const bodyText = document.body ? document.body.innerText : '';
      if (
        bodyText.includes('Đăng nhập Facebook') ||
        bodyText.includes('Log into Facebook') ||
        bodyText.includes('Bạn phải đăng nhập để tiếp tục') ||
        bodyText.includes('You must log in to continue')
      ) {
        // Chỉ coi là login nếu có input form kèm theo
        if (emailInput || passInput) return true;
      }

      return false;
    });

    if (loginInputExists) {
      return {
        isLoggedIn: false,
        reason: 'Phát hiện form đăng nhập Facebook trên trang'
      };
    }

    return { isLoggedIn: true };
  } catch (e) {
    // Nếu trang bị đóng hoặc lỗi DOM
    return { isLoggedIn: true, error: e.message };
  }
}

/**
 * Đóng an toàn Browser Context
 */
async function closeBrowserContext() {
  if (isClosing || !globalContext) return;
  isClosing = true;
  try {
    console.log('[Browser] Đang đóng Chromium context...');
    await globalContext.close();
  } catch (e) {
    // Bỏ qua lỗi đóng
  } finally {
    globalContext = null;
    isClosing = false;
  }
}

module.exports = {
  getBrowserContext,
  checkPageLogin,
  closeBrowserContext,
  extractFacebookCookies,
  invalidateCookieCache
};
