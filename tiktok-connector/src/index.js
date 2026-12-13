"use strict";

const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");

const config = require("./config");
const oauth = require("./oauth");
const dm = require("./dm");
const captures = require("./captures");
const { reportStatus, forwardMessage } = require("./backend");

const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
});

const app = express();
app.use(express.json({ limit: "1mb" }));

const dmSessions = new Map(); // accountId -> DmSession
const loginsInFlight = new Set(); // accountIds with a login window open

function snapshot(accountId, redirectUrl) {
  const tokens = oauth.loadTokens(accountId);
  const dmStatus = dmSessions.get(accountId)?.status ?? null;
  const connected = !!tokens || dmStatus === "connected";
  return {
    status: connected ? "connected" : "waiting_for_credentials",
    redirectUrl: redirectUrl ?? null,
    oauth: !!tokens,
    dm: dmStatus,
    externalAccountId: tokens?.open_id ?? null,
  };
}

async function startDm(accountId, creds) {
  await dmSessions.get(accountId)?.close();
  const session = new dm.DmSession(accountId, logger, {
    onMessage: (raw) => forwardMessage(accountId, raw, logger),
    onLoggedOut: () => {
      dmSessions.delete(accountId);
      dm.clearState(accountId);
      if (!oauth.loadTokens(accountId)) reportStatus(accountId, "logged_out", {}, logger);
    },
  });
  await session.start(creds);
  dmSessions.set(accountId, session);
}

const wrap = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
};

app.get("/health", (_req, res) => res.json({ status: "ok", dmSessions: dmSessions.size }));

// TikTok redirects the user's browser here after they approve the app (public, no secret).
app.get("/oauth/callback", async (req, res) => {
  const { code, state, error, error_description: desc } = req.query;
  const accountId = oauth.readState(state);
  if (!accountId) return res.status(400).type("text").send("Unknown or expired login link — start the connect again.");
  if (error || !code) return res.status(400).type("text").send(`TikTok login cancelled: ${desc || error || "no code"}`);
  try {
    const tokens = await oauth.exchangeCode(code);
    oauth.saveTokens(accountId, tokens);
    await reportStatus(accountId, "connected", { externalAccountId: tokens.open_id }, logger);
    logger.info({ accountId }, "TikTok OAuth connected");
    res.type("text").send("TikTok connected. You can close this tab.");
  } catch (err) {
    logger.warn({ err: err.message }, "TikTok OAuth exchange failed");
    res.status(502).type("text").send("TikTok login failed — start the connect again.");
  }
});

// ---- Shared-secret gate for everything the .NET backend calls ----
app.use((req, res, next) => {
  if (req.get("X-Connector-Secret") !== config.connectorSecret) return res.status(401).json({ error: "bad connector secret" });
  next();
});

app.get("/sessions", (_req, res) => {
  const out = {};
  for (const id of new Set([...dmSessions.keys(), ...listAccounts()])) out[id] = snapshot(id);
  res.json(out);
});

// Body: {} -> OAuth (returns redirectUrl) | { sessionid | cookieHeader, proxyUrl?, userAgent? } -> DM session.
app.post("/accounts/:id/connect", wrap(async (req) => {
  const id = req.params.id;
  const creds = req.body ?? {};
  if (creds.login === "browser") {
    // Returns at once; the person signs in in the opened window, status is pushed to the backend after.
    if (!loginsInFlight.has(id)) {
      loginsInFlight.add(id);
      dm.browserLogin(id, logger)
        .then(() => startDm(id, {}))
        .then(() => reportStatus(id, "connected", {}, logger))
        .catch((err) => logger.warn({ accountId: id, err: err.message }, "TikTok browser login failed"))
        .finally(() => loginsInFlight.delete(id));
    }
    return { ...snapshot(id), status: "connecting" };
  }
  if (creds.sessionid || creds.cookieHeader) {
    await startDm(id, creds);
    return snapshot(id);
  }
  if (oauth.loadTokens(id)) return snapshot(id);
  if (!config.clientKey) return snapshot(id); // DM-only deployment: caller must send a cookie
  oauth.requireApp();
  return snapshot(id, oauth.authorizeUrl(oauth.makeState(id)));
}));

app.get("/accounts/:id/status", (req, res) => res.json(snapshot(req.params.id)));

// DM send: { to: username, text }.
app.post("/accounts/:id/send", wrap(async (req) => {
  const { to, text } = req.body ?? {};
  if (!to || !text) throw Object.assign(new Error("to and text are required"), { statusCode: 400 });
  const session = dmSessions.get(req.params.id);
  if (!session) throw Object.assign(new Error("no TikTok DM session — connect with a sessionid cookie first"), { statusCode: 409 });
  return { status: "sent", ...(await session.send(to, text)) };
}));

// ---- Profile / own posts: official API when the account has OAuth tokens, else the logged-in web session ----
app.get("/accounts/:id/profile", wrap((req) =>
  oauth.loadTokens(req.params.id) ? oauth.getProfile(req.params.id) : webSession(req.params.id).webProfile()));
app.get("/accounts/:id/videos", wrap((req) =>
  oauth.loadTokens(req.params.id)
    ? oauth.listVideos(req.params.id, { cursor: req.query.cursor, maxCount: parseInt(req.query.count ?? "20", 10) })
    : webSession(req.params.id).webVideos()));

// ---- Official API only (publishing) ----
app.get("/accounts/:id/creator-info", wrap((req) => oauth.creatorInfo(req.params.id)));
app.post("/accounts/:id/videos", wrap((req) => {
  if (!req.body?.videoUrl) throw Object.assign(new Error("videoUrl is required"), { statusCode: 400 });
  return oauth.publishVideo(req.params.id, req.body);
}));
app.get("/accounts/:id/videos/publish/:publishId", wrap((req) => oauth.publishStatus(req.params.id, req.params.publishId)));
// Photo post: { imageUrls[], title?, description?, privacyLevel?, coverIndex? } -> { publish_id }; same status route.
app.post("/accounts/:id/photos", wrap((req) => oauth.publishPhotos(req.params.id, req.body ?? {})));

// ---- Comments (web session, like DMs — there's no official comment API for personal accounts) ----
const COMMENT_MAX = 150; // TikTok's own limit
function webSession(id) {
  const s = dmSessions.get(id);
  if (!s) throw Object.assign(new Error("no TikTok web session — connect with a sessionid cookie or a real login first"), { statusCode: 409 });
  return s;
}
// A browser capture of that video wins; otherwise try live (TikTok currently withholds it -> 503).
app.get("/accounts/:id/comments", wrap((req) => {
  if (!req.query.video) throw Object.assign(new Error("video is required (tiktok.com video URL or video id)"), { statusCode: 400 });
  return captures.load(req.params.id, req.query.video) ?? webSession(req.params.id).listComments(req.query.video);
}));
// From the capture page: { video, comments: [{ username, nickname, text, likeCount, replyCount, timeText }] }.
app.post("/accounts/:id/comments/captured", wrap((req) => captures.save(req.params.id, captures.cleanCapture(req.body))));
app.post("/accounts/:id/comments", wrap((req) => {
  const { video, text } = req.body ?? {};
  if (!video || !text?.trim()) throw Object.assign(new Error("video and text are required"), { statusCode: 400 });
  if (text.length > COMMENT_MAX) throw Object.assign(new Error(`text is longer than ${COMMENT_MAX} characters`), { statusCode: 400 });
  return webSession(req.params.id).postComment(video, text);
}));

app.post("/accounts/:id/logout", wrap(async (req) => {
  const id = req.params.id;
  await dmSessions.get(id)?.close();
  dmSessions.delete(id);
  await oauth.revoke(id);
  fs.rmSync(path.join(config.sessionsDir, id), { recursive: true, force: true });
  return { status: "logged_out" };
}));

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error({ err: err.message, stack: err.stack }, "request failed");
  res.status(500).json({ error: "internal error" });
});

function listAccounts() {
  try {
    return fs.readdirSync(config.sessionsDir, { withFileTypes: true }).filter((e) => e.isDirectory()).map((e) => e.name);
  } catch {
    return [];
  }
}

// Resume on boot: OAuth needs nothing (tokens on disk); DM reopens its saved browser state.
async function resumeAll() {
  for (const id of listAccounts()) {
    if (!dm.hasState(id)) continue;
    try {
      await startDm(id, {});
      await reportStatus(id, "connected", {}, logger);
      logger.info({ accountId: id }, "resumed TikTok DM session on boot");
    } catch (err) {
      logger.warn({ accountId: id, err: err.message }, "failed to resume TikTok DM session");
      if (!oauth.loadTokens(id)) reportStatus(id, "logged_out", {}, logger);
    }
  }
}

app.listen(config.port, () => {
  logger.info(
    { port: config.port, backendUrl: config.backendUrl, redirectUri: config.redirectUri, oauthConfigured: !!config.clientKey },
    "tiktok-connector listening",
  );
  resumeAll();
});
