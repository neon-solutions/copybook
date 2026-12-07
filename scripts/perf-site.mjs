// Measures what a visitor downloads and runs on the main pages of the site:
// JavaScript and CSS bytes, HTML size, TTFB, LCP, long tasks, and how often
// WebGL draws are counted while the hero is scrolled out of view, to check the aurora pauses.
//
// Run it against a production build:
//   pnpm build && pnpm start --port 3201
//   node scripts/perf-site.mjs http://localhost:3201 > perf-site.json
//
// It needs `playwright-core`, which is not a dependency of this repo. Install
// it somewhere outside the repo and point the script at it:
//   npm install --prefix /tmp/perf-tools playwright-core
//   PLAYWRIGHT_CORE=file:///tmp/perf-tools/node_modules/playwright-core/index.mjs \
//     node scripts/perf-site.mjs http://localhost:3201
// Chrome must be installed; set PERF_BROWSER_CHANNEL to "" to use the bundled
// Chromium instead (after `npx playwright install chromium`).

const PAGES = ["/", "/docs", "/docs/guides/gauge", "/stats"];
const VIEWPORT = { height: 900, width: 1440 };
const SETTLE_MS = 1500;
const RAF_WINDOW_MS = 2000;
const BYTES_PER_KIB = 1024;
const DEFAULT_BASE = "http://localhost:3000";
const DEFAULT_CHANNEL = "chrome";

/** Records long tasks and LCP from the first script that runs on the page. */
const OBSERVE_INIT = `
  window.__perf = { lcp: 0, longTaskMs: 0, longTasks: 0 };
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      window.__perf.longTaskMs += entry.duration;
      window.__perf.longTasks += 1;
    }
  }).observe({ type: "longtask", buffered: true });
  new PerformanceObserver((list) => {
    for (const entry of list.getEntries()) {
      window.__perf.lcp = entry.startTime;
    }
  }).observe({ type: "largest-contentful-paint", buffered: true });
  // WebGL draws come only from the aurora, unlike requestAnimationFrame,
  // which React and other libraries call too.
  window.__rafCalls = 0;
  for (const Context of [window.WebGLRenderingContext, window.WebGL2RenderingContext]) {
    for (const method of ["drawArrays", "drawElements"]) {
      const native = Context?.prototype[method];
      if (native) {
        Context.prototype[method] = function (...args) {
          window.__rafCalls += 1;
          return native.apply(this, args);
        };
      }
    }
  }
`;

const loadChromium = async () => {
  const specifier = process.env.PLAYWRIGHT_CORE ?? "playwright-core";
  try {
    const mod = await import(specifier);
    return mod.chromium;
  } catch (error) {
    throw new Error(
      `Could not load playwright-core (${specifier}). Install it outside the repo, e.g. \`npm install --prefix /tmp/perf-tools playwright-core\`, then set PLAYWRIGHT_CORE=file:///tmp/perf-tools/node_modules/playwright-core/index.mjs. Cause: ${error.message}`,
      { cause: error }
    );
  }
};

const isJs = (response) =>
  /javascript/u.test(response.headers()["content-type"] ?? "");
const isCss = (response) =>
  /text\/css/u.test(response.headers()["content-type"] ?? "");

const toKib = (bytes) => Number((bytes / BYTES_PER_KIB).toFixed(1));

/** Scrolls so the first canvas (the hero aurora) is fully above the viewport. */
const scrollHeroOutOfView = (page) =>
  page.evaluate(() => {
    const canvas = document.querySelector("canvas");
    if (!canvas) {
      window.scrollTo(0, document.documentElement.scrollHeight);
      return false;
    }
    // The landing page is short, so add room below it to scroll the hero
    // fully out of view.
    document.body.style.paddingBottom = `${window.innerHeight * 3}px`;
    const bottom = canvas.getBoundingClientRect().bottom + window.scrollY;
    window.scrollTo(0, bottom + 16);
    return true;
  });

const countRafCalls = async (page) => {
  await page.evaluate(() => {
    window.__rafCalls = 0;
  });
  await page.waitForTimeout(RAF_WINDOW_MS);
  return page.evaluate(() => window.__rafCalls);
};

const sizeOf = async (response) => {
  const sizes = await response.request().sizes();
  const body = await response.body().catch(() => Buffer.alloc(0));
  return {
    decoded: body.length,
    encoded: sizes.responseBodySize,
  };
};

const sum = (items, key) => items.reduce((total, item) => total + item[key], 0);

const measurePage = async (browser, base, path) => {
  const context = await browser.newContext({ viewport: VIEWPORT });
  await context.addInitScript(OBSERVE_INIT);
  const page = await context.newPage();

  const scripts = [];
  const styles = [];
  const responsesByUrl = new Map();
  page.on("response", (response) => {
    responsesByUrl.set(response.url(), response);
  });

  const mainResponse = await page.goto(`${base}${path}`, {
    waitUntil: "load",
  });
  await page.waitForTimeout(SETTLE_MS);

  for (const response of responsesByUrl.values()) {
    if (isJs(response)) {
      scripts.push(response);
    } else if (isCss(response)) {
      styles.push(response);
    }
  }

  const jsSizes = await Promise.all(scripts.map(sizeOf));
  const cssSizes = await Promise.all(styles.map(sizeOf));
  const htmlSize = mainResponse
    ? await sizeOf(mainResponse)
    : { decoded: 0, encoded: 0 };
  const timing = mainResponse ? mainResponse.request().timing() : null;

  const perf = await page.evaluate(() => window.__perf);
  const hasCanvas = await scrollHeroOutOfView(page);
  await page.waitForTimeout(SETTLE_MS);
  const rafOffscreen = await countRafCalls(page);

  await context.close();

  return {
    auroraDrawsOffscreen2s: {
      canvasFound: hasCanvas,
      count: rafOffscreen,
    },
    css: {
      decodedKiB: toKib(sum(cssSizes, "decoded")),
      encodedKiB: toKib(sum(cssSizes, "encoded")),
      files: cssSizes.length,
    },
    html: {
      decodedKiB: toKib(htmlSize.decoded),
      encodedKiB: toKib(htmlSize.encoded),
    },
    js: {
      decodedKiB: toKib(sum(jsSizes, "decoded")),
      encodedKiB: toKib(sum(jsSizes, "encoded")),
      files: jsSizes.length,
    },
    lcpMs: Math.round(perf.lcp),
    longTasks: { count: perf.longTasks, totalMs: Math.round(perf.longTaskMs) },
    ttfbMs: timing ? Math.round(timing.responseStart) : null,
  };
};

const main = async () => {
  const base = (process.argv[2] ?? DEFAULT_BASE).replace(/\/$/u, "");
  const channel = process.env.PERF_BROWSER_CHANNEL ?? DEFAULT_CHANNEL;
  const chromium = await loadChromium();
  const browser = await chromium.launch(channel ? { channel } : {});

  const pages = {};
  try {
    for (const path of PAGES) {
      // Pages run one at a time so they don't compete for CPU.
      // eslint-disable-next-line no-await-in-loop
      pages[path] = await measurePage(browser, base, path);
    }
  } finally {
    await browser.close();
  }

  const report = { base, measuredAt: new Date().toISOString(), pages };
  process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
};

try {
  await main();
} catch (error) {
  process.stderr.write(`perf-site: ${error.message}\n`);
  process.exitCode = 1;
}
