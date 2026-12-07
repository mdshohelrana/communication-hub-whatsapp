"use strict";

const fs = require("fs");
const path = require("path");
const express = require("express");
const pino = require("pino");

const config = require("./config");
const { SessionManager } = require("./sessionManager");

const logger = pino({
  level: process.env.LOG_LEVEL ?? "info",
  transport: process.env.NODE_ENV === "production" ? undefined : { target: "pino-pretty" },
});

const app = express();
app.use(express.json({ limit: "2mb" }));

const sessions = new SessionManager(logger);

// ---- Shared-secret gate for everything the .NET backend calls ----
app.use((req, res, next) => {
  if (req.path === "/health") return next();
  if (req.get("X-Connector-Secret") !== config.connectorSecret) {
    return res.status(401).json({ error: "bad connector secret" });
  }
  next();
});

app.get("/health", (_req, res) => res.json({ status: "ok", sessions: sessions.sessions.size }));

// Debug: recent activity per account.
app.get("/debug/events", (_req, res) => res.json(sessions.debug));

// TEMP: probing the comments endpoint shape against real data before wiring
// it into a real /accounts/:id/posts/:postUrn/comments route. Remove once verified.
app.get("/debug/probe", async (req, res, next) => {
  try {
    const session = sessions.sessions.get(req.query.accountId);
    if (!session) return res.status(409).json({ error: "account not connected" });
    const data = await session.voyager._get(req.query.path);
    res.json(data);
  } catch (err) {
    res.status(500).json({ error: err.message });
  }
});

// List login-failure screenshots saved for an account (login.js debug-*.png).
app.get("/accounts/:id/debug/screenshots", (req, res) => {
  const dir = path.join(config.sessionsDir, req.params.id);
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("debug-") && f.endsWith(".png"))
      .sort()
      .reverse();
    res.json(files);
  } catch {
    res.json([]);
  }
});

// Fetch the most recent (or a named) login-failure screenshot as a PNG.
app.get("/accounts/:id/debug/screenshot", (req, res) => {
  const dir = path.join(config.sessionsDir, req.params.id);
  try {
    const files = fs
      .readdirSync(dir)
      .filter((f) => f.startsWith("debug-") && f.endsWith(".png"))
      .sort();
    const file = req.query.file && files.includes(req.query.file) ? req.query.file : files.at(-1);
    if (!file) return res.status(404).json({ error: "no debug screenshot saved for this account yet" });
    res.type("png").send(fs.readFileSync(path.join(dir, file)));
  } catch {
    res.status(404).json({ error: "no debug screenshot saved for this account yet" });
  }
});

// Debug: per-account session state.
app.get("/sessions", (_req, res) => {
  const out = {};
  for (const [id, s] of sessions.sessions) {
    out[id] = {
      status: s.status,
      memberUrn: s.memberUrn ?? null,
      proxied: !!s.identity.proxyUrl,
      scheduler: s.sched.snapshot(),
      threads: s.lastActivity.size,
      realtime: !!s.realtime,
    };
  }
  for (const [id, a] of sessions.pendingLogins) {
    out[id] = { status: "waiting_for_credentials", checkpoint: true, checkpointType: a.checkpointType ?? "otp" };
  }
  res.json(out);
});

// Begin (or resume) a session. Body (all optional except a cookie/login on first connect):
//   { li_at, jsessionid } | { cookieHeader } | { cookies:[...] } | { username, password }
//   plus { proxyUrl?, userAgent?, acceptLang?, timezone?, country? }
app.post("/accounts/:id/connect", async (req, res, next) => {
  try {
    const snap = await sessions.start(req.params.id, req.body ?? {});
    res.json(snap);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Submit an emailed / SMS / authenticator code for a pending login checkpoint.
app.post("/accounts/:id/challenge", async (req, res, next) => {
  try {
    const { code } = req.body ?? {};
    if (!code) return res.status(400).json({ error: "code is required" });
    const snap = await sessions.submitChallenge(req.params.id, code);
    res.json(snap);
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Poll status (kept named /qr for parity with the WhatsApp connector; qr is always null).
app.get("/accounts/:id/qr", (req, res) => {
  res.json(sessions.snapshot(req.params.id));
});

// Send a text message: { to, text }  (to = threadId "2-..==" or member URN / id).
// { to, text? } or { to, media: { dataBase64|url, mimeType?, fileName?, caption? } }
app.post("/accounts/:id/send", async (req, res, next) => {
  try {
    const { to, text, media } = req.body ?? {};
    const result = await sessions.send(req.params.id, to, text, media);
    res.json({ status: "sent", ...result });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// React to a post: { postUrn, reactionType? } (default LIKE). DELETE removes it.
app.post("/accounts/:id/react", async (req, res, next) => {
  try {
    const { postUrn, reactionType } = req.body ?? {};
    res.json({ status: "sent", ...(await sessions.react(req.params.id, postUrn, reactionType)) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});
app.delete("/accounts/:id/react", async (req, res, next) => {
  try {
    const { postUrn } = req.body ?? {};
    res.json({ status: "removed", ...(await sessions.unreact(req.params.id, postUrn)) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Comment on a post: { postUrn, text }.
app.post("/accounts/:id/comment", async (req, res, next) => {
  try {
    const { postUrn, text } = req.body ?? {};
    res.json({ status: "sent", ...(await sessions.comment(req.params.id, postUrn, text)) });
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// ---- Outreach ----
// `recipient` everywhere = fsd_profile urn | ACoAA id | profile URL | public id (vanity).
const route = (fn) => async (req, res, next) => {
  try {
    res.json(await fn(req));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
};

app.get("/accounts/:id/profiles/:recipient", route((req) =>
  sessions.getProfile(req.params.id, req.params.recipient)));

// Connection request: { recipient, note? } (note ≤ 300 chars).
app.post("/accounts/:id/invitations", route(async (req) => ({
  status: "sent",
  ...(await sessions.sendInvitation(req.params.id, req.body?.recipient, req.body?.note)),
})));

// Pending requests received, with notes + the sharedSecret needed to reply.
app.get("/accounts/:id/invitations", route((req) =>
  sessions.getInvitations(req.params.id, { count: Number(req.query.count) || 20, start: Number(req.query.start) || 0 })));

// Accept / ignore: { sharedSecret }.
app.post("/accounts/:id/invitations/:invitationId/:action(accept|ignore)", route((req) =>
  sessions.replyInvitation(req.params.id, req.params.invitationId, req.body?.sharedSecret, req.params.action)));

// InMail / Open Profile message: { recipient, subject?, text }.
app.post("/accounts/:id/inmail", route(async (req) => ({
  status: "sent",
  ...(await sessions.sendInMail(req.params.id, req.body?.recipient, req.body?.subject, req.body?.text)),
})));

// Fetch notifications directly (read-only; the poller also forwards new ones automatically).
app.get("/accounts/:id/notifications", async (req, res, next) => {
  try {
    res.json(await sessions.getNotifications(req.params.id, { count: Number(req.query.count) || 20 }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// The account's own home feed (read-only, on demand).
app.get("/accounts/:id/feed", async (req, res, next) => {
  try {
    res.json(await sessions.getFeed(req.params.id, { count: Number(req.query.count) || 20 }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Comments on a post (read-only, on demand). socialDetailUrn (from a post's own
// `socialDetailUrn` field, not providerPostUrn) is a query param since it's a
// compound urn, not a clean single path segment.
app.get("/accounts/:id/comments", async (req, res, next) => {
  try {
    res.json(
      await sessions.getComments(req.params.id, req.query.socialDetailUrn, {
        count: Number(req.query.count) || 10,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Who reposted a post (read-only, on demand — no "when", see extractReposts).
// :postUrn is URL-encoded by the caller.
app.get("/accounts/:id/posts/:postUrn/reposts", async (req, res, next) => {
  try {
    res.json(await sessions.getReposts(req.params.id, req.params.postUrn));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Who reacted to a post (read-only, on demand). :postUrn is URL-encoded by the caller.
app.get("/accounts/:id/posts/:postUrn/reactions", async (req, res, next) => {
  try {
    res.json(
      await sessions.getReactions(req.params.id, req.params.postUrn, {
        count: Number(req.query.count) || 20,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// The logged-in account's own posts (read-only, on demand) — no profileUrn needed.
app.get("/accounts/:id/posts", async (req, res, next) => {
  try {
    res.json(await sessions.getMyPosts(req.params.id, { count: Number(req.query.count) || 20 }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A specific member's posts (read-only, on demand). :profileUrn is URL-encoded by the caller.
app.get("/accounts/:id/profiles/:profileUrn/posts", async (req, res, next) => {
  try {
    res.json(
      await sessions.getProfilePosts(req.params.id, req.params.profileUrn, { count: Number(req.query.count) || 20 }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Newsletters the account is subscribed to, 10 per page (LinkedIn's fixed page
// size) from ?start= (read-only, on demand). Only seriesUrn/slug/link — use
// /newsletters/:slug for the rest.
app.get("/accounts/:id/newsletters", async (req, res, next) => {
  try {
    res.json(await sessions.getMyNewsletters(req.params.id, { start: Number(req.query.start) || 0 }));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A newsletter's metadata by its public slug (read-only, on demand). :slug is
// the last path segment of linkedin.com/newsletters/<slug>, URL-encoded by the caller.
app.get("/accounts/:id/newsletters/:slug", async (req, res, next) => {
  try {
    res.json(await sessions.getNewsletter(req.params.id, req.params.slug));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A newsletter's issues, newest first (read-only, on demand). :seriesUrn comes
// from the seriesUrn field above and is URL-encoded by the caller.
app.get("/accounts/:id/newsletters/:seriesUrn/issues", async (req, res, next) => {
  try {
    res.json(
      await sessions.getNewsletterIssues(req.params.id, req.params.seriesUrn, {
        count: Number(req.query.count) || 6,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Groups the account belongs to: { total, groups } (read-only, on demand).
app.get("/accounts/:id/groups", async (req, res, next) => {
  try {
    res.json(
      await sessions.getMyGroups(req.params.id, {
        count: Number(req.query.count) || 10,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A group's details by numeric id — the number in linkedin.com/groups/<id>/.
app.get("/accounts/:id/groups/:groupId", async (req, res, next) => {
  try {
    res.json(await sessions.getGroup(req.params.id, req.params.groupId));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// A group's posts, same shape as /feed.
app.get("/accounts/:id/groups/:groupId/posts", async (req, res, next) => {
  try {
    res.json(
      await sessions.getGroupPosts(req.params.id, req.params.groupId, {
        count: Number(req.query.count) || 10,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// The account's events (ids only — /events/:eventId has the details).
app.get("/accounts/:id/events", async (req, res, next) => {
  try {
    res.json(
      await sessions.getMyEvents(req.params.id, {
        count: Number(req.query.count) || 10,
        start: Number(req.query.start) || 0,
      }),
    );
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// An event's details by numeric id — the number in linkedin.com/events/<id>/.
app.get("/accounts/:id/events/:eventId", async (req, res, next) => {
  try {
    res.json(await sessions.getEvent(req.params.id, req.params.eventId));
  } catch (err) {
    if (err.statusCode) return res.status(err.statusCode).json({ error: err.message });
    next(err);
  }
});

// Force logout (wipes stored cookie + identity).
app.post("/accounts/:id/logout", async (req, res, next) => {
  try {
    await sessions.logout(req.params.id);
    res.json({ status: "logged_out" });
  } catch (err) {
    next(err);
  }
});

// eslint-disable-next-line no-unused-vars
app.use((err, _req, res, _next) => {
  logger.error({ err: err.message, stack: err.stack }, "request failed");
  res.status(500).json({ error: "internal error" });
});

app.listen(config.port, () => {
  logger.info(
    {
      port: config.port,
      backendUrl: config.backendUrl,
      sessionsDir: config.sessionsDir,
      proxyProvider: config.proxyProvider,
      realtime: config.realtimeEnabled,
      requireProxy: config.requireProxy,
      pollIntervalMs: config.pollIntervalMs,
      dailyCaps: config.dailyCaps,
      login: config.loginEnabled ? "enabled" : "disabled",
      secretSet: config.connectorSecret !== "dev-connector-secret" ? "custom" : "default",
    },
    "linkedin-connector listening",
  );
  reconnectAll();
});

// Resume every previously-connected account on boot — same idea as a browser
// not asking you to log into LinkedIn again because it kept the cookie. Each
// account already has everything sessions.start(id, {}) needs on disk (a
// cookie jar, or failing that saved encrypted credentials); this just avoids
// making a human click "Connect" after every connector restart.
async function reconnectAll() {
  let entries;
  try {
    entries = fs.readdirSync(config.sessionsDir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    const accountId = entry.name;
    const hasSession =
      fs.existsSync(path.join(config.sessionsDir, accountId, "cookie.json")) ||
      fs.existsSync(path.join(config.sessionsDir, accountId, "credentials.json"));
    if (!hasSession) continue;
    try {
      await sessions.start(accountId, {});
      logger.info({ accountId }, "resumed LinkedIn session on boot");
    } catch (err) {
      logger.warn({ accountId, err: err.message }, "failed to resume LinkedIn session on boot");
    }
  }
}
