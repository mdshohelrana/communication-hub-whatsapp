"use strict";

const fs = require("fs");
const path = require("path");
const config = require("./config");

/**
 * Official TikTok API: Login Kit (OAuth 2, web) + Display API + Content Posting API.
 * https://developers.tiktok.com/doc/oauth-user-access-token-management
 * Tokens live in sessions/<accountId>/oauth.json; access ~24h, refresh ~365d.
 */

const AUTH_URL = "https://www.tiktok.com/v2/auth/authorize/";
const API = "https://open.tiktokapis.com";

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });

function requireApp() {
  if (!config.clientKey || !config.clientSecret)
    throw httpError(501, "TikTok OAuth isn't configured — set TIKTOK_CLIENT_KEY and TIKTOK_CLIENT_SECRET");
}

function authorizeUrl(state) {
  const q = new URLSearchParams({
    client_key: config.clientKey,
    scope: config.scopes,
    response_type: "code",
    redirect_uri: config.redirectUri,
    state,
  });
  return `${AUTH_URL}?${q}`;
}

// ---- token storage ----
const tokenFile = (accountId) => path.join(config.sessionsDir, accountId, "oauth.json");

function loadTokens(accountId) {
  try {
    return JSON.parse(fs.readFileSync(tokenFile(accountId), "utf8"));
  } catch {
    return null;
  }
}

function saveTokens(accountId, tokens) {
  fs.mkdirSync(path.dirname(tokenFile(accountId)), { recursive: true });
  fs.writeFileSync(tokenFile(accountId), JSON.stringify(tokens, null, 2), { mode: 0o600 });
}

// TikTok returns relative lifetimes; store absolute expiry so a restart keeps working.
function toStored(t, now = Date.now()) {
  return {
    access_token: t.access_token,
    refresh_token: t.refresh_token,
    open_id: t.open_id,
    scope: t.scope,
    expires_at: now + t.expires_in * 1000,
    refresh_expires_at: now + t.refresh_expires_in * 1000,
  };
}

// Refresh a minute early so a request never races the expiry.
const needsRefresh = (tokens, now = Date.now()) => tokens.expires_at - 60_000 <= now;

async function tokenRequest(params) {
  requireApp();
  const res = await fetch(`${API}/v2/oauth/token/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: config.clientKey, client_secret: config.clientSecret, ...params }),
  });
  const body = await res.json().catch(() => ({}));
  if (!res.ok || body.error || !body.access_token)
    throw httpError(401, `tiktok token request failed: ${body.error_description || body.error || res.status}`);
  return toStored(body);
}

const exchangeCode = (code) =>
  tokenRequest({ code, grant_type: "authorization_code", redirect_uri: config.redirectUri });

async function revoke(accountId) {
  const t = loadTokens(accountId);
  if (!t || !config.clientKey) return;
  await fetch(`${API}/v2/oauth/revoke/`, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({ client_key: config.clientKey, client_secret: config.clientSecret, token: t.access_token }),
  }).catch(() => {});
}

/** A valid access token for the account, refreshing (and persisting) when needed. */
async function accessToken(accountId) {
  let t = loadTokens(accountId);
  if (!t) throw httpError(409, "TikTok OAuth not connected for this account — POST /connect first");
  if (needsRefresh(t)) {
    t = await tokenRequest({ grant_type: "refresh_token", refresh_token: t.refresh_token });
    saveTokens(accountId, t);
  }
  return t.access_token;
}

/** Call an open.tiktokapis.com endpoint; returns `data`, throws on TikTok's `error.code != ok`. */
async function api(accountId, method, pathAndQuery, body) {
  const token = await accessToken(accountId);
  const res = await fetch(`${API}${pathAndQuery}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, "Content-Type": "application/json; charset=UTF-8" },
    body: body ? JSON.stringify(body) : undefined,
  });
  const json = await res.json().catch(() => ({}));
  const code = json.error?.code;
  if (!res.ok || (code && code !== "ok")) {
    const status = code === "access_token_invalid" ? 401 : res.status >= 400 ? res.status : 502;
    throw httpError(status, `tiktok api ${pathAndQuery}: ${json.error?.message || code || res.status}`);
  }
  return json.data ?? {};
}

const getProfile = (accountId) =>
  api(accountId, "GET", "/v2/user/info/?fields=open_id,union_id,avatar_url,display_name");

const VIDEO_FIELDS =
  "id,title,video_description,duration,cover_image_url,share_url,embed_link,create_time," +
  "like_count,comment_count,share_count,view_count";

const listVideos = (accountId, { cursor, maxCount = 20 } = {}) =>
  api(accountId, "POST", `/v2/video/list/?fields=${VIDEO_FIELDS}`, {
    max_count: Math.min(Math.max(maxCount, 1), 20),
    ...(cursor ? { cursor: Number(cursor) } : {}),
  });

const creatorInfo = (accountId) => api(accountId, "POST", "/v2/post/publish/creator_info/query/");

/**
 * Direct Post from a public URL (the URL's domain must be verified on the TikTok app).
 * Unaudited apps may only post with privacyLevel SELF_ONLY.
 */
const publishVideo = (accountId, { videoUrl, title, privacyLevel = "SELF_ONLY", disableComment, disableDuet, disableStitch }) =>
  api(accountId, "POST", "/v2/post/publish/video/init/", {
    post_info: {
      title: title ?? "",
      privacy_level: privacyLevel,
      disable_comment: !!disableComment,
      disable_duet: !!disableDuet,
      disable_stitch: !!disableStitch,
    },
    source_info: { source: "PULL_FROM_URL", video_url: videoUrl },
  });

const publishStatus = (accountId, publishId) =>
  api(accountId, "POST", "/v2/post/publish/status/fetch/", { publish_id: publishId });

module.exports = {
  authorizeUrl,
  requireApp,
  loadTokens,
  saveTokens,
  toStored,
  needsRefresh,
  exchangeCode,
  revoke,
  getProfile,
  listVideos,
  creatorInfo,
  publishVideo,
  publishStatus,
};
