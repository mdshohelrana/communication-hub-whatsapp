"use strict";

const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const config = require("./config");

/**
 * Unofficial TikTok DMs: a real Chromium logged in with the account's web
 * cookies, driving tiktok.com/messages. TikTok has no public DM API for
 * personal accounts, and its web IM traffic is signed protobuf, so the DOM is
 * the least-bad surface.
 *
 * ⚠️ Breaks TikTok's ToS; accounts can be restricted. Selectors below are
 * TikTok's data-e2e hooks and WILL drift — they're kept in one place on purpose.
 */
const SEL = {
  chatListItem: '[data-e2e="chat-list-item"]',
  chatItem: '[data-e2e="chat-item"]',
  chatHeaderUser: '[data-e2e="chat-uniqueid"]',
  messageInput: '[data-e2e="message-input-area"] [contenteditable="true"]',
  profileMessageButton: '[data-e2e="message-button"]',
};

const BASE = "https://www.tiktok.com";
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const stateFile = (accountId) => path.join(config.sessionsDir, accountId, "browser-state.json");

/** { sessionid } | { cookieHeader: "a=b; c=d" } -> Playwright cookies for .tiktok.com. */
function parseCookies(creds) {
  const pairs = [];
  if (creds.cookieHeader) {
    for (const part of creds.cookieHeader.split(";")) {
      const i = part.indexOf("=");
      if (i > 0) pairs.push([part.slice(0, i).trim(), part.slice(i + 1).trim()]);
    }
  }
  if (creds.sessionid && !pairs.some(([n]) => n === "sessionid")) pairs.push(["sessionid", creds.sessionid]);
  return pairs.map(([name, value]) => ({ name, value, domain: ".tiktok.com", path: "/", secure: true, sameSite: "None" }));
}

/**
 * DOM messages carry no ids, so derive a stable one: same chat + direction +
 * text + "how many identical messages came before it" in the visible window.
 * ponytail: shifts if old duplicates scroll out of view; backend dedupes on id anyway.
 */
function withIds(chatId, msgs) {
  const counts = new Map();
  return msgs.map((m) => {
    const key = `${m.fromMe ? 1 : 0}|${m.text}`;
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    const id = crypto.createHash("sha1").update(`${chatId}|${key}|${n}`).digest("hex");
    return { ...m, id };
  });
}

class DmSession {
  constructor(accountId, logger, { onMessage, onLoggedOut }) {
    this.accountId = accountId;
    this.logger = logger.child({ accountId, part: "dm" });
    this.onMessage = onMessage;
    this.onLoggedOut = onLoggedOut;
    this.status = "pending";
    this.me = null;
    this.previews = new Map(); // chat-list key -> last preview text
    this.seen = new Map(); // chatId -> Set(message id)
    this.queue = Promise.resolve();
    this.lastSendAt = 0;
  }

  // Serialize everything on the single page (poll vs send).
  run(fn) {
    const p = this.queue.then(fn, fn);
    this.queue = p.catch(() => {});
    return p;
  }

  /** creds: { sessionid | cookieHeader, proxyUrl?, userAgent? }; empty creds = resume from browser-state.json. */
  async start(creds = {}) {
    let chromium;
    try {
      ({ chromium } = require("playwright"));
    } catch {
      throw httpError(501, "TikTok DMs need Playwright — run `npm i && npx playwright install chromium` in tiktok-connector/");
    }
    const launch = { headless: config.dmHeadless, args: ["--disable-blink-features=AutomationControlled", "--no-sandbox"] };
    if (creds.proxyUrl) {
      const u = new URL(creds.proxyUrl);
      launch.proxy = { server: `${u.protocol}//${u.host}`, username: decodeURIComponent(u.username), password: decodeURIComponent(u.password) };
    }
    // Installed Chrome first (no `playwright install` needed), bundled Chromium as fallback.
    this.browser = await chromium.launch({ ...launch, channel: "chrome" }).catch(() => chromium.launch(launch));

    const cookies = parseCookies(creds);
    const ctxOpts = { userAgent: creds.userAgent || config.userAgent, viewport: { width: 1280, height: 800 }, locale: "en-US" };
    if (!cookies.length && fs.existsSync(stateFile(this.accountId))) ctxOpts.storageState = stateFile(this.accountId);
    this.context = await this.browser.newContext(ctxOpts);
    await this.context.addInitScript("Object.defineProperty(navigator, 'webdriver', { get: () => undefined });");
    if (cookies.length) await this.context.addCookies(cookies);
    this.page = await this.context.newPage();

    await this.openInbox();
    if (!this.me) {
      await this.close();
      throw httpError(401, "TikTok cookie isn't logged in (no user on tiktok.com/messages) — copy a fresh sessionid");
    }
    fs.mkdirSync(path.dirname(stateFile(this.accountId)), { recursive: true });
    await this.context.storageState({ path: stateFile(this.accountId) });
    this.status = "connected";
    this.logger.info({ me: this.me }, "TikTok DM session connected");

    // First pass only records what's already there (backlog), later passes forward.
    await this.run(() => this.scanInbox(false));
    this.timer = setInterval(() => this.run(() => this.poll()).catch((err) => this.logger.warn({ err: err.message }, "dm poll failed")), config.dmPollIntervalMs);
  }

  async openInbox() {
    await this.page.goto(`${BASE}/messages`, { waitUntil: "domcontentloaded", timeout: 45000 });
    await this.page.waitForSelector(SEL.chatListItem, { timeout: 15000 }).catch(() => {});
    this.me = await this.page.evaluate(() => {
      try {
        const el = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
        return JSON.parse(el.textContent).__DEFAULT_SCOPE__["webapp.app-context"].user.uniqueId || null;
      } catch {
        return null;
      }
    });
  }

  async poll() {
    await this.openInbox();
    if (!this.me) {
      this.status = "logged_out";
      this.logger.warn("TikTok DM session lost its login");
      await this.close();
      this.onLoggedOut?.();
      return;
    }
    await this.scanInbox(true);
  }

  // Open only conversations whose list preview changed since the last tick.
  async scanInbox(forward) {
    const items = await this.page.$$(SEL.chatListItem);
    for (const item of items.slice(0, 15)) {
      const text = (await item.innerText().catch(() => "")).trim();
      const key = text.split("\n")[0];
      if (!key) continue;
      const before = this.previews.get(key);
      this.previews.set(key, text);
      if (!forward || before === undefined || before === text) continue;

      await item.click();
      await this.page.waitForSelector(SEL.chatItem, { timeout: 10000 }).catch(() => {});
      await sleep(800);
      const { chatId, msgs } = await this.readOpenChat();
      if (chatId) this.forwardNew(chatId, msgs);
    }
  }

  async readOpenChat() {
    const raw = await this.page.evaluate(
      ({ SEL, me }) => {
        const header = document.querySelector(SEL.chatHeaderUser)?.textContent?.trim().replace(/^@/, "") || null;
        let lastSender = null;
        const msgs = [...document.querySelectorAll(SEL.chatItem)].map((el) => {
          const href = el.querySelector('a[href*="/@"]')?.getAttribute("href") || "";
          const sender = (href.match(/\/@([^/?]+)/) || [])[1] || lastSender;
          lastSender = sender;
          return { from: sender, fromMe: sender === me, text: el.innerText.trim() };
        });
        return { chatId: header, msgs: msgs.filter((m) => m.text) };
      },
      { SEL, me: this.me },
    );
    return { chatId: raw.chatId, msgs: withIds(raw.chatId, raw.msgs.slice(-30)) };
  }

  forwardNew(chatId, msgs) {
    let seen = this.seen.get(chatId);
    if (!seen) {
      // First time we open this chat: everything but the newest message is history.
      seen = new Set(msgs.slice(0, -1).map((m) => m.id));
      this.seen.set(chatId, seen);
    }
    for (const m of msgs) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      this.onMessage({ chatId, messageId: m.id, from: m.fromMe ? this.me : m.from || chatId, fromMe: m.fromMe, text: m.text, createdAt: Date.now() });
    }
  }

  /** Send a text DM to a username (chatId). Returns the id the poller will see for it. */
  send(username, text) {
    return this.run(async () => {
      if (this.status !== "connected") throw httpError(409, "TikTok DM session not connected");
      const wait = this.lastSendAt + config.dmMinSendGapMs - Date.now();
      if (wait > 0) await sleep(wait);

      const user = username.replace(/^@/, "");
      await this.page.goto(`${BASE}/@${encodeURIComponent(user)}`, { waitUntil: "domcontentloaded", timeout: 45000 });
      const btn = await this.page.waitForSelector(SEL.profileMessageButton, { timeout: 15000 }).catch(() => null);
      if (!btn) throw httpError(422, `can't DM @${user} (no Message button — not mutual / DMs closed?)`);
      await btn.click();
      const input = await this.page.waitForSelector(SEL.messageInput, { timeout: 15000 });
      await input.click();
      await this.page.keyboard.type(text, { delay: 40 + Math.random() * 60 });
      await this.page.keyboard.press("Enter");
      this.lastSendAt = Date.now();
      await sleep(2500);

      // Mark this chat as read so the poller doesn't re-forward our own message.
      const { chatId, msgs } = await this.readOpenChat();
      const key = chatId || user;
      const seen = this.seen.get(key) ?? new Set();
      msgs.forEach((m) => seen.add(m.id));
      this.seen.set(key, seen);
      const mine = msgs.filter((m) => m.fromMe && m.text === text).at(-1);
      return { id: mine?.id ?? null };
    });
  }

  async close() {
    clearInterval(this.timer);
    await this.browser?.close().catch(() => {});
    this.browser = null;
  }
}

/**
 * Real login: opens a visible browser on tiktok.com/login so a person can sign in
 * any way TikTok offers (Google SSO, QR code from the app, phone). Resolves once
 * the `sessionid` cookie appears and saves it as the browser state DmSession resumes from.
 * Needs a display, so it only works when the connector runs on your machine (not in Docker).
 */
async function browserLogin(accountId, logger, { timeoutMs = 5 * 60_000 } = {}) {
  const { chromium } = require("playwright");
  const opts = { headless: false, ignoreDefaultArgs: ["--enable-automation"], args: ["--disable-blink-features=AutomationControlled"] };
  // Installed Chrome passes Google's "is this browser secure" check far more often than bundled Chromium.
  const browser = await chromium.launch({ ...opts, channel: "chrome" }).catch(() => chromium.launch(opts));
  try {
    const context = await browser.newContext({ viewport: null, locale: "en-US" });
    const page = await context.newPage();
    await page.goto(`${BASE}/login`, { waitUntil: "domcontentloaded", timeout: 45000 });
    logger.info({ accountId }, "TikTok login window open — sign in there");
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      if (!browser.isConnected()) throw httpError(400, "login window was closed");
      const cookies = await context.cookies(BASE).catch(() => []);
      if (cookies.some((c) => c.name === "sessionid" && c.value)) {
        await sleep(3000); // let TikTok finish setting the rest of the cookies
        fs.mkdirSync(path.dirname(stateFile(accountId)), { recursive: true });
        await context.storageState({ path: stateFile(accountId) });
        return;
      }
      await sleep(2000);
    }
    throw httpError(408, "TikTok login timed out");
  } finally {
    await browser.close().catch(() => {});
  }
}

const clearState = (accountId) => fs.rmSync(stateFile(accountId), { force: true });
const hasState = (accountId) => fs.existsSync(stateFile(accountId));

module.exports = { DmSession, browserLogin, parseCookies, withIds, clearState, hasState, SEL };
