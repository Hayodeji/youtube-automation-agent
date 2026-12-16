const fs = require('fs');
const path = require('path');
const sharp = require('sharp');
const { Logger } = require('./logger');

/**
 * Resolve an executable headless Chromium / Chrome binary inside the workspace or host.
 */
function findHeadlessChromium() {
  const remotionDir = path.join(process.cwd(), 'node_modules/.remotion/chrome-headless-shell');
  const remotionShells = fs.existsSync(remotionDir)
    ? fs.readdirSync(remotionDir).map((ver) =>
        path.join(remotionDir, ver, 'linux64/chrome-headless-shell-linux64/chrome-headless-shell')
      )
    : [];

  const puppeteerDir = path.join(process.env.HOME || '', '.cache/puppeteer/chrome-headless-shell');
  const puppeteerShells = process.env.HOME && fs.existsSync(puppeteerDir)
    ? fs.readdirSync(puppeteerDir).map((dir) =>
        path.join(puppeteerDir, dir, 'chrome-headless-shell-linux64/chrome-headless-shell')
      )
    : [];

  const candidates = [
    process.env.CHROMIUM_PATH,
    process.env.CHROME_PATH,
    ...remotionShells,
    ...puppeteerShells,
    '/usr/bin/google-chrome',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser'
  ].filter(Boolean);

  return candidates.find((candidate) => fs.existsSync(candidate)) || null;
}

/**
 * Launch Playwright headless Chromium cleanly with local binary discovery.
 */
async function launchLocalChromium() {
  const { chromium } = require('playwright');
  const executablePath = findHeadlessChromium();
  return chromium.launch(
    executablePath
      ? { executablePath, headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }
      : { headless: true, args: ['--no-sandbox', '--disable-dev-shm-usage'] }
  );
}

function overlapMetrics(a, b) {
  const ix0 = Math.max(a.x0, b.x0);
  const iy0 = Math.max(a.y0, b.y0);
  const ix1 = Math.min(a.x1, b.x1);
  const iy1 = Math.min(a.y1, b.y1);
  const iw = Math.max(0, ix1 - ix0);
  const ih = Math.max(0, iy1 - iy0);
  const inter = iw * ih;
  if (inter <= 0) return 0;
  const areaA = Math.max(1, (a.x1 - a.x0) * (a.y1 - a.y0));
  const areaB = Math.max(1, (b.x1 - b.x0) * (b.y1 - b.y0));
  return inter / Math.min(areaA, areaB);
}

async function computeImageStats(jpgBuffers) {
  const arrays = [];
  for (const buf of jpgBuffers) {
    const { data } = await sharp(buf).grayscale().raw().toBuffer({ resolveWithObject: true });
    arrays.push(data);
  }
  const stds = arrays.map((arr) => {
    let sum = 0;
    for (let i = 0; i < arr.length; i++) sum += arr[i];
    const mean = sum / Math.max(1, arr.length);
    let sq = 0;
    for (let i = 0; i < arr.length; i++) {
      const d = arr[i] - mean;
      sq += d * d;
    }
    return Math.sqrt(sq / Math.max(1, arr.length));
  });
  const diffs = [];
  for (let i = 0; i < arrays.length - 1; i++) {
    const a = arrays[i];
    const b = arrays[i + 1];
    const len = Math.min(a.length, b.length);
    let totalDiff = 0;
    for (let j = 0; j < len; j++) totalDiff += Math.abs(a[j] - b[j]);
    diffs.push(totalDiff / Math.max(1, len));
  }
  return {
    minStd: stds.length ? Math.min(...stds) : 0,
    maxDiff: diffs.length ? Math.max(...diffs) : 10
  };
}

/**
 * Automated Visual QA Gate (ported & adapted from doorlessai/explainer-video readcheck.mjs, MIT):
 * Verifies text bounding boxes stay in frame, detects text-on-text collisions (>32% IoU),
 * and checks frame luminance & motion variance to catch blank/frozen renders.
 */
async function runReadcheck({ htmlContent = null, targetUrl = null, aspects = ['16:9'], samples = 6, duration = 5, browser = null } = {}) {
  const logger = new Logger('ReadcheckQA');
  const ownBrowser = !browser;
  const activeBrowser = browser || (await launchLocalChromium());
  const report = { passed: true, aspects: {} };

  try {
    for (const aspect of aspects) {
      const baseW = aspect === '9:16' ? 1080 : 1920;
      const baseH = aspect === '9:16' ? 1920 : 1080;
      const context = await activeBrowser.newContext({ viewport: { width: baseW, height: baseH }, deviceScaleFactor: 0.5 });
      const page = await context.newPage();
      const pageErrors = [];
      page.on('pageerror', (err) => pageErrors.push(err.message));

      if (htmlContent) {
        await page.setContent(htmlContent, { waitUntil: 'load' });
      } else if (targetUrl) {
        const sep = targetUrl.includes('?') ? '&' : '?';
        await page.goto(`${targetUrl}${sep}aspect=${encodeURIComponent(aspect)}&capture=1`, { waitUntil: 'networkidle', timeout: 25000 });
      } else {
        throw new Error('runReadcheck requires either htmlContent or targetUrl');
      }

      await page.waitForFunction(
        () => typeof window.seekTo === 'function' && (window.READY === undefined || window.READY === true),
        null,
        { timeout: 12000 }
      );

      const dur = await page.evaluate((fallback) => Number(window.DUR || fallback || 5), duration);
      const issues = [...pageErrors.map((msg) => `JS pageerror: ${msg}`)];
      const shotBuffers = [];

      for (let i = 0; i < samples; i++) {
        const t = Number((((i + 0.45) / samples) * dur).toFixed(3));
        const snap = await page.evaluate((sec) => {
          if (typeof window.__EXPLAINER_READCHECK__ === 'function') {
            return window.__EXPLAINER_READCHECK__(sec);
          }
          window.seekTo(sec);
          return { width: window.innerWidth, height: window.innerHeight, texts: [] };
        }, t);

        const edgePad = 14;
        const texts = Array.isArray(snap?.texts) ? snap.texts : [];
        for (const box of texts) {
          if (box.alpha !== undefined && box.alpha < 0.45) continue;
          if (box.x0 < edgePad || box.x1 > (snap.width || baseW) - edgePad || box.y0 < edgePad || box.y1 > (snap.height || baseH) - edgePad) {
            issues.push(`[t=${t}s ${aspect}] Text clipped near frame border: "${String(box.text || '').slice(0, 32)}"`);
          }
        }

        for (let a = 0; a < texts.length; a++) {
          for (let b = a + 1; b < texts.length; b++) {
            const ta = texts[a];
            const tb = texts[b];
            if ((ta.alpha ?? 1) < 0.55 || (tb.alpha ?? 1) < 0.55) continue;
            if (ta.role === 'stamp' || tb.role === 'stamp') continue;
            const ratio = overlapMetrics(ta, tb);
            if (ratio > 0.32) {
              issues.push(`[t=${t}s ${aspect}] Text overlap (${Math.round(ratio * 100)}%): "${String(ta.text).slice(0, 20)}" / "${String(tb.text).slice(0, 20)}"`);
            }
          }
        }

        if (i === 0 || i === Math.floor(samples / 2) || i === samples - 1) {
          shotBuffers.push(await page.screenshot({ type: 'jpeg', quality: 75 }));
        }
      }

      const stats = await computeImageStats(shotBuffers);
      if (stats.minStd < 4.5) {
        issues.push(`[${aspect}] Blank/uniform frame detected (std=${stats.minStd.toFixed(2)})`);
      }
      if (stats.maxDiff < 1.2) {
        issues.push(`[${aspect}] Frozen/static visual output across timeline (motionDiff=${stats.maxDiff.toFixed(2)})`);
      }

      const aspectPassed = issues.length === 0;
      if (!aspectPassed) report.passed = false;
      report.aspects[aspect] = {
        passed: aspectPassed,
        duration: dur,
        minPixelStd: Number(stats.minStd.toFixed(2)),
        maxMotionDiff: Number(stats.maxDiff.toFixed(2)),
        issues
      };
      await context.close();
    }

    if (!report.passed) {
      logger.warn(`Readcheck QA reported issues: ${JSON.stringify(report.aspects)}`);
    }
    return report;
  } finally {
    if (ownBrowser) await activeBrowser.close();
  }
}

module.exports = {
  findHeadlessChromium,
  launchLocalChromium,
  runReadcheck
};

