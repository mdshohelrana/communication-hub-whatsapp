# linkedin-connector

Node service that owns N LinkedIn sessions and speaks LinkedIn's internal
**Voyager** API on behalf of the .NET backend — the LinkedIn equivalent of
`whatsapp-connector/`. See [`../LINKEDIN_PLAN.md`](../LINKEDIN_PLAN.md) for the
full design and the ban-avoidance rules (§6).

> ⚠️ Unofficial. LinkedIn has no messaging API for personal accounts. This uses
> the logged-in user's session against undocumented endpoints. It violates the
> LinkedIn User Agreement — accounts get challenged / restricted. Run each account
> behind its own residential proxy at low volume, with explicit consent.

## What's here (Unipile-parity build)

| Module | Role |
|---|---|
| `voyager.js` | Voyager HTTP client — full cookie jar, csrf, challenge/rate-limit detection, absorbs rotated `Set-Cookie` |
| `cookies.js` | Full cookie-jar parsing — individual fields, a raw `Cookie:` header, or a browser cookie array |
| `identity.js` | Per-account fingerprint + proxy dispatcher, persisted; proxy can be rotated without losing the fingerprint |
| `proxy.js` | Managed proxy layer — `manual` / `webshare` (auto-provision a sticky residential IP per account) / `none` |
| `scheduler.js` | Per-account rolling-24h caps (send/invite/read/search), burst guards, human gap+jitter, quiet hours, 429/999 cooldown |
| `login.js` | Playwright login — detects checkpoint type (otp / 2fa / in_app / captcha) → extracts the jar, hands off to HTTP |
| `credentials.js` | Optional (needs `CREDENTIALS_KEY`): AES-256-GCM-encrypted username/password, saved on a successful login and reused to silently re-login when the session dies |
| `browser.js` | Chromium plumbing: anti-detection launch flags + init script, a concurrency gate (`LOGIN_MAX_CONCURRENT`), and per-account `storageState` reuse so re-logins start warm |
| `realtime.js` | Best-effort SSE stream for low-latency inbound |
| `sessionManager.js` | Ties it together, one session per account |

## Run

```bash
npm install
npm test                  # cookie / scheduler / proxy / checkpoint-classify (node:test)
cp .env.example .env       # set CONNECTOR_SECRET to match the backend
npm start                  # :3002

# optional — enables username/password login (otherwise cookie-only):
npm i playwright && npx playwright install chromium
```

## Connecting

`POST /accounts/:id/connect` — body is any one auth shape plus optional identity:

```jsonc
// full cookie jar (best — keeps the session alive longest)
{ "cookieHeader": "li_at=...; JSESSIONID=\"ajax:...\"; bcookie=\"...\"; ...",
  "proxyUrl": "http://<user>:<pass>@<host>:<port>" }

// individual cookie fields
{ "li_at": "...", "jsessionid": "ajax:...", "proxyUrl": "..." }

// username / password (needs Playwright). Password is passed straight into the
// browser login and NEVER persisted — session death => the user reconnects.
{ "username": "me@example.com", "password": "...", "proxyUrl": "..." }
```

Optional on any of them: `userAgent`, `acceptLang`, `timezone` (IANA, drives quiet
hours), `country` (for `PROXY_PROVIDER=webshare`).

With `PROXY_PROVIDER=webshare` the proxy is auto-assigned — omit `proxyUrl`.

### Login checkpoints

Password login can return `{ checkpoint: true, checkpointType: ... }`:

| type | user does | API |
|---|---|---|
| `otp` | enters the emailed / texted code | `POST /accounts/:id/challenge { "code": "123456" }` |
| `2fa` | enters their authenticator code | same as `otp` |
| `in_app` | approves the sign-in in the LinkedIn **mobile app** | nothing — connector polls ≤4 min, then `connected` |
| `captcha` | — | not solved by design; attempt dropped, reconnect with a **cookie** |

One headless browser is held open per pending checkpoint; closed on success, on
`captcha`, on logout, or after ~12 min.

## Endpoints

| Method | Path | Purpose |
|---|---|---|
| `POST` | `/accounts/:id/connect` | connect / resume (body above) — omit everything for a plain reconnect (reuses the stored cookie, or saved credentials if that's gone) |
| `POST` | `/accounts/:id/challenge` | submit a login checkpoint code |
| `GET`  | `/accounts/:id/qr` | status poll (`qr` always `null`) |
| `POST` | `/accounts/:id/send` | `{ to, text }` or `{ to, media }` — `to` = thread id `2-…==` or member URN/id |
| `POST` | `/accounts/:id/logout` | end session, wipe `sessions/<id>/` |
| `POST` / `DELETE` | `/accounts/:id/react` | `{ postUrn, reactionType? }` — react / unreact to a post |
| `POST` | `/accounts/:id/comment` | `{ postUrn, text }` — comment on a post |
| `GET`  | `/accounts/:id/notifications` | recent notifications (read-only) |
| `GET`  | `/accounts/:id/feed` | own home feed, normalized (text/images/docs/articles/reactions/reposts) |
| `GET`  | `/accounts/:id/posts` | own posts only, same normalization as `/feed` — no profile urn needed |
| `GET`  | `/accounts/:id/profiles/:profileUrn/posts` | another member's posts |
| `GET`  | `/accounts/:id/posts/:postUrn/reactions` | who reacted — `:postUrn` **must be a post's `shareUrn`**, not its `providerPostUrn` (the activity urn silently returns empty instead of erroring) |
| `GET`  | `/accounts/:id/posts/:postUrn/reposts` | who reposted (name + profile urn; no timestamp exists in LinkedIn's response) |
| `GET`  | `/accounts/:id/comments?socialDetailUrn=...` | comments on a post — full text, author, real timestamp. Use a post's `socialDetailUrn` (or pre-encoded `socialDetailUrnEncoded`) field, not `providerPostUrn` |
| `GET`  | `/accounts/:id/newsletters?start=0` | newsletters this account is subscribed to, 10 per page (LinkedIn's fixed size) — `seriesUrn`, `slug`, `shareableLink` only; the call below has the rest |
| `GET`  | `/accounts/:id/newsletters/:slug` | a LinkedIn Newsletter's metadata (title, description, logo, subscriber count, whether this account is subscribed) — `:slug` is the last path segment of `linkedin.com/newsletters/<slug>` |
| `GET`  | `/accounts/:id/newsletters/:seriesUrn/issues` | that newsletter's issues (articles), newest first — `:seriesUrn` is the `seriesUrn` field from the call above |
| `GET`  | `/accounts/:id/groups?count=10&start=0` | groups this account is a member/manager/owner of — `{ total, groups }` |
| `GET`  | `/accounts/:id/groups/:groupId` | a group's details (description, rules, member count, your membership status) — `:groupId` is the number in `linkedin.com/groups/<id>/` |
| `GET`  | `/accounts/:id/groups/:groupId/posts?count=10&start=0` | a group's posts, same normalization as `/feed` |
| `GET`  | `/accounts/:id/events?count=10&start=0` | this account's events (the sidebar "Events" page) — `eventId`/`eventUrn` only; use the call below for details |
| `GET`  | `/accounts/:id/events/:eventId` | an event's details (time, venue, organizer, attendee summary, your RSVP status) — `:eventId` is the number in `linkedin.com/events/<id>/` |
| `GET`  | `/health` `/sessions` `/debug/events` | diagnostics (`/sessions` shows scheduler headroom) |

All non-`/health` routes require `X-Connector-Secret`.

### Posts, reactions, comments, reposts — how the urns relate

One post carries three different identifiers, and each downstream call needs
a specific one:

- **`providerPostUrn`** (an `activity:` urn) — stable, good for dedupe/storage;
  what you'd show a customer.
- **`shareUrn`** (a `ugcPost:`/`share:` urn) — required by `/reactions` and
  `/reposts`. Passing `providerPostUrn` here doesn't error, it just silently
  returns an empty list, which looks exactly like "no reactions."
- **`socialDetailUrn`** (a compound `urn:li:fsd_socialDetail:(A,B,-)` value) —
  required by `/comments`. Copy it (or `socialDetailUrnEncoded`) verbatim; its
  internal `:` `(` `)` `,` all need percent-encoding to use as a query value.

`/reactions` and `/comments` reach LinkedIn's newer persisted-query GraphQL
gateway (`GET /voyager/api/graphql?variables=(...)&queryId=<name>.<hash>`),
not the classic REST.li finder shape the rest of this file uses. Both were
reverse-engineered from real captured browser requests (DevTools → Network →
Headers → Request URL) rather than guessed — the query params, the exact
percent-encoding of nested urns, and the persisted-query hash are all
brittle/undocumented and will 400 on the smallest mismatch.

The two newsletter endpoints use the same gateway and were reverse-engineered
the same way. A newsletter issue is a differently-shaped `Update` than a
regular feed post — no `commentary`/`actor`, title/author/link live under
`content.articleComponent` instead — so it gets its own extractor
(`extractNewsletterIssues`) rather than reusing `extractPosts`. Subscribing/
unsubscribing is **not implemented**: the captured traffic only covered
viewing a newsletter (which does surface `subscribed`/`subscriberCount`), not
the write action, so the endpoint/body for that would need its own capture
rather than a guess.

## Session files (`sessions/<id>/`)

`cookie.json` (full jar, refreshed as LinkedIn rotates cookies), `identity.json`
(proxy + fingerprint + timezone), `usage.json` (rolling action counts — survives
restarts so caps aren't reset), `browser-state.json` (Playwright storageState for
warm re-logins; wiped on `logged_out` / logout), `credentials.json` (encrypted
username/password — only written if `CREDENTIALS_KEY` is set; wiped on logout).

## Automatic re-login (opt-in)

Set `CREDENTIALS_KEY` and a successful password login is saved, encrypted.
Later, if the cookie is gone (session died — a challenge/logout wipes just the
cookie, not this) and no credentials are supplied, a plain `POST /connect {}`
automatically retries login with the saved credentials instead of requiring
the customer to re-enter anything. Without `CREDENTIALS_KEY` set, passwords
stay one-shot (used once, never written to disk) as before.

## Auto-reconnect on boot

On startup, before `app.listen`, the connector scans `sessions/` for any
account folder holding a `cookie.json` or `credentials.json` and calls
`sessions.start(id, {})` for each one automatically — the same fallback chain
above, just triggered by the process instead of a click. A connector restart
no longer leaves every account looking "connected" in the customer's database
while actually being a dead session until someone manually reconnects. One
account failing to resume (expired cookie, revoked pairing) just logs a
warning and moves on to the next.

## Post webhooks: detecting new posts, comments, reactions, reposts

`_pollPostsOnce` runs on the same tick as the message/notification poller
above. Scope is deliberately narrow — **the account's own posts only**, not
the whole feed, since polling engagement on every post ever seen would be
unbounded request volume and a real ban-avoidance risk (LinkedIn has no push
API for any of this, same limitation Unipile's own docs describe for
"detecting accepted invitations" — it's all polling).

Each tick: refetch recent own-posts → a never-seen post is forwarded as
`post.received` immediately; for an already-known post, this tick's
`reactionCount`/`commentCount`/`repostCount` (`numShares`) is diffed against
last tick's — only a count that went *up* triggers fetching that specific
list (`getReactions`/`getComments`/`getReposts`), so a popular post isn't
re-fetching all three full lists every ~90s for nothing. New entries in that
list forward as `post.reaction_added`/`post.comment_added`/`post.reposted`.
Dedup is in-memory (`session.seen`, best-effort, resets on restart) backed by
a real unique-index check on the .NET side, so a duplicate forward from a
restart is a silent no-op, never a double webhook.

## Not implemented

Video-post extraction and repost detection **on inbound feed posts**
(`isRepost`/`resharedUpdate`) are coded but **unverified** — no real video
post or (for reposts specifically found via `/feed`) example has
come through live testing yet; both fail soft (empty array / `isRepost:
false`) rather than crash if the shape's off. Reactor/commenter **display
names** for `/reactions` (comments already resolve names fine — reactions
just doesn't sideload profile data the same way). Real per-reactor
**reaction type** — only code `0` has ever been observed, inferred as LIKE
from the aggregate breakdown but not confirmed against a reactor known to
have used a different type. Group-thread metadata, CAPTCHA solving (by
choice — falls back to cookie), fleet orchestration across multiple connector
processes.
