"use strict";

const bool = (v, def) => (v == null ? def : /^(1|true|yes)$/i.test(String(v)));
const int = (v, def) => (v == null || v === "" ? def : parseInt(v, 10));
const port = int(process.env.PORT, 3003);
const publicUrl = process.env.CONNECTOR_PUBLIC_URL ?? `http://localhost:${port}`;

module.exports = {
  port,
  publicUrl,

  // .NET backend base URL and the shared secret both sides check.
  backendUrl: process.env.BACKEND_URL ?? "http://localhost:5080",
  connectorSecret: process.env.CONNECTOR_SECRET ?? "dev-connector-secret",

  // sessions/<accountId>/oauth.json (tokens) + browser-state.json (DM cookies).
  sessionsDir: process.env.SESSIONS_DIR ?? "./sessions",

  // ---- Official API (TikTok for Developers app) ----
  clientKey: process.env.TIKTOK_CLIENT_KEY ?? null,
  clientSecret: process.env.TIKTOK_CLIENT_SECRET ?? null,
  // Must exactly match a Redirect URI registered on the TikTok app (https, so use a tunnel in dev).
  redirectUri: process.env.TIKTOK_REDIRECT_URI ?? `${publicUrl}/oauth/callback`,
  scopes: process.env.TIKTOK_SCOPES ?? "user.info.basic,video.list,video.publish",

  // ---- Unofficial DM session (Playwright on tiktok.com/messages) ----
  dmHeadless: bool(process.env.DM_HEADLESS, true),
  dmPollIntervalMs: int(process.env.DM_POLL_INTERVAL_MS, 60000),
  // Minimum gap between two outbound DMs on one account — TikTok flags bursts fast.
  dmMinSendGapMs: int(process.env.DM_MIN_SEND_GAP_MS, 20000),
  userAgent:
    process.env.DEFAULT_USER_AGENT ??
    "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 " +
      "(KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
};
