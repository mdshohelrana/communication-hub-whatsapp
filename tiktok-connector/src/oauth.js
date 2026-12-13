"use strict";

const crypto = require("crypto");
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

// OAuth state = "<accountId>.<expiry>.<nonce>.<hmac>": signed instead of kept in memory, so a
// login link survives a connector restart/deploy and works on any instance. Not single-use, but
// the code TikTok returns with it is.
const STATE_TTL_MS = 15 * 60_000;
const sign = (body) => crypto.createHmac("sha256", config.clientSecret).update(body).digest("base64url");

function makeState(accountId, now = Date.now()) {
  const body = `${accountId}.${now + STATE_TTL_MS}.${crypto.randomBytes(8).toString("hex")}`;
  return `${body}.${sign(body)}`;
}

/** The accountId a state was made for, or null if it's forged, malformed or expired. */
function readState(state, now = Date.now()) {
  if (!config.clientSecret || typeof state !== "string") return null;
  const i = state.lastIndexOf(".");
  const body = state.slice(0, i);
  const mac = Buffer.from(state.slice(i + 1));
  const expected = Buffer.from(sign(body));
  if (i < 0 || mac.length !== expected.length || !crypto.timingSafeEqual(mac, expected)) return null;
  const [accountId, exp] = body.split(".");
  return Number(exp) > now ? accountId : null;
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
  if (!t && !config.clientKey)
    throw httpError(501, "publishing needs TikTok's official API, which isn't configured — set TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET / TIKTOK_REDIRECT_URI, then POST /connect {} and approve the redirectUrl");
  if (!t) throw httpError(409, "TikTok OAuth not connected for this account — POST /connect {} and open the redirectUrl to approve");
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

/**
 * Photo post (carousel) body: 1–35 JPG/WEBP image URLs on a verified domain, PULL_FROM_URL only.
 * Same video.publish scope and SELF_ONLY rule as videos; poll publishStatus with the publish_id.
 */
function photoPostBody({ imageUrls, title, description, privacyLevel = "SELF_ONLY", coverIndex = 0, disableComment, autoAddMusic = true }) {
  if (!Array.isArray(imageUrls) || imageUrls.length < 1 || imageUrls.length > 35)
    throw httpError(400, "imageUrls must be 1–35 image URLs");
  if (coverIndex < 0 || coverIndex >= imageUrls.length) throw httpError(400, "coverIndex is out of range");
  return {
    post_info: {
      title: title ?? "",
      description: description ?? "",
      privacy_level: privacyLevel,
      disable_comment: !!disableComment,
      auto_add_music: !!autoAddMusic,
    },
    source_info: { source: "PULL_FROM_URL", photo_cover_index: coverIndex, photo_images: imageUrls },
    post_mode: "DIRECT_POST",
    media_type: "PHOTO",
  };
}

const publishPhotos = (accountId, opts) =>
  api(accountId, "POST", "/v2/post/publish/content/init/", photoPostBody(opts));

const publishStatus = (accountId, publishId) =>
  api(accountId, "POST", "/v2/post/publish/status/fetch/", { publish_id: publishId });

module.exports = {
  makeState,
  readState,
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
  photoPostBody,
  publishPhotos,
  publishStatus,
};
