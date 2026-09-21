"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const os = require("os");
const fs = require("fs");
const path = require("path");

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "li-creds-"));
process.env.SESSIONS_DIR = tmp;
process.env.CREDENTIALS_KEY = "test-passphrase-not-for-real-use";
delete require.cache[require.resolve("../src/config")];
delete require.cache[require.resolve("../src/credentials")];

const credentials = require("../src/credentials");

test("save then load round-trips the password", () => {
  credentials.save("acc-1", "me@example.com", "s3cr3t-password");
  const loaded = credentials.load("acc-1");
  assert.deepEqual(loaded, { username: "me@example.com", password: "s3cr3t-password" });
});

test("stored file does not contain the plaintext password", () => {
  credentials.save("acc-2", "me@example.com", "findable-plaintext-marker");
  const raw = fs.readFileSync(path.join(tmp, "acc-2", "credentials.json"), "utf8");
  assert.doesNotMatch(raw, /findable-plaintext-marker/);
});

test("load returns null when nothing was saved", () => {
  assert.equal(credentials.load("never-saved"), null);
});

test("clear removes the saved credentials", () => {
  credentials.save("acc-3", "u", "p");
  credentials.clear("acc-3");
  assert.equal(credentials.load("acc-3"), null);
});

test("save throws a clear error when CREDENTIALS_KEY isn't set", () => {
  delete process.env.CREDENTIALS_KEY;
  delete require.cache[require.resolve("../src/config")];
  delete require.cache[require.resolve("../src/credentials")];
  const noKeyCreds = require("../src/credentials");
  assert.throws(() => noKeyCreds.save("acc-4", "u", "p"), /CREDENTIALS_KEY/);
  process.env.CREDENTIALS_KEY = "test-passphrase-not-for-real-use"; // restore for later tests in this file
});

test("load tolerates a rotated/wrong key instead of crashing", () => {
  delete require.cache[require.resolve("../src/config")];
  delete require.cache[require.resolve("../src/credentials")];
  let creds = require("../src/credentials");
  creds.save("acc-5", "u", "p");

  process.env.CREDENTIALS_KEY = "a-completely-different-key";
  delete require.cache[require.resolve("../src/config")];
  delete require.cache[require.resolve("../src/credentials")];
  creds = require("../src/credentials");
  assert.equal(creds.load("acc-5"), null); // wrong key -> treated as "nothing saved", not a crash
});
