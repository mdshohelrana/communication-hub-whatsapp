"use strict";

const { fetch } = require("undici");
const config = require("./config");
const { parseSetCookie } = require("./cookies");

/**
 * Thin client over LinkedIn's internal Voyager API. Unofficial — see
 * LINKEDIN_PLAN.md §2. All traffic goes through the account's identity
 * (proxy + fingerprint) and carries the full cookie jar.
 */
class VoyagerClient {
  /**
   * @param {import("./cookies").CookieJar} jar
   * @param {import("./identity").Identity} identity
   * @param {import("pino").Logger} logger
   * @param {(map: Record<string,string>) => void} [onCookieRefresh]  called when LinkedIn rotates a cookie
   */
  constructor(jar, identity, logger, onCookieRefresh) {
    this.jar = jar;
    this.identity = identity;
    this.logger = logger;
    this._onCookieRefresh = onCookieRefresh;
  }

  get jsessionid() {
    return this.jar.csrfToken;
  }

  get cookieHeader() {
    return this.jar.header();
  }

  headers(extra = {}) {
    return {
      ...this.identity.baseHeaders(),
      cookie: this.cookieHeader,
      "csrf-token": this.jar.csrfToken,
      accept: "application/vnd.linkedin.normalized+json+2.1",
      ...extra,
    };
  }

  /** Fold any Set-Cookie from a response back into the jar (keeps sessions alive longer). */
  _absorb(res) {
    const sc = typeof res.headers.getSetCookie === "function" ? res.headers.getSetCookie() : null;
    const raw = sc && sc.length ? sc : res.headers.get("set-cookie");
    if (!raw) return;
    const fresh = parseSetCookie(raw);
    if (Object.keys(fresh).length) {
      this.jar.merge(fresh);
      this._onCookieRefresh?.(fresh);
    }
  }

  async _get(pathOrUrl) {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${config.voyagerBase}${pathOrUrl}`;
    const res = await fetch(url, {
      method: "GET",
      headers: this.headers(),
      dispatcher: this.identity.dispatcher,
      redirect: "manual",
    });
    return this._handle(res, url);
  }

  async _post(pathOrUrl, body, extraHeaders = {}) {
    const url = pathOrUrl.startsWith("http") ? pathOrUrl : `${config.voyagerBase}${pathOrUrl}`;
    const res = await fetch(url, {
      method: "POST",
      headers: this.headers({ "content-type": "application/json; charset=UTF-8", ...extraHeaders }),
      dispatcher: this.identity.dispatcher,
      redirect: "manual",
      body: typeof body === "string" ? body : JSON.stringify(body),
    });
    return this._handle(res, url);
  }

  async _handle(res, url) {
    this._absorb(res);

    // A redirect to /checkpoint / /uas/login means the session is challenged or dead.
    const location = res.headers.get("location") || "";
    if ([301, 302, 303, 307, 308].includes(res.status) || /checkpoint|uas\/login/i.test(location)) {
      throw taggedError("challenge", `LinkedIn redirected to ${location || "(login/checkpoint)"}`);
    }
    if (res.status === 401 || res.status === 403) {
      const text = await res.text().catch(() => "");
      if (/CSRF|challenge|checkpoint/i.test(text) || res.status === 401) {
        throw taggedError("challenge", `Voyager ${res.status} on ${short(url)}`);
      }
      throw taggedError("forbidden", `Voyager ${res.status} on ${short(url)}`);
    }
    if (res.status === 429 || res.status === 999) {
      throw taggedError("ratelimit", `Voyager ${res.status} on ${short(url)}`);
    }
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw taggedError("http", `Voyager ${res.status} on ${short(url)}: ${text.slice(0, 200)}`);
    }
    const ct = res.headers.get("content-type") || "";
    return ct.includes("json") ? res.json() : res.text();
  }

  // ---- API surface ----

  /** Own member URN, e.g. "urn:li:fsd_profile:ACoAAB...". */
  async me() {
    const data = await this._get("/me");
    const mini = data?.included?.find((x) => x?.$type?.includes("MiniProfile")) ?? data;
    const urn =
      data?.data?.miniProfile ||
      data?.data?.["*miniProfile"] ||
      mini?.entityUrn ||
      mini?.objectUrn ||
      null;
    return normalizeMemberUrn(urn);
  }

  /**
   * Recent conversations (newest first). Plain paginated GET — no `q=` finder,
   * which needs a parameter (e.g. a syncToken) we don't have on a cold start
   * and which LinkedIn 500s on rather than 400s when it's missing.
   */
  async listConversations({ limit = 20 } = {}) {
    const data = await this._get(`/messaging/conversations?keyVersion=LEGACY_INBOX&count=${limit}`);
    return data;
  }

  /** Events (messages) in one conversation thread. */
  async conversationEvents(threadId, { limit = 20 } = {}) {
    return this._get(
      `/messaging/conversations/${encodeURIComponent(threadId)}/events?count=${limit}`,
    );
  }

  /**
   * Send a text (and optionally media) message into an existing thread.
   * @param {string} threadId  e.g. "2-abc=="
   * @param {string[]} mediaUrns  media URNs from uploadMedia(), if any
   */
  async sendToThread(threadId, text, mediaUrns = []) {
    const body = {
      eventCreate: {
        originToken: require("crypto").randomUUID(),
        value: {
          "com.linkedin.voyager.messaging.create.MessageCreate": {
            attachments: [],
            body: text,
            attributedBody: { text, attributes: [] },
            mediaAttachments: mediaUrns.map((urn) => ({ id: urn })),
          },
        },
      },
      dedupeByClientGeneratedToken: false,
    };
    const res = await this._post(
      `/messaging/conversations/${encodeURIComponent(threadId)}/events?action=create`,
      body,
    );
    const eventUrn =
      res?.data?.value?.eventUrn ||
      res?.value?.eventUrn ||
      res?.data?.eventUrn ||
      null;
    return { id: eventUrn, threadId };
  }

  /**
   * Start a new 1:1 conversation with a member and send the first message.
   * @param {string} memberUrn  "urn:li:fsd_profile:..." or bare id
   * @param {string[]} mediaUrns  media URNs from uploadMedia(), if any
   */
  async sendToMember(memberUrn, text, mediaUrns = [], { subject = null, inmail = false } = {}) {
    const urn = normalizeMemberUrn(memberUrn);
    const body = {
      keyVersion: "LEGACY_INBOX",
      conversationCreate: {
        eventCreate: {
          value: {
            "com.linkedin.voyager.messaging.create.MessageCreate": {
              attachments: [],
              body: text,
              attributedBody: { text, attributes: [] },
              mediaAttachments: mediaUrns.map((urn2) => ({ id: urn2 })),
              ...(subject ? { subject } : {}),
            },
          },
        },
        recipients: [urn],
        // INMAIL also covers Open Profile: LinkedIn makes it free when the
        // recipient has Open Profile on, otherwise it spends an InMail credit.
        // UNVERIFIED against a live capture — the MEMBER_TO_MEMBER path is.
        subtype: inmail ? "INMAIL" : "MEMBER_TO_MEMBER",
      },
    };
    const res = await this._post(`/messaging/conversations?action=create`, body);
    const threadId =
      res?.data?.value?.conversationUrn?.split(":").pop() ||
      res?.data?.conversationUrn?.split(":").pop() ||
      null;
    const eventUrn = res?.data?.value?.eventUrn || res?.data?.eventUrn || null;
    return { id: eventUrn, threadId };
  }

  /**
   * Upload a file for a message attachment (UNVERIFIED — LinkedIn's real
   * upload endpoint/fields need live confirmation, same as the other feed
   * endpoints). Two-step pattern: ask for an upload slot, PUT the bytes there.
   * @returns {Promise<string>} the media URN to pass into sendToThread/sendToMember
   */
  async uploadMedia(buffer, { mimeType = "application/octet-stream", fileName = "file" } = {}) {
    const meta = await this._post("/voyagerMediaUploadMetadata", {
      mediaUploadType: "MESSAGING_FILE_ATTACHMENT",
      filename: fileName,
      fileSize: buffer.length,
    });
    const uploadUrl = meta?.data?.value?.singleUploadUrl || meta?.data?.singleUploadUrl;
    const urn = meta?.data?.value?.urn || meta?.data?.urn;
    if (!uploadUrl || !urn) {
      throw taggedError("http", "voyagerMediaUploadMetadata didn't return an upload URL/urn");
    }

    const putRes = await fetch(uploadUrl, {
      method: "PUT",
      headers: { "content-type": mimeType },
      dispatcher: this.identity.dispatcher,
      body: buffer,
    });
    if (!putRes.ok) {
      throw taggedError("http", `media upload PUT failed: ${putRes.status}`);
    }
    return urn;
  }

  /**
   * A newsletter's metadata (title, description, logo, subscriber count,
   * whether the account is subscribed) by its public slug — the last path
   * segment of linkedin.com/newsletters/<slug>. Captured live from a real
   * browser request.
   */
  async getNewsletter(slug) {
    const variables = `(slug:${encodeURIComponent(slug)})`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerPublishingDashContentSeries.f1d00f2f3d646a8001bd4715357d56d5`,
    );
  }

  /**
   * A newsletter's issues (articles), newest first. Captured live from a real
   * browser request. @param {string} seriesUrn from getNewsletter()'s
   * `seriesUrn` field ("urn:li:fsd_contentSeries:...").
   */
  async getNewsletterIssues(seriesUrn, { count = 6, start = 0 } = {}) {
    const encodedUrn = seriesUrn.replace(/:/g, "%3A");
    const variables = `(count:${count},seriesUrn:${encodedUrn},start:${start})`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerFeedDashSeriesUpdates.3085a162bc96b21ac6368def5b8dc354`,
    );
  }

  /**
   * One page (10, server-fixed) of the newsletters the account is subscribed
   * to, starting at `start`. There is no Voyager call for this — LinkedIn's
   * "Newsletters" manager page (/mynetwork/network-manager/newsletters/) is
   * server-driven UI, and this is the SDUI pagination request that page's own
   * infinite scroll sends, verified live. Returns the raw RSC text payload;
   * see extractNewsletters.
   */
  async getMyNewsletters({ start = 0 } = {}) {
    const pagerId = "com.linkedin.sdui.pagers.mynetwork.subscribedNewsletters";
    const requestedArguments = {
      $type: "proto.sdui.actions.requests.RequestedArguments",
      requestedStateKeys: [],
      payload: { startIndex: start },
      requestMetadata: { $type: "proto.sdui.common.RequestMetadata" },
    };
    return this._post(`https://www.linkedin.com/flagship-web/rsc-action/actions/pagination?sduiid=${pagerId}`, {
      pagerId,
      clientArguments: {
        ...requestedArguments,
        states: [],
        screenId: "com.linkedin.sdui.flagshipnav.mynetwork.SubscribedNewslettersList",
        knownTemplateIds: [],
      },
      paginationRequest: {
        $type: "proto.sdui.actions.requests.PaginationRequest",
        pagerId,
        trigger: {
          $case: "itemDistanceTrigger",
          itemDistanceTrigger: { $type: "proto.sdui.actions.requests.ItemDistanceTrigger", preloadDistance: 3, preloadLength: 250 },
        },
        retryCount: 2,
        requestedArguments,
      },
    });
  }

  /**
   * Groups the account belongs to (member, manager or owner), with their
   * total in paging. Captured live from linkedin.com/groups/.
   * @param {string} profileUrn the account's own "urn:li:fsd_profile:..."
   */
  async getMyGroups(profileUrn, { count = 10, start = 0 } = {}) {
    const encodedUrn = normalizeMemberUrn(profileUrn).replace(/:/g, "%3A");
    const variables = `(start:${start},count:${count},membershipStatuses:List(MEMBER,MANAGER,OWNER),profileUrn:${encodedUrn})`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerGroupsDashGroups.7d3258ae42ab3a58a4233e2cbe4ad13e`,
    );
  }

  /** A group's details by numeric id. Captured live from a group page (linkedin.com/groups/<id>/). */
  async getGroup(groupId) {
    return this._get(
      `/voyagerGroupsDashGroups/urn%3Ali%3Afsd_group%3A${encodeURIComponent(groupId)}` +
        `?decorationId=com.linkedin.voyager.dash.deco.groups.GroupDetailPage-43&isGroupEntityPage=true`,
    );
  }

  /** A group's posts, same Update shape as the feed. Captured live from a group page. */
  async getGroupPosts(groupId, { count = 10, start = 0 } = {}) {
    const variables = `(start:${start},count:${count},groupId:${encodeURIComponent(groupId)})`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerFeedDashGroupsUpdates.42b722995f2477fa5a9e6797dbd28281`,
    );
  }

  /**
   * The account's events (the sidebar "Events" page, which is an events-only
   * search scoped to MYNETWORK_CURATION_HUB). The request is captured live,
   * but the account it was captured on had no events, so the result shape
   * wasn't seen — see extractEventIds.
   */
  async getMyEvents({ count = 10, start = 0 } = {}) {
    const variables =
      `(start:${start},count:${count},query:(queryParameters:List((key:resultType,value:List(EVENTS))),` +
      `flagshipSearchIntent:MYNETWORK_CURATION_HUB))`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerSearchDashClusters.e438ab99259203e9c1cd3f358e217282`,
    );
  }

  /** An event's details by numeric id (linkedin.com/events/<id>/). Captured live from an event page. */
  async getEvent(eventId) {
    const variables = `(eventIdentifier:${encodeURIComponent(eventId)},includeComments:false,includeCommentsFirstReply:false)`;
    return this._get(
      `/graphql?includeWebMetadata=true&variables=${variables}&queryId=voyagerEventsDashProfessionalEvents.210672c5faddd345ead9663d93cd2241`,
    );
  }

  async markRead(threadId) {
    return this._post(`/messaging/conversations/${encodeURIComponent(threadId)}?action=markAllAsRead`, {
      patch: { $set: { read: true } },
    });
  }

  // ---- Feed / social actions (UNVERIFIED — see LINKEDIN_PLAN.md pattern) ----
  // Reconstructed from LinkedIn's known Voyager "Dash" naming convention, same
  // as the messaging endpoints above were before real traffic corrected them.
  // Expect to fix these against a live account the same way /messaging/conversations
  // got fixed: capture the real request in DevTools, adjust the path/body here.

  /**
   * React to a post (or comment). reactionType one of:
   * LIKE | PRAISE | APPRECIATION | EMPATHY | INTEREST | ENTERTAINMENT
   */
  async reactToPost(postUrn, reactionType = "LIKE") {
    const res = await this._post(
      `/voyagerSocialDashReactions?threadUrn=${encodeURIComponent(postUrn)}&action=create`,
      { reactionType },
    );
    const id = res?.data?.value?.entityUrn || res?.data?.entityUrn || null;
    return { id, postUrn, reactionType };
  }

  /** Remove our own reaction from a post. */
  async removeReaction(postUrn) {
    await this._post(`/voyagerSocialDashReactions?threadUrn=${encodeURIComponent(postUrn)}&action=delete`, {});
    return { postUrn };
  }

  /** Comment on a post. */
  async commentOnPost(postUrn, text) {
    const res = await this._post(
      `/voyagerSocialDashComments?threadUrn=${encodeURIComponent(postUrn)}&action=create`,
      { commentary: { text } },
    );
    const id = res?.data?.value?.entityUrn || res?.data?.entityUrn || null;
    return { id, postUrn, text };
  }

  // ---- Outreach: profiles + connection invitations ----
  // Shapes follow the open-source linkedin-api client; UNVERIFIED against a live
  // capture here (the extractors in outreach.js accept both REST.li shapes).

  /** Profile by public identifier ("john-doe-123") or fsd_profile urn. */
  async getProfile(publicIdOrUrn) {
    if (publicIdOrUrn.startsWith("urn:")) {
      return this._get(`/identity/dash/profiles/${encodeURIComponent(normalizeMemberUrn(publicIdOrUrn))}`);
    }
    return this._get(`/identity/dash/profiles?q=memberIdentity&memberIdentity=${encodeURIComponent(publicIdOrUrn)}`);
  }

  /** Send a connection request, optionally with a note (≤300 chars; free accounts get fewer). */
  async sendInvitation(profileUrn, note) {
    return this._post(
      "/voyagerRelationshipsDashMemberRelationships?action=verifyQuotaAndCreateV2" +
        "&decorationId=com.linkedin.voyager.dash.deco.relationships.InvitationCreationResultWithInvitee-2",
      {
        invitee: { inviteeUnion: { memberProfile: normalizeMemberUrn(profileUrn) } },
        ...(note ? { customMessage: note } : {}),
      },
    );
  }

  /** Pending connection requests sent TO this account, with their notes. */
  async getReceivedInvitations({ count = 20, start = 0 } = {}) {
    return this._get(
      `/relationships/invitationViews?start=${start}&count=${count}&includeInsights=true&q=receivedInvitation`,
    );
  }

  /** action: "accept" | "ignore". sharedSecret comes from getReceivedInvitations. */
  async replyInvitation(invitationId, sharedSecret, action) {
    return this._post(`/relationships/invitations/${encodeURIComponent(invitationId)}?action=${action}`, {
      invitationId,
      invitationSharedSecret: sharedSecret,
      isGenericInvitation: false,
    });
  }

  /** Recent notifications for the logged-in member (read-only). */
  async getNotifications({ count = 20 } = {}) {
    return this._get(`/voyagerNotificationsDashNotificationCards?q=notificationCardsInFeed&count=${count}`);
  }

  /** The logged-in member's own home feed (read-only). */
  async getFeed({ count = 20 } = {}) {
    return this._get(`/voyagerFeedDashMainFeed?q=mainFeed&count=${count}`);
  }

  /** A specific member's posts (read-only). @param {string} profileUrn "urn:li:fsd_profile:..." or bare id */
  async getProfilePosts(profileUrn, { count = 20 } = {}) {
    const urn = normalizeMemberUrn(profileUrn);
    return this._get(
      `/voyagerFeedDashProfileUpdates?q=memberShareFeed&profileUrn=${encodeURIComponent(urn)}&count=${count}`,
    );
  }

  /**
   * Who reacted to a post, and with what reaction. LinkedIn moved this off the
   * classic REST.li finder shape onto its persisted-query GraphQL gateway —
   * captured live from a real browser session (DevTools Network tab), not
   * guessed. @param {string} threadUrn MUST be the post's `shareUrn` field
   * ("urn:li:ugcPost:..." or "urn:li:share:...") — confirmed live that the
   * activity urn (providerPostUrn) silently returns zero results instead of
   * erroring, which looks like "no reactions" when it's actually the wrong urn.
   */
  async getReactions(threadUrn, { count = 20, start = 0 } = {}) {
    // Captured live from a real browser request: the tuple's own ( ) , : stay
    // literal — only the urn's internal colons are percent-encoded.
    const encodedUrn = threadUrn.replace(/:/g, "%3A");
    const variables = `(count:${count},start:${start},threadUrn:${encodedUrn})`;
    return this._get(
      `/graphql?variables=${variables}&queryId=voyagerSocialDashReactions.759f60600a6108d4110bc8b8f6ecd507`,
    );
  }

  /**
   * Who reposted a post (no reliable timestamp — see extractReposts). Captured
   * live from a real browser request using the post's `shareUrn` field; only
   * the plain first-page shape (LinkedIn's own default, no count/start) has
   * been verified — not extended with unverified pagination params. Likely
   * also needs shareUrn rather than the activity urn (providerPostUrn), same
   * as getReactions, though not independently re-confirmed with an activity urn.
   */
  async getReposts(postUrn) {
    const encodedUrn = postUrn.replace(/:/g, "%3A");
    return this._get(
      `/graphql?includeWebMetadata=true&variables=(targetUrn:${encodedUrn})` +
        `&queryId=voyagerFeedDashReshareFeed.a4c23bcc3a82326438a6224396637ac6`,
    );
  }

  /**
   * Comments on a post (read-only). @param {string} socialDetailUrn the post's
   * Update["*socialDetail"] urn (not the post urn itself — e.g.
   * "urn:li:fsd_socialDetail:(urn:li:ugcPost:...,urn:li:activity:...,urn:li:highlightedReply:-)").
   * Captured live from two real browser requests. A urn nested inside another
   * compound query value has : , ( ) all percent-encoded — note JS's
   * encodeURIComponent does NOT escape ( ) (they're in its "safe" set per the
   * spec), so those need a manual pass on top of it to match LinkedIn's own
   * encoding exactly.
   */
  async getComments(socialDetailUrn, { count = 10, start = 0, sortOrder = "RELEVANCE", paginationToken = null } = {}) {
    const encodedUrn = encodeURIComponent(socialDetailUrn).replace(/\(/g, "%28").replace(/\)/g, "%29");
    const tokenPart = paginationToken ? `paginationToken:${paginationToken.replace(/:/g, "%3A")},` : "";
    const variables = `(count:${count},numReplies:1,${tokenPart}socialDetailUrn:${encodedUrn},sortOrder:${sortOrder},start:${start})`;
    return this._get(
      `/graphql?variables=${variables}&queryId=voyagerSocialDashComments.cfb1d5746385f6978e708dee5a7fd745`,
    );
  }
}

function short(url) {
  return String(url).replace(config.voyagerBase, "");
}

function taggedError(kind, message) {
  const err = new Error(message);
  err.kind = kind; // "challenge" | "ratelimit" | "forbidden" | "http"
  return err;
}

/** "urn:li:fsd_profile:X" / "urn:li:member:123" / bare id -> "urn:li:fsd_profile:X". */
function normalizeMemberUrn(urn) {
  if (!urn) return null;
  if (urn.startsWith("urn:li:fsd_profile:")) return urn;
  if (urn.startsWith("urn:li:")) {
    const id = urn.split(":").pop();
    return `urn:li:fsd_profile:${id}`;
  }
  return `urn:li:fsd_profile:${urn}`;
}

module.exports = { VoyagerClient, normalizeMemberUrn };
