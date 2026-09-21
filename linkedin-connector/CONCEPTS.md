# LinkedIn connector — concepts explained 

You know CRUD: a client asks, the server hits the DB, answers. This connector
does five things a CRUD API never has to, and each one drags in a concept or
library you probably haven't needed yet. This doc explains each one, in this
codebase, with real file/line references — not generic tutorials.

1. [Auth & security](#1-auth--security) — three *different* kinds of "auth" in one system
2. [Browser automation](#2-browser-automation) — driving a real Chrome, not calling an API
3. [Fetching data from LinkedIn](#3-fetching-data-from-linkedin) — HTTP without a framework
4. [Handling multiple accounts at once](#4-handling-multiple-accounts-at-once) — one process, N independent sessions
5. [Corner cases & edge cases](#5-corner-cases--edge-cases) — why so much of this code is defensive

---

## 1. Auth & security

This system has **three separate auth boundaries**, each solving a different
problem. Junior mistake #1 is treating "auth" as one thing — it isn't here.

### 1a. Customer → backend: password hashing (you may already know this one)

`backend/UnifiedMessaging.Api/Auth/AccountPasswords.cs`:

```csharp
var salt = RandomNumberGenerator.GetBytes(SaltSize);
var key = Rfc2898DeriveBytes.Pbkdf2(password, salt, Iterations, HashAlgorithmName.SHA256, KeySize);
return $"pbkdf2${Iterations}${Convert.ToBase64String(salt)}${Convert.ToBase64String(key)}";
```

- **We never store the password.** We store a **hash** — a one-way scramble.
  You can't turn a hash back into the password; you can only hash a *guess*
  and see if it matches.
- **Salt** — random bytes mixed in before hashing, unique per account, stored
  alongside the hash (it's not secret). Without it, two users with the same
  password would have the *same* hash, and a precomputed "rainbow table" of
  common password hashes would crack every account with one lookup.
- **PBKDF2 + 100,000 iterations** — hashing the password *once* with SHA-256
  would be crackable at billions of guesses/second on a GPU. PBKDF2 reruns the
  hash function 100,000 times in a row, making each guess 100,000× slower to
  check — cheap for you (one real login), brutal for an attacker trying
  millions of guesses.
- **`FixedTimeEquals`** in `Verify()` — comparing two byte arrays with a normal
  `==` returns as soon as it finds the first different byte, which means
  comparing takes *slightly* longer the more of the prefix matches. An
  attacker can measure that timing difference over thousands of attempts and
  guess the hash one byte at a time (a **timing attack**). `FixedTimeEquals`
  always takes the same time regardless of how much matches, so there's no
  signal to measure.

This is checked in `Auth/AccountAuth.cs`'s `ResolveAsync` on every
`X-Account-Password`-guarded endpoint — the same idea as an `[Authorize]`
attribute, just hand-rolled as a helper both minimal-API endpoints call first.

### 1b. Connector ↔ backend: a shared secret (not a user credential)

Every call between the Node connector and the .NET backend carries
`X-Connector-Secret`, checked with the same `FixedTimeEquals` trick
(`Program.cs`, both projects). This isn't protecting a *person* — it's making
sure a random port-scanner hitting `localhost:3002` or `localhost:5080` can't
pretend to be "the backend" or "the connector" and inject fake messages/status
updates. One shared string, set once in both `.env` files, never rotated per
account. Simpler than password hashing because both sides are *your own
processes*, not an untrusted browser.

### 1c. Your process → LinkedIn: session cookies (nothing you issued)

This is the one with no CRUD equivalent. `cookies.js`:

```js
get csrfToken() { return String(this.map.JSESSIONID).replace(/^"|"$/g, ""); }
header() { return Object.entries(this.map).map(([k, v]) => `${k}=${v}`).join("; "); }
```

- A **cookie** is just a `name=value` pair a server told a browser to remember
  and resend on every later request. `li_at` is LinkedIn's "you are logged in"
  cookie — whoever presents it *is* that account, as far as LinkedIn's server
  is concerned. There's no username/password exchange on our side at all; we
  never see the LinkedIn password (unless using the optional login-automation
  path in §2). We're handed someone else's already-proven session and we
  reuse it.
- **CSRF token** (`csrf-token` header, same value as `JSESSIONID`) — a second
  check LinkedIn requires on top of the cookie, specifically so a *different*
  website can't silently make LinkedIn requests using a cookie your browser
  auto-attaches. We satisfy it by echoing `JSESSIONID` back as a header,
  because that's genuinely how LinkedIn's own web app does it.
- **This cookie is stored in plaintext** on disk (`sessions/<id>/cookie.json`).
  That's a real, acknowledged limitation — see `LINKEDIN_PLAN.md` §6 for why
  (anyone who reads that file *is* that LinkedIn account) and what a
  production system would do differently (encrypt at rest, short-lived
  secrets store).

### 1d. The proxy — network identity, not authentication

Not auth in the login sense, but same neighborhood: `identity.js` routes every
request for one account through the *same* residential/mobile IP forever, so
LinkedIn's fraud detection sees one consistent "person" instead of a request
from Germany followed by one from a US datacenter two seconds later. Covered
in depth in `LINKEDIN_PLAN.md` §6.1.

---

## 2. Browser automation

### Why we need a whole browser just to log in

Everything else in this connector talks to LinkedIn with plain HTTP (§3) — no
browser needed, because we're just replaying requests a browser *would* make.
Login is the one exception: LinkedIn's login page runs JavaScript that
fingerprints the browser and solves a proof-of-work challenge before the
password is even submitted. There's no way to fake that with a raw HTTP
request — you need something that actually *is* a browser, executing that
real JavaScript.

### Playwright

**Playwright** is a library that remote-controls a real browser (we use
Chromium) from Node code: open a page, find an element, type into it, click
it, read what's on screen — all the things you do by hand, scripted.

`browser.js`:
```js
const { chromium } = playwright();
browser = await chromium.launch({ headless: config.loginHeadless, args: STEALTH_ARGS });
```
- **`headless`** — `true` runs Chromium with no visible window (normal for a
  server); `false` opens a real window you can watch, which is how we
  diagnosed the "bot wall" bug earlier — turning headless off and *looking* at
  what LinkedIn actually served was faster than guessing from error strings.
- **Anti-detection (`STEALTH_ARGS` + `STEALTH_INIT`)** — a real, unscripted
  browser has quirks (like `navigator.webdriver` being `undefined`) that an
  automated one doesn't have by default (`navigator.webdriver === true`).
  LinkedIn checks for exactly that. We pass launch flags and inject a small
  script into every page (`context.addInitScript(STEALTH_INIT)`) that patches
  those tells before LinkedIn's own JS runs.

### Locators, and the bug they caused

`login.js`:
```js
const EMAIL_FIELD = (page) => page.locator('input[type="email"]:visible, input[autocomplete="username"]:visible');
```
- **`page.locator(selector)`** — Playwright's "find this element" query, using
  normal CSS selectors. Unlike `document.querySelector`, a locator doesn't
  grab an element *right now* — it re-finds it fresh every time you act on it
  (`.fill()`, `.click()`), which is what lets `.waitFor()` block until an
  element that doesn't exist *yet* finally appears.
- **`:visible`** — a Playwright-specific selector extension (not real CSS).
  This mattered for a real bug: LinkedIn's login page renders **two** copies
  of the email/password inputs in the DOM (one hidden, one shown), and a
  selector without `:visible` can lock onto the hidden one and wait forever
  for it to become interactable. Always match on what a human would actually
  see when scraping a real page, not just "an element that matches this CSS."

### Checkpoint detection = reading the page like a person would

```js
async _classifyCheckpoint() {
  const bodyText = (await this.page.locator("body").innerText({ timeout: 3000 })).toLowerCase();
  if (/quick security check|verify you.?re (a )?human/i.test(bodyText)) return "captcha";
  ...
}
```
There's no API telling us "this is a CAPTCHA." We read the rendered page text
and pattern-match on phrases LinkedIn shows a human — the same signal a person
would use.

### The concurrency gate — why not just launch as many as you want

```js
async function acquireSlot() {
  if (_active < config.loginMaxConcurrent) { _active++; return; }
  await new Promise((resolve) => _waiters.push(resolve));
  _active++;
}
```
Each Chromium instance is a real, heavy OS process (hundreds of MB of RAM). If
10 accounts try to log in at the same second, launching 10 browsers at once
could take the whole machine down. This is a **semaphore**: a counter capped
at `LOGIN_MAX_CONCURRENT`; anyone over the cap waits in a queue
(`_waiters`) until a slot frees up (`releaseSlot()` resolves the oldest
waiter). Same pattern as a DB connection pool — bound the expensive resource,
queue the rest.

---

## 3. Fetching data from LinkedIn

### No framework — just `fetch`, because that's all HTTP is

`voyager.js` uses `undici` (Node's own HTTP client, the same engine behind
`fetch` in modern Node) directly — no Axios, no auto-retry library, no ORM.
Talking to LinkedIn is *only* "send an HTTP request with the right headers,
read the JSON back":

```js
const res = await fetch(url, { method: "GET", headers: this.headers(), dispatcher: this.identity.dispatcher });
```
- **`dispatcher: this.identity.dispatcher`** — this is how undici routes a
  request through a proxy. A `ProxyAgent` (built in `identity.js`) is just an
  object that knows how to open the connection via the proxy server instead
  of directly; passing it as `dispatcher` is the one-line hook that makes
  *every* call for this account go out through that account's fixed IP.
- **Optional chaining (`?.`) and nullish coalescing (`??`)** everywhere in the
  response parsing (`me()`, `shapeEvent()`) — LinkedIn's internal API isn't
  documented and its response shape drifts. `data?.data?.miniProfile ??
  mini?.entityUrn ?? null` tries several possible field names in order and
  falls back to `null` instead of throwing if any link in that chain is
  missing. This is the *entire* defensive style of this file: assume every
  field might not be there, because it's someone else's private API, not a
  contract we control.

### The realtime stream — HTTP that never "finishes"

Normal HTTP: request, response, done. `realtime.js` opens a connection to
LinkedIn that stays open indefinitely and streams events as they happen
(**Server-Sent Events**, SSE — the same one-directional "server keeps talking"
idea as the SignalR doc, just LinkedIn's version of it, and something *we*
consume here instead of provide):

```js
for await (const chunk of res.body) {
  buf += chunk.toString("utf8");
  ...
}
```
- **`res.body` is a Node stream** — data arrives in unpredictable chunks, not
  all at once. `for await...of` is JavaScript's syntax for consuming an
  **async iterator** — "give me the next chunk whenever it shows up," pausing
  the loop between chunks instead of blocking the whole program.
- We buffer chunks until we see a blank line (`\n\n`, SSE's message
  separator), then parse one complete event out of the buffer — because a
  single chunk might cut a message in half.

---

## 4. Handling multiple accounts at once

### One process, a `Map` of everything

`sessionManager.js`:
```js
this.sessions = new Map();       // accountId -> Session (voyager client, scheduler, poll timer...)
this.pendingLogins = new Map();  // accountId -> LoginAttempt mid-checkpoint
```
A `Map` here is just a dictionary keyed by account id — same idea as a C#
`Dictionary<Guid, Session>`. Every account's live state (its Voyager HTTP
client, its rate-limit scheduler, its poll timer, its realtime stream) is one
entry. The whole connector is "for each key in this Map, do independent work,"
which is what lets 50 LinkedIn accounts run in one Node process without
stepping on each other — as long as nothing accidentally shares state that
should be per-account (see the race-condition bug below).

### The console mirrors this on the frontend

`wwwroot/index.html`'s `makeController(p, hooks)` keeps its own
`open: new Map()` — one entry per account **card** currently shown on screen,
each with its own `setInterval` poll timer. Opening a second account doesn't
touch the first one's timer or DOM — same "independent map entries" idea,
just in the browser instead of the connector process.

### The race condition this pattern makes easy to get wrong

Real bug from this session: clicking "Connect" twice quickly for the *same*
account let a second `/connect` call tear down the *first* call's still-live
browser mid-navigation (`sessionManager.js`):
```js
async start(accountId, credentials = {}) {
  if (this._connecting.has(accountId)) {
    throw conflict("a connect attempt is already in progress for this account — wait for it to finish");
  }
  this._connecting.add(accountId);
  try { return await this._start(accountId, credentials); }
  finally { this._connecting.delete(accountId); }
}
```
Two `async` calls for the *same* key can genuinely overlap in time — `await`
doesn't stop the *next* HTTP request from starting while the first is still
mid-flight. `_connecting` is a `Set` used as a lock: "is this key already
being worked on?" If yes, refuse immediately instead of racing. Multi-account
code needs this kind of per-key guard anywhere a slow operation (launching a
browser, calling an external API) can be triggered twice for the same key
before the first finishes.

---

## 5. Corner cases & edge cases

Most of this codebase's *volume* is edge-case handling, not "happy path"
logic. A few recurring patterns, each tied to a real bug hit this session:

### Timeouts on everything that waits

```js
await this.page.goto("https://www.linkedin.com/login", { timeout: 45000 });
...
.innerText({ timeout: 800 }).catch(() => "")
```
**Real bug:** `_errorText()` probed four CSS selectors for an error message.
None existed on LinkedIn's redesigned page. Playwright's default wait for a
missing element is **30 seconds** — four selectors back-to-back added up to
the exact 90+ second hang reported mid-session. The fix wasn't smarter logic,
it was giving each "does this maybe exist" check an explicit short timeout, so
"probably not there" fails fast instead of waiting the full default. Rule of
thumb: any time you `await` something that *might* never resolve (a selector
that might not exist, a proxy that might be unreachable), give it an explicit
timeout — the language won't do it for you.

### Fail clean, not with a stack trace

```js
try {
  dispatcher = url ? new ProxyAgent(url) : new Agent();
} catch (err) {
  const e = new Error(`invalid proxy URL (${redactProxyUrl(url)}): ${err.message}`);
  e.statusCode = 400;
  throw e;
}
```
**Real bug:** a placeholder proxy string (`http://user:pass@host:port` — the
word "port", not a number) crashed `new URL()` deep inside a library, and that
raw crash surfaced as an opaque `{"error":"internal error"}` three layers up
(connector → backend → console). The fix: catch it at the source, and throw
an error *with a message a human can act on* and a `statusCode` the HTTP layer
already knows how to turn into a proper response. An uncaught exception is a
500 with no useful information; a caught one is a 400 that tells you what to
fix.

### Dedupe / idempotency

Both connectors can redeliver the same event (a network retry, a reconnect
replaying recent history). Two independent guards catch it:
- **Connector-side**, a bounded `Set` of recently-seen ids
  (`session.seen.has(ev.eventUrn)`) — cheap, in-memory, "have I forwarded this
  exact event already?"
- **Database-side**, a unique index on `(AccountId, ProviderMessageId)` in EF
  Core — the real backstop, because the in-memory `Set` is wiped on every
  restart. If both somehow miss, inserting a duplicate throws a constraint
  violation the endpoint catches and treats as "already have this one,"
  instead of a 500.

Two layers because each is cheap insurance against the other's blind spot —
the `Set` avoids DB churn on the common case, the unique index is what
actually guarantees correctness.

### Never let one bad payload take down message ingestion

`WebhookIngestEndpoints.cs`:
```csharp
try { message = adapter.ParseIncoming(payload); }
catch (Exception ex)
{
    logger.LogError(ex, "Failed to parse inbound {Provider} payload: {Raw}", provider, payload.GetRawText());
    return Results.Ok(new { ignored = true, parseError = ex.Message });
}
```
One malformed message from a connector should never crash the whole ingest
pipeline for every other message. Catch broadly at the boundary, log the raw
payload (so you can debug it later — this is *exactly* how the LinkedIn
`threadId` regex bug got diagnosed from a log line), and return success
anyway so the connector doesn't retry-storm a message that will never parse.

### The debug ring buffer — instrumentation as a feature, not an afterthought

```js
_debug(entry) {
  this.debug.unshift({ at: new Date().toISOString(), ...entry });
  if (this.debug.length > 50) this.debug.pop();
}
```
A fixed-size buffer (50 entries, oldest dropped) of "what just happened,"
exposed over `GET /debug/events`. This is what let the real `threadId` bug get
fixed from a **pasted log line** instead of needing a live debugging session —
when you're integrating with someone else's undocumented system, cheap
always-on visibility into "what did we actually receive and what did we do
with it" pays for itself the first time something breaks in a way you didn't
anticipate (which, integrating with LinkedIn, is most times).

---

## Glossary

| Term | One-line meaning |
|---|---|
| **Hash** (PBKDF2) | One-way scramble of a password; can verify a guess, can't recover the original. |
| **Salt** | Random per-account bytes mixed into a hash so identical passwords don't produce identical hashes. |
| **Timing attack** | Guessing a secret by measuring how *long* a comparison takes, not just its result. |
| **Shared secret** | A password-like string two of *your own* services use to trust each other — not a user credential. |
| **Session cookie** | A `name=value` a server treats as proof you're already logged in; no exchange needed on our side. |
| **CSRF token** | A second value a server demands alongside a cookie, so another website can't reuse your browser's cookie silently. |
| **Playwright** | Library that remote-controls a real browser (open pages, click, type, read the DOM). |
| **Headless** | A browser running with no visible window. |
| **Locator** | Playwright's "find this element" query that re-resolves fresh each time, enabling `waitFor`. |
| **Semaphore** | A counter that caps how many things run at once, queueing the rest. |
| **`undici` / `fetch`** | Node's built-in HTTP client — no framework needed for plain request/response. |
| **`ProxyAgent` / dispatcher** | An object undici uses to route a request through a proxy server instead of directly. |
| **Optional chaining `?.`** | `a?.b` returns `undefined` instead of throwing if `a` is `null`/`undefined`. |
| **Nullish coalescing `??`** | `a ?? b` uses `b` only if `a` is `null`/`undefined` (unlike `\|\|`, which also replaces `0`/`""`). |
| **SSE (Server-Sent Events)** | An HTTP connection the server keeps open, streaming events over time instead of one response. |
| **Async iterator (`for await...of`)** | Loop syntax for consuming values that arrive over time (a stream), pausing between each. |
| **`Map`** | A key→value dictionary, same role as C#'s `Dictionary<TKey,TValue>`. |
| **Race condition** | Two things that can overlap in time causing an outcome different from either running alone. |
| **Idempotency / dedupe** | Getting the same request/event twice should have the same effect as getting it once. |
| **Ring buffer** | A fixed-size list that drops the oldest entry once full — bounded memory for "recent history." |
