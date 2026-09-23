"use strict";

const fs = require("fs");
const path = require("path");
const config = require("./config");

/**
 * Shared Chromium plumbing for browser-assisted login (the Unipile approach:
 * a real browser for the login step, HTTP for everything after).
 *
 *  - anti-detection: launch flags + an init script that scrubs the obvious
 *    `navigator.webdriver` / headless tells LinkedIn's login JS looks for
 *  - a concurrency gate so N accounts logging in at once don't spawn N Chromiums
 *  - storageState persistence per account, so a re-login reuses cookies +
 *    localStorage instead of starting cold (fewer checkpoints)
 *
 * Playwright is optional; require() is lazy and errors clearly if it's missing.
 */

let _pw = null;
function playwright() {
  if (_pw) return _pw;
  try {
    _pw = require("playwright");
  } catch {
    const e = new Error(
      "username/password login needs Playwright — run `npm i playwright && npx playwright install chromium` " +
        "in linkedin-connector/, or connect with a cookie instead",
    );
    e.statusCode = 501;
    throw e;
  }
  return _pw;
}

// ---- concurrency gate ----
let _active = 0;
const _waiters = [];
async function acquireSlot() {
  if (_active < config.loginMaxConcurrent) {
    _active++;
    return;
  }
  await new Promise((resolve) => _waiters.push(resolve));
  _active++;
}
function releaseSlot() {
  _active = Math.max(0, _active - 1);
  _waiters.shift()?.();
}

// ---- launch flags that reduce headless detection ----
const STEALTH_ARGS = [
  "--disable-blink-features=AutomationControlled",
  "--disable-features=IsolateOrigins,site-per-process",
  "--no-sandbox",
  "--disable-dev-shm-usage",
  "--disable-gpu",
];

// Runs in every page before LinkedIn's scripts; hides the common automation tells.
const STEALTH_INIT = `
  Object.defineProperty(navigator, 'webdriver', { get: () => undefined });
  window.chrome = window.chrome || { runtime: {} };
  Object.defineProperty(navigator, 'plugins', { get: () => [1, 2, 3, 4, 5] });
  Object.defineProperty(navigator, 'languages', { get: () => ['en-US', 'en'] });
  const _q = navigator.permissions && navigator.permissions.query;
  if (_q) navigator.permissions.query = (p) =>
    p && p.name === 'notifications'
      ? Promise.resolve({ state: Notification.permission })
      : _q(p);
`;

function stateFile(accountId) {
  return path.join(config.sessionsDir, accountId, "browser-state.json");
}

/**
 * Open a hardened Chromium context for one account. Caller must call
 * `handle.close()` (which also releases the concurrency slot).
 *
 * @returns {Promise<{ browser, context, page, saveState: ()=>Promise<void>, close: ()=>Promise<void> }>}
 */
async function openContext(accountId, identity, logger) {
  const { chromium } = playwright();
  await acquireSlot();

  let browser;
  try {
    const launch = { headless: config.loginHeadless, args: STEALTH_ARGS };
    if (identity.proxyUrl) {
      const u = new URL(identity.proxyUrl);
      launch.proxy = {
        server: `${u.protocol}//${u.host}`,
        username: decodeURIComponent(u.username || ""),
        password: decodeURIComponent(u.password || ""),
      };
    }
    try {
      browser = await chromium.launch(launch);
    } catch (err) {
      if (/Executable doesn't exist|playwright install|Host system is missing/i.test(err.message)) {
        const e = new Error(
          "Chromium isn't downloaded — run `npx playwright install chromium` in linkedin-connector/, " +
            "or connect with a cookie instead",
        );
        e.statusCode = 501;
        throw e;
      }
      throw err;
    }

    const ctxOpts = {
      userAgent: identity.userAgent,
      locale: (identity.acceptLang || "en-US").split(",")[0],
      timezoneId: identity.timezone && identity.timezone !== "UTC" ? identity.timezone : undefined,
      viewport: { width: 1280, height: 800 },
      deviceScaleFactor: 2,
    };
    // Reuse a prior session's storage if we have one (re-login path).
    try {
      if (fs.existsSync(stateFile(accountId))) ctxOpts.storageState = stateFile(accountId);
    } catch {
      /* ignore */
    }

    const context = await browser.newContext(ctxOpts);
    await context.addInitScript(STEALTH_INIT);
    const page = await context.newPage();

    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      try {
        await browser.close();
      } catch {
        /* ignore */
      }
      releaseSlot();
    };
    const saveState = async () => {
      try {
        const dir = path.join(config.sessionsDir, accountId);
        fs.mkdirSync(dir, { recursive: true });
        await context.storageState({ path: stateFile(accountId) });
      } catch (err) {
        logger?.warn?.({ err: err.message }, "browser storageState save failed");
      }
    };

    return { browser, context, page, saveState, close };
  } catch (err) {
    try {
      await browser?.close();
    } catch {
      /* ignore */
    }
    releaseSlot();
    throw err;
  }
}

function clearState(accountId) {
  try {
    fs.rmSync(stateFile(accountId), { force: true });
  } catch {
    /* ignore */
  }
}


module.exports = { openContext, clearState, playwright };
