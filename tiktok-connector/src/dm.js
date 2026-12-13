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
  // Inbox, as of Dec 2026 (old names kept after the comma in case TikTok rolls back).
  chatListItem: '[data-e2e="dm-new-conversation-item"], [data-e2e="chat-list-item"]',
  chatItem: '[data-e2e="dm-new-chat-item"], [data-e2e="chat-item"]',
  messageText: '[data-e2e="dm-new-message-text"]',
  timeSeparator: '[data-e2e="dm-new-time-separator"]',
  chatHeaderUser: '[data-e2e="chat-uniqueid"]',
  messageInput: '[data-e2e="message-input-area"] [contenteditable="true"]',
  profileMessageButton: '[data-e2e="message-button"]',
  // Video page comments. UNVERIFIED against live TikTok — fix here if posting can't find the box.
  commentIcon: '[data-e2e="comment-icon"], [data-e2e="browse-comment-icon"]',
  commentInput: '[data-e2e="comment-input"] [contenteditable="true"]',
  commentPost: '[data-e2e="comment-post"]',
};

const BASE = "https://www.tiktok.com";
const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const BLOCKED = (what, alternative) =>
  `TikTok refused to load the ${what} for this automated browser (empty response). ${alternative}`;

/**
 * A tiktok.com video URL, or a bare numeric id (taken as one of the logged-in account's videos).
 * Anything off tiktok.com is refused: this browser carries the account's cookies.
 */
function videoPageUrl(video, me) {
  const v = String(video ?? "").trim();
  if (/^\d+$/.test(v)) return `${BASE}/@${me}/video/${v}`;
  let u;
  try {
    u = new URL(v);
  } catch {
    throw httpError(400, "video must be a tiktok.com video URL or a numeric video id");
  }
  if (u.protocol !== "https:" || !/(^|\.)tiktok\.com$/.test(u.hostname))
    throw httpError(400, "video must be a tiktok.com video URL or a numeric video id");
  return u.href;
}

/** The web app's own /api/comment/list/ JSON -> our shape. */
function shapeComments(json) {
  return {
    comments: (json?.comments ?? []).map((c) => ({
      id: c.cid,
      text: c.text ?? "",
      createdAt: c.create_time ? c.create_time * 1000 : null,
      likeCount: c.digg_count ?? 0,
      replyCount: c.reply_comment_total ?? 0,
      author: { username: c.user?.unique_id ?? null, nickname: c.user?.nickname ?? null },
    })),
    total: json?.total ?? null,
    hasMore: !!json?.has_more,
  };
}

// Web profile/videos use the official Display API's field names, so callers handle both sources the same way.
/** Profile page rehydration `webapp.user-detail`.userInfo -> { user }. */
function shapeWebProfile(info) {
  const u = info?.user ?? {};
  const s = info?.stats ?? info?.statsV2 ?? {};
  const n = (v) => (v == null ? null : Number(v));
  return {
    user: {
      open_id: null,
      username: u.uniqueId ?? null,
      display_name: u.nickname ?? null,
      avatar_url: u.avatarLarger ?? u.avatarMedium ?? null,
      bio_description: u.signature ?? null,
      is_verified: !!u.verified,
      is_private: !!u.privateAccount,
      follower_count: n(s.followerCount),
      following_count: n(s.followingCount),
      likes_count: n(s.heartCount ?? s.heart),
      video_count: n(s.videoCount),
    },
    source: "web",
  };
}

/** The profile page's own /api/post/item_list/ JSON -> { videos, cursor, has_more }. Photo posts included. */
function shapeWebVideos(json, username) {
  const n = (v) => Number(v ?? 0);
  return {
    videos: (json?.itemList ?? []).map((it) => {
      const s = it.stats ?? it.statsV2 ?? {};
      const photo = !!it.imagePost;
      return {
        id: it.id,
        media_type: photo ? "PHOTO" : "VIDEO",
        title: null,
        video_description: it.desc ?? "",
        duration: it.video?.duration ?? null,
        create_time: it.createTime ? Number(it.createTime) : null,
        cover_image_url: it.video?.cover ?? it.imagePost?.cover?.imageURL?.urlList?.[0] ?? null,
        share_url: `${BASE}/@${it.author?.uniqueId ?? username}/${photo ? "photo" : "video"}/${it.id}`,
        embed_link: null,
        // Signed CDN links: expire within hours and need the session's cookies + a tiktok.com Referer.
        play_url: it.video?.playAddr || null,
        download_url: it.video?.downloadAddr || null,
        images: (it.imagePost?.images ?? []).map((i) => i.imageURL?.urlList?.[0]).filter(Boolean),
        like_count: n(s.diggCount),
        comment_count: n(s.commentCount),
        share_count: n(s.shareCount),
        view_count: n(s.playCount),
      };
    }),
    cursor: json?.cursor ?? null,
    has_more: !!json?.hasMore,
    source: "web",
  };
}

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
 * TikTok's own message id when the DOM exposes it (`more-action-icon-msg-<id>`); otherwise
 * derive a stable one: same chat + direction + text + "how many identical messages came before it".
 * ponytail: the fallback shifts if old duplicates scroll out of view; backend dedupes on id anyway.
 */
function withIds(chatId, msgs) {
  const counts = new Map();
  return msgs.map((m) => {
    const key = `${m.fromMe ? 1 : 0}|${m.text}`;
    const n = counts.get(key) ?? 0;
    counts.set(key, n + 1);
    const id = m.mid || crypto.createHash("sha1").update(`${chatId}|${key}|${n}`).digest("hex");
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
    this.forwarding = Promise.resolve(); // one webhook at a time, in chat order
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

    // First pass opens every chat and forwards what's visible (backfill; the backend's unique
    // index on the message id makes repeats on later restarts a no-op). Later passes: changed chats only.
    await this.run(() => this.scanInbox());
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
    await this.scanInbox();
  }

  // Open each conversation whose list preview changed since the last pass (first pass: all of them).
  // ponytail: top 15 chats only; opening a chat marks it read on TikTok.
  async scanInbox() {
    const count = Math.min((await this.page.$$(SEL.chatListItem)).length, 15);
    for (let i = 0; i < count; i++) {
      const item = (await this.page.$$(SEL.chatListItem))[i]; // re-query: the list re-renders on click
      if (!item) break;
      const text = (await item.innerText().catch(() => "")).trim();
      const key = (await item.getAttribute("data-conv-id").catch(() => null)) || text.split("\n")[0];
      if (!key) continue;
      const before = this.previews.get(key);
      this.previews.set(key, text);
      if (before === text) continue;

      await item.click();
      await this.page.waitForFunction((el) => el.getAttribute("aria-selected") === "true", item, { timeout: 5000 }).catch(() => {});
      await this.page.waitForSelector(SEL.chatItem, { timeout: 10000 }).catch(() => {});
      await sleep(1200);
      const { chatId, msgs } = await this.readOpenChat();
      if (chatId) this.forwardNew(chatId, msgs);
    }
  }

  async readOpenChat() {
    const raw = await this.page.evaluate(
      ({ SEL, me }) => {
        const header = document.querySelector(SEL.chatHeaderUser)?.textContent?.trim().replace(/^@/, "") || null;
        let lastSender = null;
        let at = null; // from the "December 8, 2026 12:05" separators above each run of messages
        const msgs = [];
        for (const el of document.querySelectorAll(`${SEL.timeSeparator}, ${SEL.chatItem}`)) {
          if (el.matches(SEL.timeSeparator)) {
            const t = Date.parse(el.innerText.trim());
            at = Number.isNaN(t) ? null : t;
            continue;
          }
          const href = el.querySelector('a[href*="/@"]')?.getAttribute("href") || "";
          const sender = (href.match(/\/@([^/?]+)/) || [])[1] || lastSender;
          lastSender = sender;
          const mid = el.querySelector('[id^="more-action-icon-msg-"]')?.id.slice("more-action-icon-msg-".length) || null;
          const text = (el.querySelector(SEL.messageText)?.innerText ?? el.innerText).trim();
          msgs.push({ mid, from: sender, fromMe: sender === me, text, at });
        }
        return { chatId: header, msgs: msgs.filter((m) => m.text) };
      },
      { SEL, me: this.me },
    );
    return { chatId: raw.chatId, msgs: withIds(raw.chatId, raw.msgs.slice(-30)) };
  }

  // Forward every message of this chat not forwarded yet in this process (repeats across restarts are deduped by the backend).
  forwardNew(chatId, msgs) {
    const seen = this.seen.get(chatId) ?? new Set();
    this.seen.set(chatId, seen);
    for (const m of msgs) {
      if (seen.has(m.id)) continue;
      seen.add(m.id);
      const raw = { chatId, messageId: m.id, from: m.fromMe ? this.me : m.from || chatId, fromMe: m.fromMe, text: m.text, createdAt: m.at ?? Date.now() };
      this.forwarding = this.forwarding.then(() => this.onMessage(raw)).catch(() => {});
    }
  }

  /** Send a text DM to a username (chatId). Returns the id the poller will see for it. */
  send(username, text) {
    return this.run(async () => {
      await this.ready({ write: true });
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

      // Our own message is stored by the backend's send path, so mark it seen; forward anything else new in the chat.
      const { chatId, msgs } = await this.readOpenChat();
      const key = chatId || user;
      const mine = msgs.filter((m) => m.fromMe && m.text === text).at(-1);
      if (mine) this.seen.set(key, (this.seen.get(key) ?? new Set()).add(mine.id));
      this.forwardNew(key, msgs);
      return { id: mine?.id ?? null };
    });
  }

  // Connected check; writes (DM, comment) also wait out the per-account gap so bursts don't get flagged.
  async ready({ write = false } = {}) {
    if (this.status !== "connected") throw httpError(409, "TikTok web session not connected — connect with a sessionid cookie or a real login");
    if (!write) return;
    const wait = this.lastSendAt + config.dmMinSendGapMs - Date.now();
    if (wait > 0) await sleep(wait);
  }

  // Run `trigger` and resolve with the JSON of the first response whose URL contains `urlPart`, or null.
  async captureJson(urlPart, trigger, timeout = 15000) {
    const resp = this.page.waitForResponse((r) => r.url().includes(urlPart), { timeout }).catch(() => null);
    await trigger();
    const r = await resp;
    return r ? r.json().catch(() => ({})) : null;
  }

  /**
   * First page (~20) of a video's top-level comments, read from the /api/comment/list/
   * call TikTok's own page makes — so no request signing on our side.
   * ponytail: first page only; scroll the comment panel for more when someone needs it.
   */
  listComments(video) {
    return this.run(async () => {
      await this.ready();
      const url = videoPageUrl(video, this.me);
      let json = await this.captureJson("/api/comment/list/", () =>
        this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }));
      // Some layouts only load comments once the comment icon is clicked.
      if (!json) json = await this.captureJson("/api/comment/list/", () => this.page.click(SEL.commentIcon, { timeout: 5000 }).catch(() => {}), 10000);
      if (!json) throw httpError(502, "TikTok didn't load comments for that video (private, comments off, or the page changed)");
      // A real answer always has status_code; an empty 200 body is TikTok refusing this automated browser.
      if (!("status_code" in json)) throw httpError(503, BLOCKED("comments", `Capture them from your own browser with the bookmark on ${config.backendUrl}/tiktok-capture.html, or use the TikTok API for Business`));
      if (json.status_code) throw httpError(502, `TikTok comment list failed: ${json.status_msg || json.status_code}`);
      return shapeComments(json);
    });
  }

  /** Post a top-level comment as the logged-in account. Returns TikTok's comment id when it confirms. */
  postComment(video, text) {
    return this.run(async () => {
      await this.ready({ write: true });
      const url = videoPageUrl(video, this.me);
      await this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 });
      let input = await this.page.waitForSelector(SEL.commentInput, { timeout: 10000 }).catch(() => null);
      if (!input) {
        await this.page.click(SEL.commentIcon, { timeout: 5000 }).catch(() => {});
        input = await this.page.waitForSelector(SEL.commentInput, { timeout: 10000 }).catch(() => null);
      }
      if (!input) throw httpError(422, "no comment box on that video (comments off, or this account can't comment)");
      await input.click();
      await this.page.keyboard.type(text, { delay: 40 + Math.random() * 60 });

      const json = await this.captureJson("/api/comment/publish/", async () => {
        const post = await this.page.$(SEL.commentPost);
        await (post ? post.click() : this.page.keyboard.press("Enter"));
      });
      this.lastSendAt = Date.now();
      if (json?.status_code) throw httpError(422, `TikTok refused the comment: ${json.status_msg || json.status_code}`);
      return { status: json ? "posted" : "unconfirmed", id: json?.comment?.cid ?? null };
    });
  }

  /**
   * Open the logged-in account's profile page -> { info (rehydrated userInfo), items (item_list JSON), captcha }.
   * TikTok re-navigates the page right after load, which can abort our goto and wipe the JS context
   * mid-read — so the abort is tolerated and the read retried.
   */
  async openOwnProfile({ withVideos }) {
    const url = `${BASE}/@${encodeURIComponent(this.me)}`;
    const go = () => this.page.goto(url, { waitUntil: "domcontentloaded", timeout: 45000 }).catch((err) => {
      if (/ERR_HTTP_RESPONSE_CODE_FAILURE/.test(err.message))
        throw httpError(503, "TikTok answered the profile page with an error status (rate limit or block on this session) — wait a while and retry");
      if (!/ERR_ABORTED/.test(err.message)) throw err;
    });
    const items = withVideos ? await this.captureJson("/api/post/item_list/", go, 20000) : (await go(), null);
    let read = null;
    for (let i = 0; i < 5 && !read?.info; i++) {
      if (i) await sleep(1500);
      read = await this.page.evaluate(() => {
        let info = null;
        try {
          const el = document.getElementById("__UNIVERSAL_DATA_FOR_REHYDRATION__");
          info = JSON.parse(el.textContent).__DEFAULT_SCOPE__["webapp.user-detail"].userInfo ?? null;
        } catch {}
        return { info, captcha: !!document.querySelector('[id*="captcha" i], [class*="captcha" i]') };
      }).catch(() => null);
    }
    return { info: read?.info ?? null, items, captcha: !!read?.captcha };
  }

  /** Own profile + follower/like/video counts, from tiktok.com/@me. */
  webProfile() {
    return this.run(async () => {
      await this.ready();
      const { info } = await this.openOwnProfile({ withVideos: false });
      if (!info?.user) throw httpError(502, "couldn't read the profile from tiktok.com (page changed?)");
      return shapeWebProfile(info);
    });
  }

  /**
   * Own posts (videos and photo posts) with like/comment/share/view counts, from the item_list
   * call the profile page makes itself.
   * ponytail: first page only (~16–35 posts); scroll the grid to load more when someone needs older posts.
   */
  webVideos() {
    return this.run(async () => {
      await this.ready();
      const { info, items, captcha } = await this.openOwnProfile({ withVideos: true });
      if (items?.statusCode) throw httpError(502, `TikTok post list failed: ${items.statusMsg || items.statusCode}`);
      if (Array.isArray(items?.itemList)) return shapeWebVideos(items, this.me);
      // No usable list (TikTok answers with an empty body when it's blocking, or for 0 posts).
      if (info?.stats && Number(info.stats.videoCount) === 0) return shapeWebVideos({}, this.me);
      if (captcha)
        throw httpError(503, "TikTok is showing a CAPTCHA to this session, so the post list didn't load — solve it in a normal browser on this account (or reconnect with a real login), then retry");
      if (items && !("statusCode" in items)) throw httpError(503, BLOCKED("post list", "Use the official API for videos and counts (TIKTOK_CLIENT_KEY + POST /connect {})"));
      throw httpError(502, "TikTok didn't load the post list (page changed?)");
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

module.exports = { DmSession, browserLogin, parseCookies, withIds, videoPageUrl, shapeComments, shapeWebProfile, shapeWebVideos, clearState, hasState, SEL };
