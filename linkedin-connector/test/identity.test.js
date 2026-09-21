"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const fs = require("fs");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "li-identity-"));
process.env.SESSIONS_DIR = tmp;
delete require.cache[require.resolve("../src/config")];

const { Identity, redactProxyUrl } = require("../src/identity");

test("setProxyUrl throws a clean 400 instead of an uncaught TypeError on a malformed URL", () => {
  const id = new Identity("acc-1", {});
  // The exact placeholder text from the console's Proxy URL field / docs
  // examples — pasting it verbatim (unedited) used to crash the connector
  // with a raw "Invalid URL" TypeError deep inside undici.
  assert.throws(
    () => id.setProxyUrl("http://user:pass@host:port"),
    (err) => err.statusCode === 400 && /invalid proxy URL/.test(err.message),
  );
});

test("constructing an Identity with a malformed stored proxyUrl fails cleanly too", () => {
  assert.throws(
    () => new Identity("acc-2", { proxyUrl: "http://user:pass@host:port" }),
    (err) => err.statusCode === 400,
  );
});

test("a valid proxy URL still works", () => {
  const id = new Identity("acc-3", {});
  id.setProxyUrl("http://user:pass@130.180.237.82:7025");
  assert.equal(id.proxyUrl, "http://user:pass@130.180.237.82:7025");
});

test("redactProxyUrl masks the password but keeps host/port visible", () => {
  const redacted = redactProxyUrl("http://ztlpzjfq:xwjj943p70xj@130.180.237.82:7025");
  assert.match(redacted, /130\.180\.237\.82:7025/);
  assert.doesNotMatch(redacted, /xwjj943p70xj/);
});

test("redactProxyUrl doesn't throw on garbage input", () => {
  assert.doesNotThrow(() => redactProxyUrl("http://user:pass@host:port"));
  assert.doesNotThrow(() => redactProxyUrl(null));
});
