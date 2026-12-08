"use strict";

const test = require("node:test");
const assert = require("node:assert");

process.env.TIKTOK_CLIENT_KEY = "ck";
process.env.TIKTOK_REDIRECT_URI = "https://example.test/oauth/callback";
const oauth = require("../src/oauth");
const { parseCookies, withIds } = require("../src/dm");

test("authorize url carries client key, scopes, redirect and state", () => {
  const u = new URL(oauth.authorizeUrl("st4te"));
  assert.equal(u.origin + u.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(u.searchParams.get("client_key"), "ck");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("redirect_uri"), "https://example.test/oauth/callback");
  assert.equal(u.searchParams.get("state"), "st4te");
  assert.match(u.searchParams.get("scope"), /user\.info\.basic/);
});

test("tokens store absolute expiry and refresh a minute early", () => {
  const t = oauth.toStored({ access_token: "a", refresh_token: "r", open_id: "o", expires_in: 86400, refresh_expires_in: 31536000 }, 1000);
  assert.equal(t.expires_at, 1000 + 86400 * 1000);
  assert.equal(oauth.needsRefresh(t, t.expires_at - 120_000), false);
  assert.equal(oauth.needsRefresh(t, t.expires_at - 30_000), true);
});

test("cookies parse from a header or a bare sessionid", () => {
  const c = parseCookies({ cookieHeader: "sessionid=abc; tt_csrf_token=x=y" });
  assert.deepEqual(c.map((x) => [x.name, x.value]), [["sessionid", "abc"], ["tt_csrf_token", "x=y"]]);
  assert.equal(c[0].domain, ".tiktok.com");
  assert.deepEqual(parseCookies({ sessionid: "s" }).map((x) => x.value), ["s"]);
  assert.equal(parseCookies({}).length, 0);
});

test("message ids are stable and tell repeated texts apart", () => {
  const msgs = [{ fromMe: false, text: "hi" }, { fromMe: false, text: "hi" }, { fromMe: true, text: "hi" }];
  const a = withIds("bob", msgs);
  const b = withIds("bob", msgs);
  assert.deepEqual(a.map((m) => m.id), b.map((m) => m.id));
  assert.equal(new Set(a.map((m) => m.id)).size, 3);
  assert.notEqual(withIds("alice", msgs)[0].id, a[0].id);
});
