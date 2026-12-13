"use strict";

const fs = require("fs");
const path = require("path");
const config = require("./config");

/**
 * Comments captured in the person's own browser (the bookmark on the backend's
 * /tiktok-capture.html) — TikTok withholds comment lists from the automated browser.
 * Stored per video in sessions/<accountId>/comments/<videoId>.json; logout deletes them.
 */

const httpError = (statusCode, message) => Object.assign(new Error(message), { statusCode });
const MAX_COMMENTS = 1000;

/** Numeric video id from an id or a tiktok.com /@user/video/<id> or /photo/<id> URL; null if neither. */
function videoIdOf(video) {
  const v = String(video ?? "").trim();
  if (/^\d+$/.test(v)) return v;
  const m = v.match(/^https:\/\/(?:www\.|m\.)?tiktok\.com\/@[^/]+\/(?:video|photo)\/(\d+)/);
  return m ? m[1] : null;
}

const str = (v, max) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : null);
const count = (v) => (Number.isFinite(v) && v >= 0 ? Math.floor(v) : null);

/** Validate what the capture page posts and shape it like the live comment list. */
function cleanCapture(body, now = Date.now()) {
  const videoId = videoIdOf(body?.video);
  if (!videoId) throw httpError(400, "video must be a numeric id or a tiktok.com /video/ or /photo/ URL");
  if (!Array.isArray(body.comments)) throw httpError(400, "comments must be an array");
  if (body.comments.length > MAX_COMMENTS) throw httpError(400, `at most ${MAX_COMMENTS} comments per capture`);
  const comments = body.comments.map((c) => ({
    id: null, // not exposed in the page
    text: str(c?.text, 2200) ?? "",
    createdAt: null, // the page only shows relative time — see timeText
    timeText: str(c?.timeText, 40),
    likeCount: count(c?.likeCount),
    replyCount: count(c?.replyCount),
    author: { username: str(c?.username, 100), nickname: str(c?.nickname, 100) },
  }));
  return { videoId, comments, total: comments.length, hasMore: null, source: "browser-capture", capturedAt: now };
}

const file = (accountId, videoId) => path.join(config.sessionsDir, accountId, "comments", `${videoId}.json`);

function save(accountId, capture) {
  fs.mkdirSync(path.dirname(file(accountId, capture.videoId)), { recursive: true });
  fs.writeFileSync(file(accountId, capture.videoId), JSON.stringify(capture));
  return { saved: capture.comments.length, videoId: capture.videoId, capturedAt: capture.capturedAt };
}

function load(accountId, video) {
  const videoId = videoIdOf(video);
  if (!videoId) return null;
  try {
    return JSON.parse(fs.readFileSync(file(accountId, videoId), "utf8"));
  } catch {
    return null;
  }
}

module.exports = { videoIdOf, cleanCapture, save, load };
