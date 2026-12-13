# tiktok-connector

Node service on `:3003` that owns N TikTok accounts for the unified API. One
account has two independent halves; either one connected = `connected`.

| Half | How | Gives you |
|------|-----|-----------|
| **Official OAuth** (`src/oauth.js`) | TikTok Login Kit (web OAuth 2) + Display API + Content Posting API | profile, the account's videos, publishing videos |
| **DM session** (`src/dm.js`) | Playwright Chromium logged in with the account's web cookie, driving `tiktok.com/messages` | text DMs in (polled) and out |

> ⚠️ The DM half is unofficial: it breaks TikTok's ToS and the account can be
> restricted. TikTok has no public DM API for personal accounts. The DOM
> selectors (`SEL` at the top of `src/dm.js`) are TikTok's `data-e2e` hooks
> and **haven't been checked against a live account yet**. Expect to adjust them.

## Run

```bash
npm install
npx playwright install chromium   # DM half only
cp .env.example .env              # then fill in TIKTOK_CLIENT_KEY / SECRET for OAuth
npm start
npm test
```

## OAuth setup

1. Create an app at developers.tiktok.com, add **Login Kit** + **Content Posting API**,
   and request the scopes `user.info.basic,video.list,video.publish`.
2. Register the redirect URI `https://<public-host>/oauth/callback`. TikTok wants
   https, so in dev put a tunnel in front of `:3003` and set `TIKTOK_REDIRECT_URI`.
3. `POST /api/accounts/{id}/connect` with `{}` → response `redirectUrl` → user approves →
   TikTok hits `/oauth/callback` → tokens saved to `sessions/<id>/oauth.json` (auto-refreshed)
   → account `connected`.

Until TikTok audits the app, Direct Post only allows `privacyLevel: SELF_ONLY`, and
`videoUrl` must be on a domain you verified in the app (`PULL_FROM_URL`).

## DM session

`POST /api/accounts/{id}/connect` with `{ "sessionid": "..." }` (or `"cookieHeader"`
for the full jar, plus optional `proxyUrl` and `userAgent`). The cookie comes from DevTools on a
logged-in tiktok.com tab. The browser state goes to `sessions/<id>/browser-state.json`
and is resumed when the connector boots.

- **Receive:** every `DM_POLL_INTERVAL_MS` the inbox reloads. Only conversations
  whose preview changed are opened, and new messages go to `/api/webhooks/tiktok`,
  one at a time and in order. The first pass after a (re)start opens the top 15 chats
  and forwards their visible history (opening a chat marks it read on TikTok); message
  ids are TikTok's own, so the backend drops repeats. Times come from the chat's date
  separators.
- **Send:** `chatId` = recipient username. The browser opens their profile, clicks
  Message, types, then presses Enter. Sends are serialized and spaced `DM_MIN_SEND_GAP_MS` apart.
- DOM messages have no ids, so ids are a hash of chat + direction + text + repeat count.

Not built: media DMs, comments (needs TikTok's Business API), webhooks for new videos.
