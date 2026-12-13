# Unified Messaging API

A Unipile-style unified messaging API: normalize many messaging channels into **one
REST API** and **one signed webhook format** for your customers.

**First channel: WhatsApp**, via the QR-code / personal login method (WhatsApp Web
protocol) — not the official Meta Cloud API.

> ⚠️ The QR method connects through WhatsApp's consumer protocol. It violates
> WhatsApp's Terms of Service and numbers can be banned or rate-limited without
> warning. Don't test with a primary/personal number.

---

## Architecture

```
                    REST  /api/accounts, /api/webhooks/{provider}, ...
customer  ───────────────────────────────────────────────►  ┌───────────────────────┐
                                                            │  .NET backend         │
                                                            │  (backend/)           │
signed webhook  ◄───────────────────────────────────────────│                       │
  X-Unified-Signature: sha256=...                            │  • UnifiedAccount /    │
                                                            │    UnifiedMessage     │
                        internal REST + shared secret        │  • provider adapters  │
                    ┌──────────────────────────────────────► │  • webhook dispatcher │
                    │   POST /accounts/:id/connect|send       │    (retry + HMAC +    │
                    │   ◄── QR image, "sent"                  │     dead-letter)      │
       ┌────────────┴─────────┐                               │  • PostgreSQL (EF)    │
       │ Node + Baileys        │  ── POST /api/webhooks/whatsapp ──►                   │
       │ connector             │  ── POST /api/internal/whatsapp/status ──►            │
       │ (whatsapp-connector/) │                               └───────────────────────┘
       │ one process, N        │
       │ WhatsApp sessions     │ ◄──WebSocket──►  WhatsApp
       └───────────────────────┘
```

Node owns the raw WhatsApp socket per account (no mature .NET library speaks the
multi-device protocol). .NET is the brain: unified model, adapters, database,
customer webhook fan-out. `linkedin-connector/` mirrors the same shape — one
Node process owning N LinkedIn sessions, talking to the .NET backend the same
way — see the LinkedIn section below.

---

## Layout

| Path | What |
|------|------|
| `backend/UnifiedMessaging.Api` | ASP.NET Core minimal API, EF Core + PostgreSQL, SignalR |
| `backend/UnifiedMessaging.Api.Tests` | xUnit — Baileys payload normalization, webhook signing |
| `whatsapp-connector/` | Node + Baileys connector service |
| `linkedin-connector/` | Node + Voyager connector service (LinkedIn, unofficial — see `LINKEDIN_PLAN.md`) |
| `tiktok-connector/` | Node connector service (TikTok: official OAuth API + unofficial DM session — see its README) |
| `docker-compose.yml` | The whole stack: PostgreSQL 17, backend, all three connectors |
| `requests.http` | End-to-end request walkthrough |

---

## Run it locally

### Option A — Docker (everything, one command)

```bash
docker compose up --build   # postgres :5432, backend :5080, whatsapp :3001, linkedin :3002, tiktok :3003
open http://localhost:5080
```

Session state (`sessions/`, WhatsApp `media/`, poll cache) lives in named
Docker volumes, so it survives `docker compose down` / `up` — only
`docker compose down -v` wipes it. The LinkedIn image bundles a full Chromium
install for password-based login (a noticeably heavier build than a plain
Node image, since it downloads a real browser).

### Option B — run each piece with its own tool (faster iteration while coding)

Prereqs: .NET 10 SDK, Node 20+, Docker (for Postgres only).

```bash
# 1. Database
make db                 # or: docker compose up -d postgres

# 2. WhatsApp connector  (terminal 1)
make install
make connector          # :3001

# 3. Unified API         (terminal 2)
make migrate            # applies EF migrations (also runs automatically on startup)
make api                # :5080

# 4. Test console
open http://localhost:5080   # create account, show QR, watch it connect, send/receive
```

The console at `/` has two panels:

- **Left — Connection.** Create account → **Get QR / connect** → scan with the
  WhatsApp app → status flips to `connected`. Then the *Client API* section unlocks:
  base URL, account id, a webhook subscription (callback URL + one-time signing
  secret), and the list of endpoints a customer would call. **Log out** drops the
  session and wipes stored credentials for a fresh QR.
- **Right — API playground.** Click any endpoint on the left to load it, edit the
  method/path/JSON body, **Send request**, and see status + timing + response.
  A live-messages panel polls `GET /messages` so inbound/outbound traffic shows up.

The account id is remembered in `localStorage`; **Forget account** clears it.

Or drive it by hand with `requests.http`:

0. `POST /api/clients { "name": "..." }` with header `X-Admin-Secret: dev-admin-secret`
   → **API key (shown once)** — every call below needs it as `X-Api-Key`
1. `POST /api/accounts` `{ "provider": "whatsapp", "password": "secret123" }` → account id
2. Every `/api/accounts/{id}/*` call sends `X-Api-Key: <from step 0>` **and**
   `X-Account-Password: secret123` (or HTTP Basic, user = id, for the password)
3. `POST /api/accounts/{id}/webhooks` `{ "callbackUrl": "..." }` → **secret (shown once)**
4. `POST /api/accounts/{id}/connect` → `{ "qrImageDataUrl": "data:image/png;base64,..." }`
5. Render the QR, scan with the WhatsApp app
6. Status flips to `connected` (pushed on the SignalR hub `/hubs/accounts`)
7. Inbound messages → normalized → your `callbackUrl` gets a signed `message.received`
8. `POST /api/accounts/{id}/messages` `{ "chatId": "4917...", "text": "..." }` to reply

### Auth & session lifetime

Two independent layers, both required on every `/api/accounts/{id}/*` call:

- **`X-Api-Key`** — the tenant boundary. One key per customer; every account
  belongs to exactly one client, and a key can only ever see/touch its own
  accounts (a wrong-tenant id reads back as a plain 404, not a 403, so a key
  never learns another client's account ids exist). Mint one:
  `POST /api/clients { "name": "..." }` with header `X-Admin-Secret` (config
  key `Admin:SharedSecret`) → returns the plaintext key **once** — only its
  SHA-256 digest is stored, so there's no way to recover a lost key, only
  issue a new one. `GET /api/accounts/` with no key at all returns 401.
- **`X-Account-Password`** — set once when the account is created
  (`POST /api/accounts`), stored as a PBKDF2 hash. There's no reset — make a
  new account.

The console (`/`) is a developer testing tool, not the product's own UI — a
real customer's backend holds the API key server-side; their end users never
see it. The console mirrors that by silently seeding one dev key into
`localStorage` on first load — no field to fill in, nothing to know.

- WhatsApp/LinkedIn credentials persist on their connector (`sessions/<id>/`).
  Both connectors also **auto-resume every previously-connected account on
  their own process boot** — no click, no QR, no re-login — by scanning
  `sessions/` for accounts with valid saved credentials at startup. Manual
  `POST /connect` is still there for a first-time connect or after a genuine
  logout/expiry.
- `POST /api/accounts/{id}/logout` ends the session and wipes stored
  credentials so the next connect starts fresh.
- In the console, logout (or "Forget account") clears every panel — messages,
  QR, debug, request/response, history.

---

## The unified webhook

Every customer callback receives the same envelope regardless of channel:

```json
{
  "id": "evt_1f7e830939f447f7b7071fe5dcf9cc4a",
  "type": "message.received",
  "provider": "whatsapp",
  "accountId": "1beaa14e-ca6e-49d0-9d35-99f4a4493a5c",
  "occurredAt": "2026-09-05T14:16:54.5Z",
  "data": {
    "id": "4390e327-9b42-4712-b490-710f3046f960",
    "chatId": "49555000111@s.whatsapp.net",
    "senderId": "49555000111@s.whatsapp.net",
    "text": "Hello",
    "direction": "inbound",
    "timestamp": "2026-09-05T14:20:00Z",
    "attachments": []
  }
}
```

Event types: `message.received`, `message.sent`, `message.reaction_added`,
`message.reaction_removed`, `group.participants_added`, `group.participants_removed`,
`group.participant_promoted`, `group.participant_demoted`, `group.subject_updated`,
`group.description_updated`, `group.joined`, `group.updated`, `poll.vote`,
`account.connected`, `account.needs_reauth`, `post.received`,
`post.comment_added`, `post.reaction_added`, `post.reposted`,
`newsletter.subscribed`, `newsletter.issue_published`, `linkedin_group.joined`,
`linkedin_group.post_created`, `event.added`, `invitation.received` (LinkedIn-only — see below).

`message.*` payloads carry `replyTo { messageId, text, senderId }`, `mentions[]`,
`poll { name, options }` when present, and for LinkedIn `subject` + `isInMail`.

Reactions carry `data: { chatId, targetMessageId, emoji, onYourMessage, reactedBy, reactedByMe }`
and are **not** stored as messages — they're delivered as events only.

### Media

Inbound image/video/audio/document/sticker is decrypted by the connector, hosted
at `http://localhost:3001/media/...`, and the URL lands in
`data.attachments[] = { type, url, mimeType, fileName, sizeBytes }`.

Send media by giving `POST /messages` a `media` object instead of `text` — with
either a `url` the connector fetches, or raw bytes as `dataBase64`:

```json
{ "chatId": "4917...", "media": { "type": "image", "url": "https://.../pic.jpg", "caption": "hi" } }
{ "chatId": "4917...", "media": { "type": "document", "dataBase64": "JVBER...", "fileName": "q3.pdf" } }
```

`type` ∈ `image` | `video` | `audio` | `document` (`audio` + `"ptt": true` = voice note).
The console's **Send a message** panel has a file picker that does the base64 for you.

**Send a reaction:**

```
POST /api/accounts/{id}/reactions
{ "chatId": "...", "targetMessageId": "AC96...", "emoji": "👍", "targetFromMe": false }
```

`emoji: ""` removes a reaction. In the console, each message in Live Messages has
a quick-react bar. For a group message reacted to by someone else, also pass
`targetParticipant` (their JID).

**Reply + mention:**

```
POST /api/accounts/{id}/messages
{ "chatId": "...", "text": "@49999 replying", "replyToMessageId": "AC96...",
  "mentions": ["49999@s.whatsapp.net"] }
```

**Poll:**

```
POST /api/accounts/{id}/polls
{ "chatId": "...", "name": "Lunch?", "options": ["Pizza", "Sushi"], "selectableCount": 1 }
```

Votes come back as `poll.vote` webhooks `{ chatId, pollMessageId, voterId, selectedOptions }`
(decrypted + aggregated by the connector, which keeps recent poll messages in memory).

**Groups:**

- `GET /api/accounts/{id}/groups` — list (id, subject, size)
- `GET /api/accounts/{id}/groups/{groupJid}` — full metadata + participants (with admin flags)
- membership/subject changes arrive as `group.*` webhooks

**Conversations (inbox):**

- `GET /api/accounts/{id}/conversations` — one row per chat: name, unread count, last-message preview
- `POST /api/accounts/{id}/conversations/{chatId}/read` — resets the local unread
  count, and for WhatsApp also sends a real read receipt (blue ticks on the
  sender's side) via `sock.readMessages`. Best-effort: a connector hiccup on the
  receipt still lets the local unread-reset succeed.

Kept fresh automatically as messages flow.

### Verifying the signature

```
X-Unified-Event:     message.received
X-Unified-Delivery:  <delivery id>
X-Unified-Timestamp: 1757082000
X-Unified-Signature: sha256=<hex hmac>
```

`signature = hex( HMAC_SHA256( secret, "{timestamp}.{rawBody}" ) )`

### Delivery guarantees

Each fan-out is persisted as a `WebhookDelivery` row, delivered immediately, and
retried by `WebhookRetryWorker` with exponential backoff + jitter
(~1m → 6m cap, 8 attempts) before being **dead-lettered** (`status = "failed"`).
Inspect with `GET /api/webhooks/{subscriptionId}/deliveries`.

---

## Session durability

Unofficial sessions get logged out / rate-limited / flagged. Handling:

- The connector auto-reconnects (`connection.update` → exponential backoff) unless
  WhatsApp reports `loggedOut`.
- On `loggedOut` it reports `logged_out` → account goes to `needs_reauth` and an
  `account.needs_reauth` webhook fires so the customer UI can prompt a rescan.
- `AccountHealthWorker` escalates accounts stuck `disconnected` past a grace window.

---

## Adding the next provider

Implement `IMessagingProviderAdapter`, register it in `Program.cs`:

```csharp
builder.Services.AddScoped<IMessagingProviderAdapter, TelegramAdapter>();
```

`ProviderResolver` picks it up by `ProviderName`. Inbound webhooks route by URL
segment: `POST /api/webhooks/{provider}`. Nothing else changes — the unified
model, dispatcher, retry and signing are provider-agnostic.

| Channel | Method | Difficulty |
|---------|--------|-----------|
| Telegram | Official Bot API, real webhooks | Easy |
| Gmail / Outlook | OAuth2 | Easy |
| LinkedIn | Unofficial, browser session | Hard (same fragility as WhatsApp) — **implemented**, see below |
| TikTok | Official OAuth (profile, videos, publish) + unofficial browser session (DMs) | **implemented** — see [`tiktok-connector/README.md`](tiktok-connector/README.md) |

### LinkedIn (second channel — unofficial)

`linkedin-connector/` + `LinkedInAdapter` connect a **personal LinkedIn account**
the "WhatsApp way": no official API, just the logged-in session (the Voyager
approach Unipile uses). There is **no QR**. See [`LINKEDIN_PLAN.md`](LINKEDIN_PLAN.md)
for the design + ban-avoidance rules, and
[`linkedin-connector/README.md`](linkedin-connector/README.md) to run it.

```bash
make install            # installs both connectors
make linkedin-connector # :3002

# then, against the unified API:
POST /api/accounts               { "provider": "linkedin", "password": "..." }
POST /api/accounts/{id}/connect  { "cookieHeader": "li_at=...; JSESSIONID=\"ajax:...\"; ...",
                                   "proxyUrl": "http://user:pass@host:port" }
# status -> connected; inbound DMs -> signed message.received; POST /messages to reply
```

Auth options on `/connect`: full cookie jar (`cookieHeader`), individual fields
(`li_at` + `jsessionid`), or `username` + `password` (needs Playwright in the
connector; checkpoint code goes back via `{ "challengeCode": "..." }`).

**Ban-avoidance built in** (§6 of the plan): per-account proxy (`PROXY_PROVIDER` =
`manual` paste / `webshare` auto-provision / `none`, last-used `proxyUrl` also
saved to the account row so the console can prefill it), persisted browser
fingerprint, full cookie jar with `Set-Cookie` refresh, and a per-account
scheduler enforcing rolling-24h caps (send/invite/read/search/react/comment),
burst limits, human gap+jitter, quiet hours, and a `429`/`999` cooldown.

`chatId` is a LinkedIn thread id (`2-…==`) or a member URN. Media send in DMs
is supported (same `media` shape as WhatsApp). Group threads and fleet
orchestration across multiple connector processes remain unbuilt.

**Posts & engagement** (read-mostly, all verified against real LinkedIn payloads):

| Endpoint | Returns |
|---|---|
| `GET /api/accounts/{id}/feed` | own home feed — text, images, video (unverified), documents, article shares, reaction/comment counts, repost detection |
| `GET /api/accounts/{id}/posts` | own posts only, same shape as feed |
| `GET /api/accounts/{id}/profiles/{profileUrn}/posts` | another member's posts |
| `POST` / `DELETE /api/accounts/{id}/posts/react` | react / unreact to a post |
| `POST /api/accounts/{id}/posts/comment` | comment on a post |
| `GET /api/accounts/{id}/posts/{shareUrn}/reactions` | who reacted (profile urns; no display names, no confirmed per-reactor type — see below) |
| `GET /api/accounts/{id}/posts/{shareUrn}/reposts` | who reposted, name + profile urn (no timestamp — LinkedIn doesn't expose one) |
| `GET /api/accounts/{id}/comments?socialDetailUrn=...` | full comment text, author name + urn, real timestamp |
| `GET /api/accounts/{id}/notifications` | read-only |

Two urn gotchas worth knowing before calling these: reactions/reposts need a
post's **`shareUrn`** field (a `ugcPost:`/`share:` urn) — its `providerPostUrn`
(an `activity:` urn) silently returns an *empty* list instead of erroring, which
looks exactly like "no reactions" when it's really the wrong urn. Comments need
the post's **`socialDetailUrn`** field (a compound, comma-and-paren-bearing
urn) — copy it verbatim, or use the pre-encoded `socialDetailUrnEncoded` field
also returned on every post, ready to paste straight into a query string.

Both `/reactions` and `/comments` reach LinkedIn's newer persisted-query
GraphQL gateway (`/voyager/api/graphql?variables=(...)&queryId=...`), not the
older REST.li finder shape the rest of this connector uses — reverse-engineered
live from real browser requests, since guessing at the shape reliably 400s.

### TikTok (third channel — official API + unofficial DMs)

```bash
make tiktok-connector   # :3003 — set TIKTOK_CLIENT_KEY / TIKTOK_CLIENT_SECRET for the OAuth half

POST /api/accounts               { "provider": "tiktok", "password": "..." }
POST /api/accounts/{id}/connect  {}                       # -> { redirectUrl }: user approves, status -> connected
POST /api/accounts/{id}/connect  { "sessionid": "..." }   # DM half (cookie from a logged-in tiktok.com tab)
POST /api/accounts/{id}/messages { "chatId": "<username>", "text": "..." }
```

`/tiktok/profile` and `/tiktok/videos` use the official API when the account has OAuth
tokens, and otherwise read tiktok.com through the logged-in web session (`"source": "web"`,
same field names). The web version adds follower/like counts, photo posts (`media_type`,
`images`) and `play_url`/`download_url` (signed CDN links: expire within hours, need the
session's cookies and a tiktok.com Referer), but returns only the first page (~16–35 posts).
TikTok often refuses its post and comment lists to an automated browser (an empty 200).
Those routes then answer **503** with that reason rather than an empty list; the official
API is the dependable source for videos and counts.

| Endpoint (OAuth, or web session) | Returns |
|---|---|
| `GET /api/accounts/{id}/tiktok/profile` | display name, avatar (web: + username, bio, follower/following/likes/video counts) |
| `GET /api/accounts/{id}/tiktok/videos?cursor=&count=` | own posts + view/like/comment/share counts (web: first page, cursor ignored) |

| Endpoint (OAuth only) | Returns |
|---|---|
| `GET /api/accounts/{id}/tiktok/creator-info` | privacy levels the creator allows |
| `POST /api/accounts/{id}/tiktok/videos` | `{ videoUrl, title, privacyLevel }` → `{ publish_id }` |
| `GET /api/accounts/{id}/tiktok/videos/publish/{publishId}` | publish status (videos and photo posts) |
| `POST /api/accounts/{id}/tiktok/photos` | `{ imageUrls: [1–35 JPG/WEBP], title, description, privacyLevel, coverIndex }` → `{ publish_id }` |

| Endpoint (web/cookie half) | Returns |
|---|---|
| `GET /api/accounts/{id}/tiktok/comments?video=<tiktok.com video URL or id>` | first ~20 top-level comments: id, text, author, likeCount, replyCount, createdAt |
| `POST /api/accounts/{id}/tiktok/comments` | `{ video, text (≤ 150) }` → `{ status: posted\|unconfirmed, id }` |

A bare video id means one of the connected account's own videos; anything else needs
the full `tiktok.com/@user/video/<id>` URL. Comments use the same rate gap as DMs.

Inbound DMs arrive as the usual `message.received` webhook. DMs are text-only,
and the DM and comment half is unofficial (ToS risk, untested DOM selectors).
Not built: replying to a specific comment, more than the first page of comments,
and webhooks for new comments.

### Post webhooks (new posts, comments, reactions, reposts)

LinkedIn has no push API for any of this — same limitation Unipile's own docs
describe for "detecting accepted invitations" — so it's all polling,
piggybacked on the same background poller that already checks for new
messages/notifications every `POLL_INTERVAL_MS`. Scope: **the account's own
posts only** (not the whole feed — polling comments/reactions on every post
you've ever seen would be unbounded and a real ban-avoidance risk). Each poll
tick:

1. Refetches the account's own recent posts. A post never seen before →
   stored + `post.received` webhook.
2. For a post seen before, compares this tick's `reactionCount` /
   `commentCount` / `repostCount` against last tick's — only when a count went
   *up* does it bother fetching that specific list (who reacted / commented /
   reposted), instead of re-fetching every list on every tick regardless.
3. Each newly-seen reactor/commenter/reposter → stored + a
   `post.reaction_added` / `post.comment_added` / `post.reposted` webhook.

Store-then-notify, same as every other event in this system — the database
row is committed before the webhook fires, so a failed delivery never loses
the underlying data (it's already in Postgres, retryable via the normal
`GET /api/webhooks/{subscriptionId}/deliveries` inspection).

### Outreach: connection notes, InMail, Open Profile

`recipient` takes a profile urn, an `ACoAA…` id, a `linkedin.com/in/…` URL or a public id.

| Endpoint | Does |
|---|---|
| `GET /api/accounts/{id}/linkedin/profiles/{recipient}` | name, headline, `connected`, `premium`, `openProfile` (null = LinkedIn didn't say) |
| `POST /api/accounts/{id}/invitations` | `{ recipient, note? }` connection request; note ≤ 300 chars, `invite` cap |
| `GET /api/accounts/{id}/invitations` | pending requests received: `note`, sender, `sharedSecret` |
| `POST /api/accounts/{id}/invitations/{invitationId}/accept` \| `/ignore` | `{ sharedSecret }` |
| `POST /api/accounts/{id}/inmail` | `{ recipient, subject?, text }` InMail; free for Open Profile members, a credit otherwise; stored + `message.sent` |

Received requests are also polled (`INVITE_POLL_INTERVAL_MS`, default 15 min) and
stored as followed items (`GET /followed-items?kind=invitation`); a new one fires
`invitation.received` with the note in `data.details.note`. The first list is
backlog, stored without webhooks. Inbound InMails arrive as normal
`message.received` with `isInMail: true` and `subject`.

⚠️ Unlike the post/comment endpoints, these Voyager calls follow the
open-source `linkedin-api` client and **haven't been checked against a live
account yet**. Open Profile detection is best-effort.

### Newsletters, groups and events

A second, slower poller (`FOLLOW_POLL_INTERVAL_MS`, default 2h — every call
counts against the daily read cap) watches what the account follows. Each tick:

1. Refreshes the account's newsletter subscriptions, groups and events. A new
   one → stored in `FollowedItems` + `newsletter.subscribed` /
   `linkedin_group.joined` / `event.added`.
2. Checks `FOLLOW_POLL_PER_TICK` (default 3) newsletters for new issues →
   `newsletter.issue_published`, and that many groups for new posts → stored in
   `Posts` with `GroupUrn` set + `linkedin_group.post_created`. Round-robin, so
   with 28 newsletters a new issue can take up to ~19h to be noticed.

The first time a list is seen (per account, per newsletter, per group) it's the
backlog, not news: it's stored without webhooks, and `FollowScopes` records
when watching began. A group's feed is relevance-sorted, so a group post
only notifies if it was published after that. Stored items:
`GET /api/accounts/{id}/followed-items?kind=newsletter|newsletter_issue|group|event`.

---

## Configuration

**Backend** (`appsettings.json` / env):

| Key | Default |
|-----|---------|
| `ConnectionStrings__Postgres` | `Host=localhost;Port=5432;Database=unified_messaging;Username=unified;Password=unified` |
| `WhatsAppConnector__BaseUrl` | `http://localhost:3001` |
| `LinkedInConnector__BaseUrl` | `http://localhost:3002` |
| `TikTokConnector__BaseUrl` | `http://localhost:3003` |
| `Connector__SharedSecret` | `dev-connector-secret` |
| `Admin__SharedSecret` | `dev-admin-secret` — gates `POST /api/clients` (client/API-key creation) |

**Connector** (`.env`, see `.env.example`): `PORT`, `BACKEND_URL`,
`CONNECTOR_SECRET`, `SESSIONS_DIR`.

The shared secret gates both directions (`X-Connector-Secret` header).
