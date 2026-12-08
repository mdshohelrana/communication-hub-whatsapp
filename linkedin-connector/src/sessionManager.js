"use strict";

const fs = require("fs");
const path = require("path");

const config = require("./config");
const {
  reportStatus,
  forwardMessage,
  forwardNotification,
  forwardPost,
  forwardPostComment,
  forwardPostReaction,
  forwardRepost,
  forwardFollowedItems,
  forwardGroupPosts,
} = require("./backend");
const { Identity } = require("./identity");
const { Scheduler } = require("./scheduler");
const { parseJar } = require("./cookies");
const { resolveProxy } = require("./proxy");
const { LoginAttempt, clearBrowserState } = require("./login");
const savedCredentials = require("./credentials");
const { VoyagerClient, normalizeMemberUrn } = require("./voyager");
const { RealtimeStream } = require("./realtime");
const outreach = require("./outreach");

/**
 * Owns every LinkedIn session, one per accountId. Mirrors the WhatsApp
 * connector's SessionManager. Receive path = conversation poller (reliable) +
 * optional realtime stream (low latency, best effort).
 */
class SessionManager {
  constructor(logger) {
    this.logger = logger;
    /** @type {Map<string, Session>} */
    this.sessions = new Map();
    /** accountId -> LoginAttempt paused on a checkpoint. */
    this.pendingLogins = new Map();
    /** accountIds currently inside start() — guards against overlapping /connect
     * calls for the same account racing (e.g. a double-click while Chromium is
     * still launching), which would close a still-navigating browser mid-flight. */
    this._connecting = new Set();
    /** Ring buffer of recent activity, for GET /debug/events. */
    this.debug = [];
  }

  _debug(entry) {
    this.debug.unshift({ at: new Date().toISOString(), ...entry });
    if (this.debug.length > 50) this.debug.pop();
  }

  snapshot(accountId) {
    const s = this.sessions.get(accountId);
    const pending = this.pendingLogins.get(accountId);
    if (pending) {
      return {
        status: "waiting_for_credentials",
        qr: null,
        externalAccountId: null,
        checkpoint: true,
        checkpointType: pending.checkpointType ?? "otp",
      };
    }
    if (!s) {
      // A persisted-but-not-loaded session still counts as "known".
      return fs.existsSync(cookieFile(accountId))
        ? { status: "disconnected", qr: null, externalAccountId: null }
        : { status: "waiting_for_credentials", qr: null, externalAccountId: null };
    }
    return {
      status: s.status,
      qr: null,
      externalAccountId: s.memberUrn ?? null,
      scheduler: s.sched.snapshot(),
    };
  }

  /**
   * Connect. Credential shapes accepted:
   *   { li_at, jsessionid, ... }              cookie fields
   *   { cookieHeader } | { cookies:[...] }    full jar (preferred)
   *   { username, password }                 browser-assisted login (Playwright)
   *   {} / undefined                         resume from disk
   * plus { proxyUrl?, userAgent?, acceptLang?, timezone?, country? }.
   */
  async start(accountId, credentials = {}) {
    if (this._connecting.has(accountId)) {
      throw conflict("a connect attempt is already in progress for this account — wait for it to finish");
    }
    this._connecting.add(accountId);
    try {
      return await this._start(accountId, credentials);
    } finally {
      this._connecting.delete(accountId);
    }
  }

  async _start(accountId, credentials = {}) {
    const log = this.logger.child({ accountId });

    let identity = Identity.load(accountId);
    let jar = null;

    const hasCookieInput =
      credentials.li_at || credentials.cookieHeader || credentials.cookie || Array.isArray(credentials.cookies);
    const hasPasswordInput = credentials.username && credentials.password;

    // Build / refresh the per-account identity (fingerprint + proxy).
    if (hasCookieInput || hasPasswordInput || !identity) {
      identity = new Identity(accountId, {
        proxyUrl: identity?.proxyUrl,
        userAgent: credentials.userAgent || identity?.userAgent,
        acceptLang: credentials.acceptLang || identity?.acceptLang,
        deviceId: identity?.deviceId,
        timezone: credentials.timezone || identity?.timezone,
      });
      let proxyUrl;
      try {
        proxyUrl = await resolveProxy(
          {
            accountId,
            suppliedProxyUrl: credentials.proxyUrl,
            storedProxyUrl: identity.proxyUrl,
            country: credentials.country,
          },
          log,
        );
      } catch (err) {
        if (!identity.proxyUrl && !hasCookieInput && !hasPasswordInput) {
          reportStatus(accountId, "waiting_for_credentials", {}, log);
          return this.snapshot(accountId);
        }
        throw err;
      }
      identity.setProxyUrl(proxyUrl);
      identity.save();
    }

    // ---- obtain a cookie jar ----
    if (hasPasswordInput) {
      jar = await this._attemptPasswordLogin(accountId, identity, credentials.username, credentials.password, log);
      if (!jar) return this.snapshot(accountId); // checkpoint or failed — already reported
    } else if (hasCookieInput) {
      jar = parseJar(credentials);
      writeJar(accountId, jar);
    } else {
      const stored = readJar(accountId);
      if (stored) {
        jar = parseJar({ cookies: mapToPairs(stored) });
      } else {
        // No cookie on disk (never logged in, or it was wiped after a real
        // session death — see _onError's challenge branch). If this account
        // logged in with a password before, retry with the saved credentials
        // instead of making the caller re-supply anything.
        const saved = savedCredentials.load(accountId);
        if (saved) {
          log.info("no cookie on disk — retrying login with saved credentials");
          jar = await this._attemptPasswordLogin(accountId, identity, saved.username, saved.password, log);
          if (!jar) return this.snapshot(accountId);
        }
      }
    }

    if (!jar || !identity) {
      reportStatus(accountId, "waiting_for_credentials", {}, log);
      return this.snapshot(accountId);
    }

    return this._bringUp(accountId, jar, identity, log);
  }

  /** Submit an emailed / SMS / authenticator code for a pending otp|2fa checkpoint. */
  async submitChallenge(accountId, code) {
    if (this._connecting.has(accountId)) {
      throw conflict("a connect attempt is already in progress for this account — wait for it to finish");
    }
    this._connecting.add(accountId);
    try {
      const attempt = this.pendingLogins.get(accountId);
      if (!attempt) throw conflict("no checkpoint pending for this account");
      if (attempt.checkpointType === "in_app") {
        throw conflict("this checkpoint is approved from your LinkedIn mobile app, not with a code");
      }
      if (attempt.checkpointType === "captcha") {
        throw conflict("CAPTCHA checkpoint — reconnect with a cookie instead");
      }
      const log = this.logger.child({ accountId });
      let out;
      try {
        out = await attempt.submitChallenge(String(code || "").trim());
      } catch (err) {
        this._cancelLogin(accountId); // don't leave a dead attempt (and its browser) stranded
        throw err;
      }
      return this._afterLoginStep(accountId, attempt, out, log);
    } finally {
      this._connecting.delete(accountId);
    }
  }

  /** Poll an "approve on your LinkedIn app" checkpoint until the user taps approve. */
  _startInAppPoll(accountId, log) {
    clearTimeout(this._inAppTimers?.get(accountId));
    this._inAppTimers ??= new Map();
    const started = Date.now();

    const tick = async () => {
      const attempt = this.pendingLogins.get(accountId);
      if (!attempt || attempt.checkpointType !== "in_app") return;
      if (Date.now() - started > 4 * 60 * 1000) {
        log.warn("in-app approval timed out");
        this._cancelLogin(accountId);
        reportStatus(accountId, "disconnected", {}, log);
        return;
      }
      try {
        const out = await attempt.poll();
        if (out.status === "connected") {
          await this._afterLoginStep(accountId, attempt, out, log);
          return;
        }
      } catch (err) {
        log.warn({ err: err.message }, "in-app poll error");
      }
      this._inAppTimers.set(accountId, setTimeout(tick, 4000));
    };
    this._inAppTimers.set(accountId, setTimeout(tick, 4000));
  }

  async _afterLoginStep(accountId, attempt, out, log) {
    if (out.status === "checkpoint") {
      if (out.checkpointType === "in_app") this._startInAppPoll(accountId, log);
      return this.snapshot(accountId);
    }
    // connected
    clearTimeout(this._inAppTimers?.get(accountId));
    const identity = attempt.identity;
    this.pendingLogins.delete(accountId);
    writeJar(accountId, out.jar);
    if (attempt.username && attempt.password) {
      try {
        savedCredentials.save(accountId, attempt.username, attempt.password);
      } catch (err) {
        log.warn({ err: err.message }, "could not save credentials for reuse");
      }
    }
    return this._bringUp(accountId, out.jar, identity, log);
  }

  _cancelLogin(accountId) {
    clearTimeout(this._inAppTimers?.get(accountId));
    this._inAppTimers?.delete(accountId);
    const a = this.pendingLogins.get(accountId);
    this.pendingLogins.delete(accountId);
    a?.close?.();
  }

  /**
   * Drive a password login to completion. Returns the cookie jar on success,
   * or `null` if it stopped on a checkpoint / failed — in both cases the
   * caller should just `return this.snapshot(accountId)`, status/checkpoint
   * have already been reported.
   */
  async _attemptPasswordLogin(accountId, identity, username, password, log) {
    this._cancelLogin(accountId);
    const attempt = new LoginAttempt(accountId, identity, log);
    this.pendingLogins.set(accountId, attempt);
    let out;
    try {
      out = await attempt.start(username, password);
    } catch (err) {
      this._cancelLogin(accountId); // don't leave a dead attempt in pendingLogins
      throw err;
    }
    if (out.status === "checkpoint") {
      this._debug({ accountId, checkpoint: out.checkpointType });
      if (out.checkpointType === "captcha") {
        // We don't solve CAPTCHAs — drop the attempt, tell the user to use a cookie.
        this._cancelLogin(accountId);
      } else if (out.checkpointType === "in_app") {
        this._startInAppPoll(accountId, log);
      }
      reportStatus(accountId, "waiting_for_credentials", {}, log);
      return null;
    }
    this.pendingLogins.delete(accountId);
    writeJar(accountId, out.jar);
    // Best-effort: saving is opt-in (needs CREDENTIALS_KEY) and must never
    // break a login that otherwise succeeded.
    try {
      savedCredentials.save(accountId, username, password);
    } catch (err) {
      log.warn({ err: err.message }, "could not save credentials for reuse");
    }
    return out.jar;
  }

  /** Validate the jar, wire the Voyager client, start receivers. */
  async _bringUp(accountId, jar, identity, log) {
    await this._teardown(accountId);

    const session = new Session(accountId, identity);
    session.jar = jar;
    session.voyager = new VoyagerClient(jar, identity, log, (fresh) => {
      // LinkedIn rotated a cookie mid-session — persist so a restart stays logged in.
      try {
        writeJar(accountId, jar.toJSON());
        this._debug({ accountId, cookieRefresh: Object.keys(fresh) });
      } catch {
        /* best effort */
      }
    });
    this.sessions.set(accountId, session);
    session.status = "connecting";

    try {
      const memberUrn = await session.voyager.me();
      session.memberUrn = memberUrn;
      session.status = "connected";
      log.info({ memberUrn, proxy: !!identity.proxyUrl }, "linkedin session connected");
      this._debug({ accountId, connected: true, memberUrn });
      reportStatus(accountId, "connected", { externalAccountId: memberUrn }, log);
    } catch (err) {
      return this._onError(accountId, err, log, { duringConnect: true });
    }

    this._startPoller(accountId);
    this._startFollowPoller(accountId);
    if (config.realtimeEnabled) this._startRealtime(accountId);
    return this.snapshot(accountId);
  }

  /** @param {{ dataBase64?: string, url?: string, mimeType?: string, fileName?: string, caption?: string }} [media] */
  async send(accountId, to, text, media) {
    const session = this._requireConnected(accountId);
    if (!to) throw badRequest("to is required");
    if (!text && !media) throw badRequest("text or media is required");

    const isThread = !to.startsWith("urn:") && !to.includes("@") && to.includes("-");

    // New 1:1 threads count as an "invite"-class action (stricter cap); replies
    // into an existing thread are "send".
    await session.sched.schedule(isThread ? "send" : "invite");

    let mediaUrns = [];
    if (media) {
      const buffer = await this._resolveMediaBuffer(media);
      const urn = await withErrorTag(
        () => session.voyager.uploadMedia(buffer, { mimeType: media.mimeType, fileName: media.fileName }),
        session,
      );
      mediaUrns = [urn];
    }
    const body = text || media?.caption || "";

    const result = isThread
      ? await withErrorTag(() => session.voyager.sendToThread(to, body, mediaUrns), session)
      : await withErrorTag(() => session.voyager.sendToMember(normalizeMemberUrn(to), body, mediaUrns), session);

    // Remember our own outbound event id so the poll/realtime echo dedupes.
    if (result.id) session.seen.add(result.id);
    this._debug({ accountId, sent: true, to, eventUrn: result.id ?? null, media: !!media });
    return result;
  }

  async _resolveMediaBuffer(media) {
    let buffer;
    if (media.dataBase64) {
      buffer = Buffer.from(media.dataBase64, "base64");
    } else if (media.url) {
      const res = await fetch(media.url);
      if (!res.ok) throw badRequest(`could not fetch media url (${res.status})`);
      buffer = Buffer.from(await res.arrayBuffer());
    } else {
      throw badRequest("media needs url or dataBase64");
    }
    if (buffer.length > config.maxMediaBytes) {
      const err = new Error(`media too large (${buffer.length} bytes)`);
      err.statusCode = 413;
      throw err;
    }
    return buffer;
  }

  /** React to a post. reactionType: LIKE | PRAISE | APPRECIATION | EMPATHY | INTEREST | ENTERTAINMENT */
  async react(accountId, postUrn, reactionType = "LIKE") {
    const session = this._requireConnected(accountId);
    if (!postUrn) throw badRequest("postUrn is required");
    await session.sched.schedule("react");
    return withErrorTag(() => session.voyager.reactToPost(postUrn, reactionType), session);
  }

  async unreact(accountId, postUrn) {
    const session = this._requireConnected(accountId);
    if (!postUrn) throw badRequest("postUrn is required");
    await session.sched.schedule("react");
    return withErrorTag(() => session.voyager.removeReaction(postUrn), session);
  }

  async comment(accountId, postUrn, text) {
    const session = this._requireConnected(accountId);
    if (!postUrn) throw badRequest("postUrn is required");
    if (!text) throw badRequest("text is required");
    await session.sched.schedule("comment");
    return withErrorTag(() => session.voyager.commentOnPost(postUrn, text), session);
  }

  // ---- Outreach: profile lookup, connection requests, InMail / Open Profile ----

  /** recipient (urn | ACoAA id | profile URL | vanity) -> fsd_profile urn; a vanity costs one read. */
  async _resolveProfileUrn(session, recipient) {
    const r = outreach.parseRecipient(recipient);
    if (!r) throw badRequest("recipient is required");
    if (r.urn) return r.urn;
    const profile = await this._fetchProfile(session, r.publicId);
    if (!profile?.profileUrn) throw notFound(`no LinkedIn profile for '${r.publicId}'`);
    return profile.profileUrn;
  }

  async _fetchProfile(session, publicIdOrUrn) {
    await session.sched.schedule("read", { outbound: false });
    return outreach.extractProfile(await withErrorTag(() => session.voyager.getProfile(publicIdOrUrn), session));
  }

  /** Name, headline, 1st-degree or not, Premium, Open Profile (null = unknown). */
  async getProfile(accountId, recipient) {
    const session = this._requireConnected(accountId);
    const r = outreach.parseRecipient(recipient);
    if (!r) throw badRequest("recipient is required");
    const profile = await this._fetchProfile(session, r.urn ?? r.publicId);
    if (!profile) throw notFound(`no LinkedIn profile for '${recipient}'`);
    return profile;
  }

  /** Connection request with an optional note. Counts against the "invite" cap. */
  async sendInvitation(accountId, recipient, note) {
    const session = this._requireConnected(accountId);
    if (note && note.length > outreach.NOTE_MAX) throw badRequest(`note is longer than ${outreach.NOTE_MAX} characters`);
    const urn = await this._resolveProfileUrn(session, recipient);
    await session.sched.schedule("invite");
    const res = await withErrorTag(() => session.voyager.sendInvitation(urn, note || null), session);
    const invitationUrn = outreach.findKey(res, (k, v) => k === "invitationUrn" && typeof v === "string") ?? null;
    this._debug({ accountId, invited: urn, withNote: !!note });
    return { profileUrn: urn, invitationUrn };
  }

  /** Pending requests sent to this account, each with its note and the sharedSecret needed to reply. */
  async getInvitations(accountId, opts) {
    const session = this._requireConnected(accountId);
    await session.sched.schedule("read", { outbound: false });
    return outreach.extractInvitations(
      await withErrorTag(() => session.voyager.getReceivedInvitations(opts), session),
    );
  }

  async replyInvitation(accountId, invitationId, sharedSecret, action) {
    const session = this._requireConnected(accountId);
    if (!invitationId || !sharedSecret) throw badRequest("invitationId and sharedSecret are required");
    if (action !== "accept" && action !== "ignore") throw badRequest("action must be accept or ignore");
    await session.sched.schedule("send");
    await withErrorTag(() => session.voyager.replyInvitation(invitationId, sharedSecret, action), session);
    return { invitationId, action };
  }

  /**
   * InMail with a subject. Same call for Open Profile members — LinkedIn makes
   * it free for them and spends a credit otherwise (fails without Premium).
   */
  async sendInMail(accountId, recipient, subject, text) {
    const session = this._requireConnected(accountId);
    if (!text) throw badRequest("text is required");
    const urn = await this._resolveProfileUrn(session, recipient);
    await session.sched.schedule("invite");
    const result = await withErrorTag(
      () => session.voyager.sendToMember(urn, text, [], { subject: subject || null, inmail: true }),
      session,
    );
    if (result.id) session.seen.add(result.id);
    this._debug({ accountId, inmail: urn, eventUrn: result.id ?? null });
    return { ...result, profileUrn: urn };
  }

  /** Whole pending list to the backend's /items (kind "invitation"): it stores new ones and fires invitation.received. */
  async _pollInvitationsOnce(accountId, log) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    await session.sched.schedule("read", { outbound: false });
    const list = outreach.extractInvitations(await session.voyager.getReceivedInvitations({ count: 50 }));
    await forwardFollowedItems(
      accountId, "invitation", null,
      list.map((i) => ({
        id: i.invitationId,
        title: i.from.name,
        url: i.from.publicId ? `https://www.linkedin.com/in/${i.from.publicId}/` : null,
        data: i,
      })),
      log,
    );
  }

  /** Fetch notifications straight through (not stored here — the poller forwards new ones). */
  async getNotifications(accountId, opts) {
    const session = this._requireConnected(accountId);
    await session.sched.schedule("read", { outbound: false });
    return withErrorTag(() => session.voyager.getNotifications(opts), session);
  }

  /**
   * Who reacted to a post (read-only, on demand). Verified live against a real
   * post's reactions popup: each reactor comes back only as a profile urn +
   * numeric reaction-type code, no display name — LinkedIn resolves names via
   * a separate call the real frontend makes that hasn't been captured yet, so
   * `reactionTypeCode` stays a raw number for now (0 seen for every entry in
   * the one page checked; not yet confirmed to vary/map to LIKE/PRAISE/etc).
   */
  async getReactions(accountId, postUrn, opts) {
    const session = this._requireConnected(accountId);
    if (!postUrn) throw badRequest("postUrn is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getReactions(postUrn, opts), session);
    return extractReactions(data);
  }

  /**
   * Who reposted a post, and when (best-effort — see voyager.getReposts).
   * Verified live against a real payload.
   */
  async getReposts(accountId, postUrn) {
    const session = this._requireConnected(accountId);
    if (!postUrn) throw badRequest("postUrn is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getReposts(postUrn), session);
    return extractReposts(data);
  }

  /**
   * Comments on a post — who wrote what, and when. socialDetailUrn comes from
   * that post's own `socialDetailUrn` field (from getFeed/getMyPosts/etc, not
   * the same as providerPostUrn). Verified live against a real payload.
   */
  async getComments(accountId, socialDetailUrn, opts) {
    const session = this._requireConnected(accountId);
    if (!socialDetailUrn) throw badRequest("socialDetailUrn is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getComments(socialDetailUrn, opts), session);
    return extractComments(data);
  }

  /**
   * The account's own home feed (read-only, on demand — not auto-polled).
   * Normalized here (not left as raw Voyager JSON) so all Voyager-shape
   * knowledge stays in this connector, same as messages/notifications.
   */
  async getFeed(accountId, opts) {
    const session = this._requireConnected(accountId);
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getFeed(opts), session);
    // ponytail: extractPosts is being rebuilt against a real payload — dump the
    // full raw response to disk (a ring-buffer snippet truncates too early to
    // see a whole Update object). Remove once extractPosts covers every field.
    _dumpDebugJson(accountId, "feed", data);
    return extractPosts(data);
  }

  /** The logged-in account's own posts — same as getProfilePosts, but without
   * needing the caller to know/paste their own profile urn first. */
  async getMyPosts(accountId, opts) {
    const session = this._requireConnected(accountId);
    if (!session.memberUrn) throw conflict("member profile urn not known yet");
    return this.getProfilePosts(accountId, session.memberUrn, opts);
  }

  /** A specific member's posts (read-only, on demand), same normalization as getFeed. */
  async getProfilePosts(accountId, profileUrn, opts) {
    const session = this._requireConnected(accountId);
    if (!profileUrn) throw badRequest("profileUrn is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getProfilePosts(profileUrn, opts), session);
    _dumpDebugJson(accountId, "profile-posts", data);
    return extractPosts(data);
  }

  /** One page (10) of the newsletters the account is subscribed to (read-only, on demand). */
  async getMyNewsletters(accountId, opts) {
    const session = this._requireConnected(accountId);
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getMyNewsletters(opts), session);
    return extractNewsletters(data);
  }

  /** A newsletter's metadata by its public slug (read-only, on demand). */
  async getNewsletter(accountId, slug) {
    const session = this._requireConnected(accountId);
    if (!slug) throw badRequest("slug is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getNewsletter(slug), session);
    return extractNewsletter(data);
  }

  /** A newsletter's issues, newest first (read-only, on demand). seriesUrn comes from getNewsletter(). */
  async getNewsletterIssues(accountId, seriesUrn, opts) {
    const session = this._requireConnected(accountId);
    if (!seriesUrn) throw badRequest("seriesUrn is required");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getNewsletterIssues(seriesUrn, opts), session);
    return extractNewsletterIssues(data);
  }

  /** Groups the account belongs to, one page + total (read-only, on demand). */
  async getMyGroups(accountId, opts) {
    const session = this._requireConnected(accountId);
    if (!session.memberUrn) throw conflict("member profile urn not known yet");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getMyGroups(session.memberUrn, opts), session);
    return extractGroups(data);
  }

  /** A group's details by numeric id (read-only, on demand). */
  async getGroup(accountId, groupId) {
    const session = this._requireConnected(accountId);
    if (!/^\d+$/.test(groupId ?? "")) throw badRequest("groupId must be numeric");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getGroup(groupId), session);
    return extractGroup(data);
  }

  /** A group's posts (read-only, on demand), same normalization as getFeed. */
  async getGroupPosts(accountId, groupId, opts) {
    const session = this._requireConnected(accountId);
    if (!/^\d+$/.test(groupId ?? "")) throw badRequest("groupId must be numeric");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getGroupPosts(groupId, opts), session);
    return extractGroupPosts(data);
  }

  /** The account's events — ids only; getEvent has the details (read-only, on demand). */
  async getMyEvents(accountId, opts) {
    const session = this._requireConnected(accountId);
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getMyEvents(opts), session);
    return extractEventIds(data);
  }

  /** An event's details by numeric id (read-only, on demand). */
  async getEvent(accountId, eventId) {
    const session = this._requireConnected(accountId);
    if (!/^\d+$/.test(eventId ?? "")) throw badRequest("eventId must be numeric");
    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getEvent(eventId), session);
    return extractEvent(data);
  }

  _requireConnected(accountId) {
    const session = this.sessions.get(accountId);
    if (!session || session.status !== "connected") throw conflict("account not connected");
    return session;
  }

  async logout(accountId) {
    const log = this.logger.child({ accountId });
    this._cancelLogin(accountId);
    await this._teardown(accountId);
    fs.rmSync(path.join(config.sessionsDir, accountId), { recursive: true, force: true });
    log.info("linkedin session logged out and wiped");
    reportStatus(accountId, "disconnected", {}, log);
  }

  // ---- receive: conversation poller ----

  _startPoller(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    const log = this.logger.child({ accountId });

    const tick = async () => {
      if (!this.sessions.has(accountId)) return;
      try {
        if (!session.sched.inCooldown) await this._pollOnce(accountId, log);
      } catch (err) {
        this._onError(accountId, err, log, {});
      } finally {
        if (this.sessions.has(accountId)) {
          const jitter = Math.floor(Math.random() * 20_000) - 10_000;
          session.pollTimer = setTimeout(tick, Math.max(30_000, config.pollIntervalMs + jitter));
        }
      }
    };
    session.pollTimer = setTimeout(tick, 2000);
  }

  async _pollOnce(accountId, log) {
    const session = this.sessions.get(accountId);
    if (!session) return;

    // The passive sync poll is not metered against the daily read cap (it would
    // exhaust it on its own) — only its own pace + the cooldown gate it.
    const convData = await session.voyager.listConversations({ limit: 20 });
    const convos = extractConversations(convData);

    for (const c of convos) {
      if (!c.threadId) continue;
      if (session.lastActivity.get(c.threadId) === c.lastActivityAt) continue;
      session.lastActivity.set(c.threadId, c.lastActivityAt);

      // Fetching a thread's events *is* metered — bounded by real message volume.
      try {
        await session.sched.schedule("read", { outbound: false });
      } catch {
        break; // daily read cap hit — pick the rest up next tick
      }
      const evData = await session.voyager.conversationEvents(c.threadId, { limit: 20 });
      const events = extractEvents(evData, c.threadId);
      for (const ev of events) this._forwardEvent(accountId, ev, log);
    }

    // Notifications (read-only) — isolated try/catch so this unverified
    // endpoint can never block the conversation poll above if it's wrong.
    try {
      await session.sched.schedule("read", { outbound: false });
      const notifData = await session.voyager.getNotifications({ count: 20 });
      for (const n of extractNotifications(notifData)) this._forwardNotification(accountId, n, log);
    } catch (err) {
      this._debug({ accountId, notificationsPollError: err.message });
    }

    // Incoming connection requests (+ notes) — slower cadence than messages,
    // isolated like notifications so an unverified endpoint can't block the rest.
    if (Date.now() - (session.invitesPolledAt ?? 0) >= config.invitePollIntervalMs) {
      session.invitesPolledAt = Date.now();
      try {
        await this._pollInvitationsOnce(accountId, log);
      } catch (err) {
        this._debug({ accountId, invitationsPollError: err.message });
      }
    }

    // New posts + new engagement on the account's own posts — isolated the
    // same way, and each per-post reactions/comments/reposts fetch is its own
    // try/catch too, so one bad post never blocks checking the rest.
    try {
      await this._pollPostsOnce(accountId, log);
    } catch (err) {
      this._debug({ accountId, postsPollError: err.message });
    }
  }

  /**
   * Detects new posts (own posts only — see LINKEDIN_PLAN.md) and new
   * engagement on already-seen posts. A post's reactionCount/commentCount/
   * repostCount from this same fetch is the trigger signal: only fetch the
   * actual reactor/commenter/reposter list when a count has gone up since
   * last tick, instead of re-fetching every list on every tick regardless —
   * the same restraint Unipile's own docs describe for LinkedIn polling.
   *
   * ponytail: this is a net-count heuristic, not a true diff — if a reaction
   * is added and a different one removed in the same polling window, the
   * count can look unchanged (or even lower) and the new reactor is missed.
   * Accepted trade-off: catching it would mean diffing the full list every
   * tick, exactly the request volume this optimization exists to avoid.
   */
  async _pollPostsOnce(accountId, log) {
    const session = this.sessions.get(accountId);
    if (!session || !session.memberUrn) return;

    await session.sched.schedule("read", { outbound: false });
    const data = await withErrorTag(() => session.voyager.getProfilePosts(session.memberUrn, { count: 10 }), session);
    const posts = extractPosts(data);
    this._debug({ accountId, postsPolled: posts.length });

    for (const post of posts) {
      const postKey = `post:${post.providerPostUrn}`;
      const isNewPost = !session.seen.has(postKey);
      if (isNewPost) {
        session.seen.add(postKey);
        if (session.seen.size > 2000) session.seen.delete(session.seen.values().next().value);
        this._debug({ accountId, forwardedNewPost: post.providerPostUrn });
        forwardPost(accountId, post, log);
      }

      const prev = session.postEngagementCounts.get(post.providerPostUrn) ?? {};
      session.postEngagementCounts.set(post.providerPostUrn, {
        reactionCount: post.reactionCount,
        commentCount: post.commentCount,
        repostCount: post.repostCount,
      });

      // A post we just discovered this tick has no "previous count" to diff
      // against — skip the who-engaged fetches for it until the next tick.
      if (isNewPost) continue;

      if (post.shareUrn && (post.reactionCount ?? 0) > (prev.reactionCount ?? 0)) {
        try {
          await session.sched.schedule("read", { outbound: false });
          const rData = await session.voyager.getReactions(post.shareUrn, { count: 20 });
          for (const r of extractReactions(rData)) {
            const key = `reaction:${post.providerPostUrn}:${r.profileUrn}`;
            if (session.seen.has(key)) continue;
            session.seen.add(key);
            this._debug({ accountId, forwardedNewReaction: r.profileUrn, postUrn: post.providerPostUrn });
            forwardPostReaction(accountId, post.providerPostUrn, r, log);
          }
        } catch (err) {
          this._debug({ accountId, postReactionsPollError: err.message, postUrn: post.providerPostUrn });
        }
      }

      if (post.socialDetailUrn && (post.commentCount ?? 0) > (prev.commentCount ?? 0)) {
        try {
          await session.sched.schedule("read", { outbound: false });
          const cData = await session.voyager.getComments(post.socialDetailUrn, { count: 20 });
          for (const c of extractComments(cData)) {
            const key = `comment:${c.commentUrn}`;
            if (session.seen.has(key)) continue;
            session.seen.add(key);
            this._debug({ accountId, forwardedNewComment: c.authorName, postUrn: post.providerPostUrn });
            forwardPostComment(accountId, post.providerPostUrn, c, log);
          }
        } catch (err) {
          this._debug({ accountId, postCommentsPollError: err.message, postUrn: post.providerPostUrn });
        }
      }

      if (post.shareUrn && (post.repostCount ?? 0) > (prev.repostCount ?? 0)) {
        try {
          await session.sched.schedule("read", { outbound: false });
          const rpData = await session.voyager.getReposts(post.shareUrn);
          for (const rp of extractReposts(rpData)) {
            const key = `repost:${post.providerPostUrn}:${rp.reposterUrn}`;
            if (session.seen.has(key)) continue;
            session.seen.add(key);
            this._debug({ accountId, forwardedNewRepost: rp.reposterName, postUrn: post.providerPostUrn });
            forwardRepost(accountId, post.providerPostUrn, rp, log);
          }
        } catch (err) {
          this._debug({ accountId, repostsPollError: err.message, postUrn: post.providerPostUrn });
        }
      }
    }
  }

  // ---- newsletters / groups / events poller ----

  _startFollowPoller(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    const log = this.logger.child({ accountId });

    const tick = async () => {
      if (!this.sessions.has(accountId)) return;
      try {
        if (!session.sched.inCooldown) await this._pollFollowsOnce(accountId, log);
      } catch (err) {
        this._debug({ accountId, followPollError: err.message });
      } finally {
        if (this.sessions.has(accountId)) {
          const jitter = Math.floor(Math.random() * 0.1 * config.followPollIntervalMs);
          session.followTimer = setTimeout(tick, config.followPollIntervalMs + jitter);
        }
      }
    };
    // Well after connect, so it never competes with the conversation poll's first ticks.
    session.followTimer = setTimeout(tick, 5 * 60_000);
  }

  /**
   * Sends the account's newsletters, groups and events, plus a few
   * newsletters' latest issues and groups' latest posts, to the backend as
   * whole lists. The backend stores what's new and fires the webhooks —
   * dedupe and "is this the first poll" both live there, in the database, so
   * they survive restarts.
   *
   * ponytail: round-robin, FOLLOW_POLL_PER_TICK newsletters + groups per tick,
   * so with 28 newsletters at 3/tick every 2h a new issue can take ~19h to be
   * noticed. The daily read cap is the ceiling; raise PER_TICK or shorten the
   * interval if the account's cap allows.
   */
  async _pollFollowsOnce(accountId, log) {
    const session = this.sessions.get(accountId);
    if (!session || !session.memberUrn) return;
    const read = () => session.sched.schedule("read", { outbound: false }); // throws at the daily cap → ends the tick
    const perTick = config.followPollPerTick;

    // Newsletter subscriptions — 10 per page, server-fixed; capped at 5 pages.
    const newsletters = [];
    for (let start = 0; start < 50; start += 10) {
      await read();
      const page = extractNewsletters(await session.voyager.getMyNewsletters({ start }));
      newsletters.push(...page);
      if (page.length < 10) break;
    }
    await forwardFollowedItems(
      accountId, "newsletter", null,
      newsletters.map((n) => ({ id: n.seriesUrn, title: n.slug, url: n.shareableLink, data: n })),
      log,
    );

    // Groups joined — capped at 5 pages.
    const groups = [];
    for (let start = 0; start < 50; start += 10) {
      await read();
      const page = extractGroups(await session.voyager.getMyGroups(session.memberUrn, { start, count: 10 }));
      groups.push(...page.groups);
      if (page.groups.length < 10 || groups.length >= (page.total ?? 0)) break;
    }
    await forwardFollowedItems(
      accountId, "group", null,
      groups.map((g) => ({ id: g.groupUrn, title: g.name, url: `https://www.linkedin.com/groups/${g.groupId}/`, data: g })),
      log,
    );

    // Events — the list only carries ids, so details are fetched once per id per
    // session (session.eventDetails), not on every tick.
    await read();
    const events = [];
    for (const { eventId, eventUrn } of extractEventIds(await session.voyager.getMyEvents({ count: 10 }))) {
      if (!session.eventDetails.has(eventUrn)) {
        await read();
        session.eventDetails.set(eventUrn, extractEvent(await session.voyager.getEvent(eventId)));
      }
      const ev = session.eventDetails.get(eventUrn);
      events.push({ id: eventUrn, title: ev?.name ?? null, url: `https://www.linkedin.com/events/${eventId}/`, data: ev });
    }
    await forwardFollowedItems(accountId, "event", null, events, log);

    // New issues, a few newsletters per tick.
    for (const n of _takeRoundRobin(newsletters, session.followCursor, "newsletters", perTick)) {
      await read();
      const issues = extractNewsletterIssues(await session.voyager.getNewsletterIssues(n.seriesUrn, { count: 3 }));
      await forwardFollowedItems(
        accountId, "newsletter_issue", n.seriesUrn,
        issues
          .filter((i) => i.articleUrn ?? i.providerPostUrn)
          .map((i) => ({ id: i.articleUrn ?? i.providerPostUrn, title: i.title, url: i.url, data: i })),
        log,
      );
    }

    // New posts, a few groups per tick — stored as regular posts tagged with their group.
    for (const g of _takeRoundRobin(groups, session.followCursor, "groups", perTick)) {
      await read();
      // 10, not fewer: the feed is relevance-sorted, so a small page can skip a new post.
      const posts = extractGroupPosts(await session.voyager.getGroupPosts(g.groupId, { count: 10 }));
      await forwardGroupPosts(accountId, g.groupUrn, posts, log);
    }
    this._debug({ accountId, followPolled: { newsletters: newsletters.length, groups: groups.length } });
  }

  _forwardNotification(accountId, n, log) {
    const session = this.sessions.get(accountId);
    if (!session || !n.providerNotificationId) return;
    if (session.seen.has(`notif:${n.providerNotificationId}`)) return;
    session.seen.add(`notif:${n.providerNotificationId}`);
    if (session.seen.size > 2000) session.seen.delete(session.seen.values().next().value);
    forwardNotification(accountId, n, log);
  }

  _forwardEvent(accountId, ev, log) {
    const session = this.sessions.get(accountId);
    if (!session || !ev.eventUrn) return;
    if (session.seen.has(ev.eventUrn)) return;
    session.seen.add(ev.eventUrn);
    if (session.seen.size > 2000) session.seen.delete(session.seen.values().next().value);

    const fromMe = !!session.memberUrn && ev.from === session.memberUrn;
    const raw = {
      threadId: ev.threadId,
      eventUrn: ev.eventUrn,
      from: ev.from ?? null,
      fromMe,
      subject: ev.subject ?? null,
      isInMail: !!ev.isInMail,
      body: { text: ev.text ?? "" },
      attachments: ev.attachments ?? [],
      createdAt: ev.createdAt ?? Date.now(),
    };
    // Log what was actually extracted, not just that *something* was sent —
    // this is what let us catch the threadId regex bug from the debug buffer
    // alone instead of needing another round of raw-payload capture.
    this._debug({
      accountId,
      forwarded: true,
      eventUrn: ev.eventUrn,
      threadId: ev.threadId,
      fromMe,
      textPreview: ev.text ? ev.text.slice(0, 60) : "(empty)",
      attachmentCount: ev.attachments?.length ?? 0,
    });
    forwardMessage(accountId, raw, log);
  }

  // ---- receive: realtime stream (best effort) ----

  _startRealtime(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    const log = this.logger.child({ accountId, comp: "realtime" });

    const stream = new RealtimeStream(session.voyager, log);
    session.realtime = stream;

    stream.on("event", (decorated) => {
      try {
        const ev = extractRealtimeEvent(decorated);
        if (!ev) {
          this._debug({ accountId, realtimeEventUnrecognized: true, raw: safeSnippet(decorated) });
          return;
        }
        if (!ev.text && !ev.attachments?.length) {
          // Would get dropped as content-less downstream — capture the raw
          // shape now instead of needing another live test message later.
          this._debug({ accountId, realtimeEventEmptyText: true, threadId: ev.threadId, raw: safeSnippet(decorated) });
        }
        this._forwardEvent(accountId, ev, log);
      } catch (err) {
        log.warn({ err: err.message }, "realtime event parse failed");
        this._debug({ accountId, realtimeParseError: err.message, raw: safeSnippet(decorated) });
      }
    });
    stream.on("challenge", (err) => this._onError(accountId, tag(err, "challenge"), log, {}));
    stream.on("error", (err) => {
      log.warn({ err: err.message }, "realtime stream error — falling back to poller, will retry");
      if (err.kind === "ratelimit") session.sched.cooldown();
      this._scheduleRealtimeReconnect(accountId);
    });

    stream.start().catch((err) => log.warn({ err: err.message }, "realtime start failed"));
  }

  _scheduleRealtimeReconnect(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    session.realtimeAttempts = (session.realtimeAttempts ?? 0) + 1;
    const delay = Math.min(
      config.reconnectBaseDelay * 2 ** (session.realtimeAttempts - 1),
      config.reconnectMaxDelay,
    );
    clearTimeout(session.realtimeTimer);
    session.realtimeTimer = setTimeout(() => {
      if (this.sessions.get(accountId)?.status === "connected") this._startRealtime(accountId);
    }, delay);
  }

  // ---- error handling (§6.4) ----

  _onError(accountId, err, log, { duringConnect }) {
    const session = this.sessions.get(accountId);
    const kind = err.kind || (err.statusCode === 429 ? "ratelimit" : "http");

    if (kind === "challenge" || kind === "forbidden") {
      log.warn({ err: err.message }, "linkedin challenge / session invalid — needs reauth");
      this._debug({ accountId, needsReauth: true, err: err.message });
      if (session) session.status = "logged_out";
      this._teardown(accountId);
      // Drop the (now invalid / server-cleared) cookie jar + browser state so the
      // next connect asks for fresh creds; keep identity.json + usage.json.
      try {
        fs.rmSync(cookieFile(accountId), { force: true });
      } catch {
        /* ignore */
      }
      clearBrowserState(accountId);
      reportStatus(accountId, "logged_out", {}, log);
      return { status: "logged_out", qr: null, externalAccountId: null };
    }

    if (kind === "ratelimit") {
      log.warn("linkedin rate limit — entering cooldown");
      this._debug({ accountId, rateLimited: true });
      session?.sched.cooldown();
      if (session && session.status !== "connected") session.status = "connected"; // stay, just throttled
      return this.snapshot(accountId);
    }

    log.error({ err: err.message }, "linkedin session error");
    this._debug({ accountId, error: err.message });
    if (duringConnect) {
      if (session) session.status = "disconnected";
      this._teardown(accountId);
      reportStatus(accountId, "disconnected", {}, log);
    }
    return this.snapshot(accountId);
  }

  async _teardown(accountId) {
    const session = this.sessions.get(accountId);
    if (!session) return;
    clearTimeout(session.pollTimer);
    clearTimeout(session.followTimer);
    clearTimeout(session.realtimeTimer);
    try {
      session.realtime?.stop();
    } catch {
      /* ignore */
    }
    await session.identity.close();
    this.sessions.delete(accountId);
  }
}

// ---- Session record ----

class Session {
  constructor(accountId, identity) {
    this.accountId = accountId;
    this.identity = identity;
    this.voyager = null;
    this.jar = null;
    this.sched = new Scheduler(accountId, identity.timezone);
    this.status = "connecting";
    this.memberUrn = null;
    this.seen = new Set();
    this.lastActivity = new Map(); // threadId -> lastActivityAt
    // postUrn -> { reactionCount, commentCount, repostCount } last seen — lets
    // the post-engagement poller skip fetching a post's reactions/comments/
    // reposts list on ticks where nothing has actually changed.
    this.postEngagementCounts = new Map();
    this.pollTimer = null;
    this.followTimer = null;
    // Round-robin position in the newsletter / group lists for the follow poller.
    this.followCursor = { newsletters: 0, groups: 0 };
    this.eventDetails = new Map(); // eventUrn -> extractEvent() result, so each event is fetched once
    this.realtime = null;
    this.realtimeTimer = null;
    this.realtimeAttempts = 0;
  }
}

// ---- cookie-jar persistence (full jar, not just li_at) ----

function cookieFile(accountId) {
  return path.join(config.sessionsDir, accountId, "cookie.json");
}
function readJar(accountId) {
  try {
    return JSON.parse(fs.readFileSync(cookieFile(accountId), "utf8"));
  } catch {
    return null;
  }
}
function writeJar(accountId, jarOrMap) {
  const map = typeof jarOrMap.toJSON === "function" ? jarOrMap.toJSON() : jarOrMap;
  const dir = path.join(config.sessionsDir, accountId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(cookieFile(accountId), JSON.stringify(map));
}
function mapToPairs(map) {
  return Object.entries(map).map(([name, value]) => ({ name, value }));
}

// ---- normalization helpers (defensive — Voyager shapes drift) ----

/**
 * Extract a `2-…==` thread id out of any LinkedIn URN that carries one as its
 * first tuple argument — confirmed against a real event:
 *   urn:li:fs_event:(2-NzEyZmNiZjAt...==,2-MTc4OTQ1MTU0MTU4...==)
 *                     ^^^^^^^^^^^^^^^^^^ this is the thread id, verbatim
 * (base64-decoding it yields the underlying conversation uuid). Older Voyager
 * shapes sometimes spell out the word "conversation" instead — kept as a
 * fallback, but the tuple-position match is the one real traffic actually hits.
 */
function threadIdFromUrn(urn) {
  if (!urn) return null;
  return (
    /urn:li:\w+_event:\(([0-9]-[A-Za-z0-9+/=]+==?)/.exec(urn)?.[1] ||
    /conversation:\(?.*?([0-9]-[A-Za-z0-9+/=]+==?)/.exec(urn)?.[1] ||
    null
  );
}

/** Pull a flat list of { threadId, lastActivityAt } from a conversations response. */
function extractConversations(data) {
  const out = [];
  const seen = new Set();
  const push = (threadId, lastActivityAt) => {
    if (!threadId || seen.has(threadId)) return;
    seen.add(threadId);
    out.push({ threadId, lastActivityAt: lastActivityAt ?? 0 });
  };

  const scan = (arr) => {
    for (const el of arr ?? []) {
      if (!el || typeof el !== "object") continue;
      const urn = el.entityUrn || el.dashEntityUrn || "";
      const idFromUrn = threadIdFromUrn(urn);
      const threadId =
        el.threadId ||
        idFromUrn ||
        (typeof el.conversationUrn === "string" ? el.conversationUrn.split(":").pop() : null);
      const last =
        el.lastActivityAt ||
        el.lastMessageAt ||
        el.events?.[0]?.createdAt ||
        el.conversation?.lastActivityAt;
      if (threadId) push(threadId, last);
    }
  };

  scan(data?.elements);
  scan(data?.data?.elements);
  scan(data?.included);
  return out;
}

/** Pull normalized events from a conversation-events response. */
function extractEvents(data, threadId) {
  const candidates = [
    ...(data?.elements ?? []),
    ...(data?.data?.elements ?? []),
    ...(data?.included ?? []),
  ];
  const out = [];
  for (const el of candidates) {
    const ev = shapeEvent(el, threadId);
    if (ev?.eventUrn && (ev.text || (ev.attachments && ev.attachments.length))) out.push(ev);
  }
  return out;
}

/**
 * Pull { providerNotificationId, type, text, actorName, actorUrn, occurredAt }
 * out of a notifications-feed response. UNVERIFIED shape — same defensive,
 * try-several-field-names style as extractEvents, since this endpoint hasn't
 * been checked against a live account yet (see voyager.js getNotifications).
 */
function extractNotifications(data) {
  const candidates = [...(data?.elements ?? []), ...(data?.data?.elements ?? []), ...(data?.included ?? [])];
  const out = [];
  for (const el of candidates) {
    if (!el || typeof el !== "object") continue;
    const id = el.entityUrn || el.dashEntityUrn || null;
    if (!id) continue;
    const headline = el.headline?.text || el.headline || null;
    out.push({
      providerNotificationId: id,
      type: el.notificationType || el.$type || null,
      text: typeof headline === "string" ? headline : null,
      actorName: el.actorName || null,
      actorUrn: el.actorUrn || null,
      occurredAt: el.publishedAt || el.createdAt || Date.now(),
    });
  }
  return out;
}

/**
 * Pull { providerPostUrn, authorName, authorUrn, text, url, publishedAt } out
 * of a feed/profile-updates response. UNVERIFIED shape, same caveat as
 * extractNotifications — fix against real traffic the same way messaging was.
 */
/**
 * Voyager Dash feed shape (confirmed against real payloads, sessions/<id>/debug-
 * feed-*.json): { data: { "*elements": [urn, ...] }, included: [entity, ...] }.
 * "*elements" is the ordered list of real post urns; the actual post content
 * lives in `included`, sideloaded alongside unrelated entities (media assets,
 * follow-state, social counts) that also happen to carry an entityUrn — the
 * old code took anything with an entityUrn from `included` indiscriminately,
 * which is why unrelated entities were showing up as "posts".
 */
/**
 * Comments on a post — verified against a real payload. Same URN-reference
 * pattern as posts/reactions: "*elements" is the ordered list of comment
 * urns, actual content sideloads into the top-level `included` array.
 */
/**
 * Who reposted a post — verified against a real payload. Same URN-reference
 * pattern as posts/comments. One real surprise: `actor` on these Update
 * entries is the ORIGINAL post's author (shown for content-attribution), not
 * the reposter — the actual reposter's name + profile urn live in `header`
 * ("<Name> reposted this"), the same header-attribution mechanism the plain
 * feed uses for "X likes this". No repost-specific timestamp exists anywhere
 * in this payload (actor.subDescription is the ORIGINAL post's age, not the
 * repost's — checked and deliberately not surfaced here to avoid being
 * misleading); "when" isn't answerable from this endpoint.
 */
function extractReposts(data) {
  const included = data?.included ?? [];
  const byUrn = new Map();
  for (const el of included) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }

  const topUrns = data?.data?.data?.feedDashReshareFeedByReshareFeed?.["*elements"] ?? [];
  const out = [];
  for (const urn of topUrns) {
    const u = byUrn.get(urn);
    if (!u || u.$type !== "com.linkedin.voyager.dash.feed.Update") continue;
    const header = u.header ?? {};
    out.push({
      reposterName: header.text?.text?.replace(/ reposted this$/, "") ?? null,
      reposterUrn: header.text?.attributesV2?.[0]?.detailData?.["*profileFullName"] ?? null,
      quoteText: u.commentary?.text?.text ?? null,
    });
  }
  return out;
}

function extractComments(data) {
  const included = data?.included ?? [];
  const byUrn = new Map();
  for (const el of included) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }

  const topUrns = data?.data?.data?.socialDashCommentsBySocialDetail?.["*elements"] ?? [];
  const out = [];
  for (const urn of topUrns) {
    const c = byUrn.get(urn);
    if (!c || c.$type !== "com.linkedin.voyager.dash.social.Comment") continue;
    const commenter = c.commenter ?? {};
    out.push({
      commentUrn: c.entityUrn,
      text: c.commentary?.text ?? null,
      authorName: commenter.title?.text ?? null,
      authorUrn: commenter.commenterProfileId
        ? `urn:li:fsd_profile:${commenter.commenterProfileId}`
        : commenter.urn ?? null,
      createdAt: c.createdAt ?? null,
    });
  }
  return out;
}

/** urn:li:fsd_reaction:(<reactorProfileUrn>,<postUrn>,<typeCode>) -> { profileUrn, reactionTypeCode }. */
const REACTION_URN_RE = /^urn:li:fsd_reaction:\((urn:li:fsd_profile:[^,]+),[^,]+,(\d+)\)$/;

// Only code 0 has ever been observed (every reactor sampled so far), inferred
// as LIKE because it's overwhelmingly the dominant type in every post's own
// reactionBreakdown — not confirmed against a reactor known to have used a
// different type. Every other code stays unmapped rather than guessed.
const REACTION_CODE_EMOJI = { 0: "👍" };

function _seriesToNewsletter(series, byUrn) {
  const subscribeAction = byUrn.get(series["*subscribeAction"]);
  return {
    seriesUrn: series.entityUrn,
    title: series.title ?? null,
    description: series.description ?? null,
    issueCount: series.issueCount ?? null,
    authorUrn: series.author?.["*profileUrn"] ?? series.author?.companyUrn ?? null,
    shareableLink: series.shareableLink ?? null,
    logo: _bestImageUrl(series.logo),
    subscribed: subscribeAction?.subscribed ?? null,
    subscriberCount: subscribeAction?.subscriberCount ?? null,
  };
}

/** A newsletter's own metadata + subscribe state. Verified live against a real payload. */
function extractNewsletter(data) {
  const included = data?.included ?? [];
  const series = included.find((x) => x?.$type === "com.linkedin.voyager.dash.publishing.ContentSeries");
  if (!series) return null;
  const byUrn = new Map();
  for (const el of included) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }
  return _seriesToNewsletter(series, byUrn);
}

// A newsletter link's slug ends in its series id (verified live:
// the-popcorn-report-7351057356291547136 ↔ urn:li:fsd_contentSeries:7351057356291547136).
// The digit floor skips display-truncated links the markup also carries.
const NEWSLETTER_LINK_RE = /linkedin\.com\/newsletters\/([^"\\/?\s]+-(\d{15,}))(?=[/"\\?])/g;

/**
 * Newsletters the account is subscribed to, out of the SDUI (RSC text)
 * payload voyager.getMyNewsletters returns. The payload is rendered UI, not
 * data, so only what the links carry is taken — slug + seriesUrn. Titles
 * etc. sit in markup that isn't worth scraping; getNewsletter(slug) has them.
 */
function extractNewsletters(text) {
  if (typeof text !== "string") return [];
  const out = new Map();
  for (const [, rawSlug, id] of text.matchAll(NEWSLETTER_LINK_RE)) {
    if (out.has(id)) continue;
    const slug = decodeURIComponent(rawSlug);
    out.set(id, {
      seriesUrn: `urn:li:fsd_contentSeries:${id}`,
      slug,
      shareableLink: `https://www.linkedin.com/newsletters/${rawSlug}`,
      subscribed: true,
    });
  }
  return [...out.values()];
}

/**
 * A newsletter's issues (first-party articles) — a different Update shape
 * than a regular feed post (no commentary/actor; title/author/link live
 * under content.articleComponent instead). Verified live against a real payload.
 */
function _extractOneIssue(update, byUrn) {
  const ac = update.content?.articleComponent;
  if (!ac) return null;
  const meta = update.metadata ?? {};
  const { reactionCount, commentCount, repostCount } = _reactionAndCommentCounts(update, byUrn);
  return {
    articleUrn: ac.articleUrn ?? meta.shareMediaUrn ?? null,
    providerPostUrn: meta.backendUrn ?? update.entityUrn ?? null,
    socialDetailUrn: update["*socialDetail"] ?? null,
    title: ac.title?.text ?? null,
    authorName: ac.subtitle?.text ?? null,
    url: ac.navigationContext?.actionTarget ?? null,
    image: _bestImageUrl(ac.largeImage) ?? _bestImageUrl(ac.smallImage) ?? null,
    reactionCount,
    commentCount,
    repostCount,
  };
}

function extractNewsletterIssues(data) {
  const included = data?.included ?? [];
  const byUrn = new Map();
  for (const el of included) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }

  const topUrns = data?.data?.data?.feedDashSeriesUpdatesByContentSeriesUrn?.["*elements"] ?? [];
  const out = [];
  for (const urn of topUrns) {
    const update = byUrn.get(urn);
    if (!update || update.$type !== "com.linkedin.voyager.dash.feed.Update") continue;
    const issue = _extractOneIssue(update, byUrn);
    if (issue) out.push(issue);
  }
  return out;
}

/** The next `n` items of `list` from cursor[key], wrapping around; advances the cursor. */
function _takeRoundRobin(list, cursor, key, n) {
  if (!list.length) return [];
  const start = cursor[key] % list.length;
  const out = [];
  for (let i = 0; i < Math.min(n, list.length); i++) out.push(list[(start + i) % list.length]);
  cursor[key] = (start + out.length) % list.length;
  return out;
}

function _byUrn(data) {
  const byUrn = new Map();
  for (const el of data?.included ?? []) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }
  return byUrn;
}

function _groupSummary(group, byUrn) {
  return {
    groupUrn: group.entityUrn,
    groupId: group.entityUrn?.split(":").pop() ?? null,
    name: group.name ?? null,
    memberCount: group.memberCount ?? null,
    publicVisibility: group.publicVisibility ?? null,
    logo: _vectorImageUrl((group.logoResolutionResult ?? group.logo)?.vectorImage),
    membershipStatus: byUrn.get(group["*viewerGroupMembership"])?.status ?? null,
  };
}

/** The account's groups + total, from voyagerGroupsDashGroups. Verified live against a real payload. */
function extractGroups(data) {
  const page = data?.data?.data?.groupsDashGroupsByMember;
  const byUrn = _byUrn(data);
  const groups = [];
  for (const urn of page?.["*elements"] ?? []) {
    const group = byUrn.get(urn);
    if (group?.$type === "com.linkedin.voyager.dash.groups.Group") groups.push(_groupSummary(group, byUrn));
  }
  return { total: page?.paging?.total ?? null, groups };
}

/** One group's details. REST (not GraphQL) response, so the group itself is `data`. Verified live. */
function extractGroup(data) {
  const group = data?.data;
  if (group?.$type !== "com.linkedin.voyager.dash.groups.Group") return null;
  return {
    ..._groupSummary(group, _byUrn(data)),
    description: group.description?.text ?? null,
    rules: group.rules ?? null,
    postApprovalEnabled: group.postApprovalEnabled ?? null,
    createdAt: group.createdAt ? new Date(group.createdAt).toISOString() : null,
  };
}

/**
 * A group's posts: the feed's Update shape inside a GraphQL envelope, so
 * extractPosts does the work. Group feeds also carry LinkedIn promotions
 * (urn:li:inAppPromotion:…, seen live) — dropped by keeping only posts whose
 * urn carries a real creation time.
 */
function extractGroupPosts(data) {
  const urns = data?.data?.data?.feedDashGroupsUpdatesByGroupsFeed?.["*elements"] ?? [];
  return extractPosts({ data: { "*elements": urns }, included: data?.included }).filter((p) =>
    _urnTimestamp(p.providerPostUrn),
  );
}

const EVENT_URN_RE = /urn:li:fsd_professionalEvent:(\d+)/g;

/**
 * Event ids out of the account's events search (voyager.getMyEvents).
 * ponytail: a non-empty result was never seen (captured on an account with no
 * events), so this scans the whole payload for event urns instead of trusting
 * a guessed field path; getEvent(id) supplies the details. Swap in a real
 * field walk once a non-empty payload is captured.
 */
function extractEventIds(data) {
  const ids = new Set();
  for (const [, id] of JSON.stringify(data ?? null).matchAll(EVENT_URN_RE)) ids.add(id);
  return [...ids].map((eventId) => ({ eventId, eventUrn: `urn:li:fsd_professionalEvent:${eventId}` }));
}

/** One event's details. Verified live against a real payload. */
function extractEvent(data) {
  const byUrn = _byUrn(data);
  const urn = data?.data?.data?.eventsDashProfessionalEventsByEventIdentifier?.["*elements"]?.[0];
  const ev = byUrn.get(urn);
  if (ev?.$type !== "com.linkedin.voyager.dash.events.ProfessionalEvent") return null;
  const eventId = ev.entityUrn.split(":").pop();
  return {
    eventUrn: ev.entityUrn,
    eventId,
    name: ev.name ?? null,
    description: ev.description?.text ?? null,
    startAt: ev.timeRange?.start ? new Date(ev.timeRange.start).toISOString() : null,
    endAt: ev.timeRange?.end ? new Date(ev.timeRange.end).toISOString() : null,
    timeZone: ev.timeZone ?? null,
    lifecycleState: ev.lifecycleState ?? null,
    cancelled: ev.cancelled ?? null,
    venue: ev.venueDetails ?? null,
    address: ev.address?.line1 ?? null,
    externalUrl: ev.externalUrl ?? null,
    url: `https://www.linkedin.com/events/${eventId}/`,
    image: _bestImageUrl(ev.backgroundImage),
    attendeeSummary: ev.socialProof?.text?.text ?? null,
    organizerCompanyUrn: ev.organizer?.["*organizingCompanyUrn"] ?? null,
    organizerProfileUrn: ev.organizer?.organizingProfileUrn ?? ev.organizer?.["*organizingProfileUrn"] ?? null,
    viewerStatus: byUrn.get(ev["*viewerStatus"])?.scheduledContentViewerStatus ?? null,
  };
}

function extractReactions(data) {
  // GraphQL envelope nests twice: { data: { data: { socialDashReactionsByReactionType: {...} } } }.
  const urns = data?.data?.data?.socialDashReactionsByReactionType?.["*elements"] ?? [];
  const out = [];
  for (const urn of urns) {
    const m = REACTION_URN_RE.exec(urn);
    if (!m) continue;
    const reactionTypeCode = Number(m[2]);
    out.push({ profileUrn: m[1], reactionTypeCode, reactionEmoji: REACTION_CODE_EMOJI[reactionTypeCode] ?? null });
  }
  return out;
}

function extractPosts(data) {
  const included = data?.included ?? [];
  const byUrn = new Map();
  for (const el of included) {
    if (el && typeof el === "object" && el.entityUrn) byUrn.set(el.entityUrn, el);
  }

  const topUrns = data?.data?.["*elements"] ?? data?.["*elements"] ?? [];
  const out = [];
  for (const urn of topUrns) {
    const update = byUrn.get(urn);
    if (!update || update.$type !== "com.linkedin.voyager.dash.feed.Update") continue;
    const post = _extractOneUpdate(update, byUrn);
    if (post) out.push(post);
  }
  return out;
}

/** Largest artifact for a VectorImage — LinkedIn stores several resolutions per image. */
function _bestImageUrl(imageViewModel) {
  // Post feed responses key the resolved union "detailDataUnion"; the
  // newsletter GraphQL responses key the same shape "detailData" instead.
  const detail = imageViewModel?.attributes?.[0];
  return _vectorImageUrl(detail?.detailDataUnion?.vectorImage ?? detail?.detailData?.vectorImage);
}

/** Largest artifact of a bare VectorImage (group logos come as { vectorImage } with no view-model wrapper). */
function _vectorImageUrl(vi) {
  if (!vi?.rootUrl || !vi.artifacts?.length) return null;
  const best = vi.artifacts.reduce((a, b) => ((b.width ?? 0) > (a?.width ?? 0) ? b : a), null);
  return best ? vi.rootUrl + best.fileIdentifyingUrlPathSegment : null;
}

function _extractImages(update) {
  const images = update.contentUnion?.imageComponent?.images ?? [];
  return images.map(_bestImageUrl).filter(Boolean);
}

/** A PDF/document attachment (verified against real payloads with documentComponent). */
function _extractDocument(update) {
  const doc = update.contentUnion?.documentComponent?.document;
  if (!doc) return null;
  return {
    title: doc.title ?? null,
    url: doc.transcribedDocumentUrl ?? null,
    pageCount: doc.totalPageCount ?? null,
  };
}

/**
 * ponytail: unverified — no video post has come through the feed yet to
 * confirm the exact component key/shape (only imageComponent/articleComponent
 * seen so far). Field name follows LinkedIn's documented Dash convention;
 * confirm/adjust against sessions/<id>/debug-feed-*.json once a video post
 * shows up (the dump in getFeed/getProfilePosts stays in place for this).
 */
function _extractVideos(update) {
  const vc = update.contentUnion?.linkedInVideoComponent;
  const streams = vc?.video?.videoPlayMetadata?.progressiveStreams ?? vc?.videoPlayMetadata?.progressiveStreams ?? [];
  const urls = [];
  for (const s of streams) {
    const url = s?.streamingLocations?.[0]?.url;
    if (url) urls.push(url);
  }
  return urls;
}

/** Reaction/comment counts live one hop away: Update -> SocialDetail -> SocialActivityCounts. */
// LinkedIn's six reaction types — confirmed real strings (they come straight off
// reactionTypeCounts), so this mapping is solid, unlike the numeric per-reactor code below.
const REACTION_EMOJI = {
  LIKE: "👍",
  PRAISE: "👏", // "Celebrate" in LinkedIn's UI
  EMPATHY: "❤️", // "Support"
  APPRECIATION: "😍", // "Love"
  INTEREST: "💡", // "Insightful"
  ENTERTAINMENT: "😂", // "Funny"
};

function _reactionAndCommentCounts(update, byUrn) {
  const socialDetail = byUrn.get(update["*socialDetail"]);
  const counts = byUrn.get(socialDetail?.["*totalSocialActivityCounts"]);
  if (!counts) {
    return { reactionCount: null, commentCount: null, repostCount: null, reactionBreakdown: null, reactionEmojis: null };
  }
  const reactionBreakdown = {};
  const reactionEmojis = {};
  for (const r of counts.reactionTypeCounts ?? []) {
    reactionBreakdown[r.reactionType] = r.count;
    reactionEmojis[REACTION_EMOJI[r.reactionType] ?? r.reactionType] = r.count;
  }
  const hasAny = Object.keys(reactionBreakdown).length > 0;
  return {
    reactionCount: counts.numLikes ?? null,
    commentCount: counts.numComments ?? null,
    // numShares == how many times this post has been reposted — the trigger
    // signal the post-engagement poller uses to decide whether it's worth
    // fetching the reposts list at all.
    repostCount: counts.numShares ?? null,
    reactionBreakdown: hasAny ? reactionBreakdown : null,
    reactionEmojis: hasAny ? reactionEmojis : null,
  };
}

/** Link/article shares — "Quote Text of Articles" is the headline text here. */
function _extractArticle(update) {
  const ac = update.contentUnion?.articleComponent;
  if (!ac) return null;
  return {
    title: ac.title?.text?.text ?? ac.navigationContext?.accessibilityText ?? null,
    url: ac.navigationContext?.actionTarget ?? null,
    image: _bestImageUrl(ac.largeImage) ?? _bestImageUrl(ac.smallImage) ?? null,
  };
}

function _extractOneUpdate(update, byUrn) {
  const meta = update.metadata ?? {};
  // Prefer the stable backend activity urn (also what react/comment expect as
  // threadUrn) over the tuple urn, which carries volatile pagination context.
  const providerPostUrn = meta.backendUrn || meta.shareUrn || update.entityUrn;
  if (!providerPostUrn) return null;

  const actor = update.actor ?? {};
  const authorName = actor.name?.text ?? null;
  const authorUrn = actor.name?.attributesV2?.[0]?.detailDataUnion?.profileFullName ?? actor.backendUrn ?? null;

  const text = update.commentary?.text?.text ?? null;
  const reshared = update.resharedUpdate ? _extractOneUpdate(update.resharedUpdate, byUrn) : null;
  const { reactionCount, commentCount, repostCount, reactionBreakdown, reactionEmojis } =
    _reactionAndCommentCounts(update, byUrn);

  return {
    providerPostUrn,
    // Needed to fetch this post's comments (getComments) — a different, more
    // compound urn than providerPostUrn, LinkedIn's own internal linking key.
    socialDetailUrn: update["*socialDetail"] ?? null,
    // Same value, pre-encoded — its own : ( ) , need percent-encoding to use as
    // a query param, so this is copy-paste-ready straight into the comments URL.
    socialDetailUrnEncoded: update["*socialDetail"] ? encodeURIComponent(update["*socialDetail"]) : null,
    // Needed for getReactions/getReposts — confirmed live that those need this
    // urn (ugcPost:/share:), NOT providerPostUrn (activity:): the same post
    // returned 0 reactions queried by its activity urn but the real list
    // queried by shareUrn. Comments is unaffected since socialDetailUrn above
    // already embeds this as its own first component.
    shareUrn: update.metadata?.shareUrn ?? null,
    authorName,
    authorUrn,
    text,
    url: update.socialContent?.shareUrl ?? null,
    publishedAt: _urnTimestamp(providerPostUrn) ?? Date.now(),
    images: _extractImages(update),
    videos: _extractVideos(update),
    reactionCount,
    commentCount,
    repostCount,
    reactionBreakdown,
    reactionEmojis,
    article: _extractArticle(update),
    document: _extractDocument(update),
    isRepost: !!reshared,
    // The resharer's own added commentary is the "quote" on top of the original post.
    quoteText: reshared ? text : null,
    repostedPost: reshared,
  };
}
/**
 * Creation time (ms) of a LinkedIn activity/ugcPost/share urn. The Update has
 * no timestamp field (only "3h •"-style text), but these ids carry their own:
 * the top bits are epoch ms (id >> 22). Checked live against those "2d •" /
 * "4d •" labels. Null for anything that doesn't decode to a sane date.
 */
function _urnTimestamp(urn) {
  const id = /:(\d{15,})\)?$/.exec(urn ?? "")?.[1];
  if (!id) return null;
  const ms = Number(BigInt(id) >> 22n);
  return ms > Date.UTC(2003, 0, 1) && ms < Date.now() + 86_400_000 ? ms : null;
}

function shapeEvent(el, threadId) {
  if (!el || typeof el !== "object") return null;
  const type = el.$type || "";
  const isEvent =
    /messaging\.(Event|MessagingMessage)/i.test(type) ||
    /\w+_event/.test(el.entityUrn || "") || // confirmed real shape: fs_event (was wrongly msg_event-only)
    !!el.eventContent;

  if (!isEvent) return null;

  const eventUrn = el.entityUrn || el.dashEntityUrn || null;
  const content =
    el.eventContent?.["com.linkedin.voyager.messaging.event.MessageEvent"] ||
    el.eventContent ||
    el;

  const text =
    content?.attributedBody?.text ??
    content?.body ??
    (typeof content?.subject === "string" ? content.subject : null) ??
    null;

  const from =
    el["*from"] ||
    el.from?.["com.linkedin.voyager.messaging.MessagingMember"]?.["*miniProfile"] ||
    el.from?.entityUrn ||
    (typeof el.from === "string" ? el.from : null);

  const attachments = [];
  for (const a of content?.attachments ?? []) {
    attachments.push({
      type: guessType(a?.mediaType || a?.contentType),
      url: a?.reference?.string || a?.reference || a?.url || null,
      mimeType: a?.mediaType || a?.contentType || null,
      fileName: a?.name || null,
      size: a?.byteSize || a?.size || null,
    });
  }
  for (const m of content?.customContent?.mediaAttachments ?? []) {
    attachments.push({ type: "image", url: m?.url || null, mimeType: null, fileName: null, size: null });
  }

  return {
    threadId: threadId || threadIdFromUrn(eventUrn) || null,
    eventUrn,
    from: from ? normalizeMemberUrn(from) : null,
    text,
    subject: typeof content?.subject === "string" ? content.subject : null,
    // Event subtype: MEMBER_TO_MEMBER | INMAIL | INMAIL_REPLY | SPONSORED_INMAIL | ...
    isInMail: /INMAIL/.test(el.subtype ?? content?.subtype ?? ""),
    attachments,
    createdAt: el.createdAt || content?.createdAt || Date.now(),
  };
}

function extractRealtimeEvent(decorated) {
  const payload = decorated?.payload || decorated;
  const evt =
    payload?.event ||
    payload?.["com.linkedin.voyager.messaging.event.MessageEvent"] ||
    payload;
  if (!evt) return null;
  return shapeEvent(evt, null);
}

function guessType(mime) {
  if (!mime) return "document";
  if (mime.startsWith("image/")) return "image";
  if (mime.startsWith("video/")) return "video";
  if (mime.startsWith("audio/")) return "audio";
  return "document";
}

// ---- small error helpers ----

/** Bounded JSON snippet of a raw payload for the debug buffer — never throws. */
function safeSnippet(obj, max = 800) {
  try {
    const s = JSON.stringify(obj);
    return s.length > max ? s.slice(0, max) + "…" : s;
  } catch {
    return "(unserializable)";
  }
}

/** Full raw payload to sessions/<id>/debug-<label>-<ts>.json — for diagnosing a
 * normalizer against a real response without a ring-buffer truncating it. */
function _dumpDebugJson(accountId, label, data) {
  try {
    const dir = path.join(config.sessionsDir, accountId);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `debug-${label}-${Date.now()}.json`);
    fs.writeFileSync(file, JSON.stringify(data, null, 2));
  } catch {
    /* best effort */
  }
}

function badRequest(msg) {
  const e = new Error(msg);
  e.statusCode = 400;
  return e;
}
function conflict(msg) {
  const e = new Error(msg);
  e.statusCode = 409;
  return e;
}
function notFound(msg) {
  const e = new Error(msg);
  e.statusCode = 404;
  return e;
}
function tag(err, kind) {
  err.kind = kind;
  return err;
}
async function withErrorTag(fn, session) {
  try {
    return await fn();
  } catch (err) {
    if (err.kind === "ratelimit") {
      err.statusCode = 429;
      session?.sched.cooldown();
    }
    if (err.kind === "challenge" || err.kind === "forbidden") err.statusCode = 401;
    throw err;
  }
}

module.exports = {
  SessionManager,
  threadIdFromUrn,
  shapeEvent,
  extractNotifications,
  extractPosts,
  extractReactions,
  extractComments,
  extractReposts,
  extractNewsletter,
  extractNewsletterIssues,
  extractNewsletters,
  extractGroups,
  extractGroup,
  extractGroupPosts,
  extractEventIds,
  extractEvent,
  _takeRoundRobin,
  _urnTimestamp,
};
