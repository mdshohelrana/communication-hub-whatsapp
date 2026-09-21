"use strict";

const fs = require("fs");
const path = require("path");
const config = require("./config");
const { CookieJar } = require("./cookies");
const { openContext, clearState } = require("./browser");

/**
 * Browser-assisted login (the Unipile approach). Drives a hardened headless
 * Chromium — through the account's proxy — to establish a session, then extracts
 * the full cookie jar and hands off to the pure-HTTP Voyager client.
 *
 *  - the password is used once and never persisted — session death => reconnect
 *  - anti-detection + concurrency cap + storageState reuse live in browser.js
 *  - checkpoint types are surfaced distinctly:
 *      "otp"      email PIN / SMS code           -> submitChallenge(code)
 *      "2fa"      authenticator TOTP             -> submitChallenge(code)
 *      "in_app"   "approve on your LinkedIn app" -> poll() until approved
 *      "captcha"  Arkose / FunCaptcha            -> give up, tell the user to
 *                 connect with a cookie instead (no solver, by choice)
 *
 * Playwright is an optional dependency; if missing this throws a clear 501.
 */

const FEED_RE = /\/feed\/?|\/mynetwork\/|linkedin\.com\/?($|\?)/;
const CHECKPOINT_RE = /\/checkpoint\/|\/challenge\//;

// LinkedIn's login/checkpoint markup is React-generated (random ids, no `name`
// attrs) and localized — select by input `type`/`autocomplete` + Playwright's
// `:visible`, never by id/name/text.
const EMAIL_FIELD = (page) => page.locator('input[type="email"]:visible, input[autocomplete="username"]:visible');
const PASSWORD_FIELD = (page) => page.locator('input[type="password"]:visible, input[autocomplete="current-password"]:visible');
const CODE_FIELD = (page) =>
  page.locator(
    'input[autocomplete="one-time-code"]:visible, input[type="tel"]:visible, ' +
      'input[type="text"]:visible, input[name="pin"]:visible',
  );

class LoginAttempt {
  constructor(accountId, identity, logger) {
    this.accountId = accountId;
    this.identity = identity;
    this.logger = logger;
    this._h = null; // browser handle { page, context, saveState, close }
    this.page = null;
    this.state = "idle"; // idle | checkpoint | done | failed
    this.checkpointType = null; // otp | 2fa | in_app | captcha
    this._closeTimer = null;
  }

  async _open() {
    this._h = await openContext(this.accountId, this.identity, this.logger);
    this.page = this._h.page;
    this._closeTimer = setTimeout(() => this.close(), 12 * 60 * 1000);
    this._closeTimer.unref?.();
  }

  /** @returns {Promise<{status:"checkpoint",checkpointType:string}|{status:"connected",jar:CookieJar}>} */
  async start(username, password) {
    // Held only for this attempt's lifetime (same lifetime the browser process
    // already holds `password` in memory for) so a checkpoint that resolves
    // later — via submitChallenge/in-app approval — can still be saved for
    // reuse by the caller. Cleared in close().
    this.username = username;
    this.password = password;
    if (!config.loginEnabled) {
      const e = new Error("password login disabled (LOGIN_ENABLED=false)");
      e.statusCode = 403;
      throw e;
    }
    await this._open();
    // Everything past this point holds a live browser + a concurrency slot
    // (browser.js). Any unexpected throw here MUST still close() — otherwise a
    // slot leaks and every subsequent login queues forever behind it.
    try {
      return await this._login(username, password);
    } catch (err) {
      await this.close();
      throw err;
    }
  }

  async _login(username, password) {
    try {
      // Own timeout, comfortably inside the backend's 120s HTTP budget, so a
      // dead/slow proxy fails with OUR clear message, not a generic hang.
      await this.page.goto("https://www.linkedin.com/login", {
        waitUntil: "domcontentloaded",
        timeout: 45000,
      });
    } catch (err) {
      if (/ERR_PROXY_CONNECTION_FAILED|ERR_TUNNEL_CONNECTION_FAILED|ERR_PROXY_AUTH|ERR_SOCKS/i.test(err.message)) {
        const e = new Error(
          "couldn't connect through the proxy — check the proxy is reachable, the scheme (http/socks5) matches " +
            "what the provider issued, and whether it needs username/password auth or IP whitelisting instead " +
            `(test with: curl -x "<proxyUrl>" https://api.ipify.org)`,
        );
        e.statusCode = 502;
        throw e;
      }
      if (/Timeout.*exceeded/i.test(err.message)) {
        const e = new Error(
          "timed out reaching LinkedIn through this proxy — it connects but is too slow/unreliable; try a different proxy or connect with a cookie",
        );
        e.statusCode = 504;
        throw e;
      }
      throw err;
    }
    await this._dismissConsent();

    // A stored storageState may already be a live session — bail straight to the feed.
    if (FEED_RE.test(this.page.url()) && !CHECKPOINT_RE.test(this.page.url())) {
      return this._resolve();
    }

    // LinkedIn's current login page is React-rendered: no static #username/
    // #password ids or name attributes, the submit button isn't type="submit",
    // and copy is localized by geo/locale. Select structurally instead:
    // input type + Playwright's :visible (there are hidden duplicate inputs in
    // the DOM — locking onto one of those would wait forever).
    const userField = EMAIL_FIELD(this.page).first();
    try {
      await userField.waitFor({ state: "visible", timeout: 20000 });
    } catch {
      // No login form — either already challenged, or a bot wall.
      await this._settle(3000);
      if (CHECKPOINT_RE.test(this.page.url()) || (await this._looksLikeChallenge())) return this._resolve();
      const shot = await this._saveDebugScreenshot("botwall");
      const e = new Error(
        "LinkedIn didn't serve the login form (likely a bot wall) — use a residential proxy, or connect with a cookie" +
          (shot ? ` (see ${shot} for what LinkedIn actually showed)` : ""),
      );
      e.statusCode = 502;
      throw e;
    }

    const passField = PASSWORD_FIELD(this.page).first();
    await userField.fill(username, { timeout: 10000 });
    await passField.fill(password, { timeout: 10000 });
    // password now lives only in this browser process; not stored anywhere.
    const submitBtn = this.page.locator('form button:visible').first();
    if (await submitBtn.isVisible().catch(() => false)) {
      await submitBtn.click({ timeout: 10000 });
    } else {
      await passField.press("Enter", { timeout: 10000 }); // structural fallback if no button matched
    }
    await this._settle();
    return this._resolve();
  }

  /** Best-effort screenshot for post-mortem debugging (headless mode has no other window to look at). */
  async _saveDebugScreenshot(label) {
    try {
      const dir = path.join(config.sessionsDir, this.accountId);
      fs.mkdirSync(dir, { recursive: true });
      const file = path.join(dir, `debug-${label}-${Date.now()}.png`);
      await this.page.screenshot({ path: file }).catch(() => {});
      return fs.existsSync(file) ? file : null;
    } catch {
      return null;
    }
  }

  async _dismissConsent() {
    for (const sel of [
      'button[action-type="ACCEPT"]',
      'button:has-text("Accept")',
      "#artdeco-global-alert-container button",
    ]) {
      const b = this.page.locator(sel).first();
      if (await b.isVisible().catch(() => false)) {
        await b.click({ timeout: 5000 }).catch(() => {});
        await this._settle(1500);
        break;
      }
    }
  }

  /** Submit an OTP / SMS / authenticator code for a pending otp|2fa checkpoint. */
  async submitChallenge(code) {
    if (this.state !== "checkpoint" || !["otp", "2fa"].includes(this.checkpointType)) {
      const e = new Error(`no code checkpoint pending (state=${this.state}/${this.checkpointType})`);
      e.statusCode = 409;
      throw e;
    }
    try {
      const input = CODE_FIELD(this.page).first();
      await input.fill(code, { timeout: 10000 });
      const submitBtn = this.page.locator("form button:visible").first();
      if (await submitBtn.isVisible().catch(() => false)) {
        await submitBtn.click({ timeout: 10000 });
      } else {
        await input.press("Enter", { timeout: 10000 });
      }
      await this._settle();
      return await this._resolve();
    } catch (err) {
      await this.close(); // an unexpected failure here must still free the slot
      throw err;
    }
  }

  /** Re-check the current page — used to poll an "approve on your app" checkpoint. */
  async poll() {
    if (this.state !== "checkpoint") {
      const e = new Error("no checkpoint pending");
      e.statusCode = 409;
      throw e;
    }
    await this._settle(2500);
    return this._resolve();
  }

  async _settle(ms = 6000) {
    await Promise.race([
      this.page.waitForLoadState("networkidle").catch(() => {}),
      new Promise((r) => setTimeout(r, ms)),
    ]);
  }

  async _resolve() {
    const url = this.page.url();

    if (FEED_RE.test(url) && !CHECKPOINT_RE.test(url)) {
      const jar = await this._extractJar();
      await this._h?.saveState(); // reuse cookies + localStorage on the next re-login
      this.state = "done";
      this.checkpointType = null;
      await this.close();
      return { status: "connected", jar };
    }

    if (CHECKPOINT_RE.test(url) || (await this._looksLikeChallenge())) {
      this.checkpointType = await this._classifyCheckpoint();
      this.state = "checkpoint";
      this.logger.warn({ url, type: this.checkpointType }, "linkedin login checkpoint");
      if (this.checkpointType === "captcha") {
        // We deliberately don't solve CAPTCHAs — surface it and stop.
        await this.close();
      }
      return { status: "checkpoint", checkpointType: this.checkpointType };
    }

    // Still on the login page => wrong credentials (or a soft error banner).
    const err = await this._errorText();
    const shot = err ? null : await this._saveDebugScreenshot("unresolved");
    this.state = "failed";
    await this.close();
    const e = new Error(err || `login did not complete (at ${url})${shot ? ` — see ${shot}` : ""}`);
    e.statusCode = 401;
    throw e;
  }

  async _looksLikeChallenge() {
    const codeVisible = await CODE_FIELD(this.page).first().isVisible().catch(() => false);
    if (codeVisible) return true;
    return this.page
      .locator('#captcha-internal, iframe[src*="arkose"], iframe[src*="funcaptcha"]')
      .first()
      .isVisible()
      .catch(() => false);
  }

  async _classifyCheckpoint() {
    const has = (sel) =>
      this.page
        .locator(sel)
        .first()
        .isVisible()
        .catch(() => false);
    const bodyText = (
      await this.page.locator("body").innerText({ timeout: 3000 }).catch(() => "")
    ).toLowerCase();

    if (
      (await has('#captcha-internal, iframe[src*="arkose"], iframe[src*="funcaptcha"], iframe[title*="captcha" i]')) ||
      /quick security check|verify you.?re (a )?human|solve this puzzle/i.test(bodyText)
    ) {
      return "captcha";
    }
    if (
      /check your linkedin app|open your linkedin app|we sent a notification|approve this sign|tap the notification/i.test(
        bodyText,
      )
    ) {
      return "in_app";
    }
    if (
      (await has('input[name="pin"], #input__phone_verification_pin, input[autocomplete="one-time-code"]')) ||
      /enter the (\d+.?digit )?code|verification code|two-step verification/i.test(bodyText)
    ) {
      // authenticator vs emailed code — the input is identical; label 2fa if the
      // copy mentions an app, otherwise otp.
      return /authenticator|authentication app|two-step/i.test(bodyText) ? "2fa" : "otp";
    }
    return "otp"; // safest default — a code field the user can try
  }

  async _errorText() {
    // .innerText() auto-waits for the element (default 30s!) before rejecting —
    // most of these selectors won't exist on the redesigned page, so give each
    // a short leash instead of stacking 4×30s of dead waiting.
    for (const sel of [
      "#error-for-password",
      ".form__label--error",
      "[error-for]",
      ".alert-error",
      '[role="alert"]:visible',
      '[aria-live="assertive"]:visible',
    ]) {
      const t = await this.page
        .locator(sel)
        .first()
        .innerText({ timeout: 800 })
        .catch(() => "");
      if (t && t.trim()) return t.trim();
    }
    return null;
  }

  async _extractJar() {
    const cookies = await this._h.context.cookies("https://www.linkedin.com");
    const map = {};
    for (const c of cookies) map[c.name] = c.value;
    return new CookieJar(map);
  }

  async close() {
    clearTimeout(this._closeTimer);
    await this._h?.close();
    this._h = null;
    this.page = null;
    // Not scrubbing `this.password` here: `_resolve()`'s success path calls
    // close() *before* returning, and the caller (sessionManager) still needs
    // it right after to save credentials for reuse. It goes away once nothing
    // still references this LoginAttempt (removed from pendingLogins either way).
  }
}

module.exports = { LoginAttempt, clearBrowserState: clearState };
