"use strict";

const fs = require("fs");
const path = require("path");
const crypto = require("crypto");
const config = require("./config");

/**
 * Encrypted-at-rest storage for a LinkedIn username/password, so a dead
 * session (cookie expired, logged out) can be silently re-logged-in on the
 * next /connect call instead of the customer re-entering credentials.
 *
 * AES-256-GCM. The key comes from CREDENTIALS_KEY (any-length passphrase,
 * hashed to 32 bytes) — set it in .env, never commit it. Without that env var
 * set, save()/load() throw a clear error rather than silently storing
 * plaintext or silently doing nothing.
 */

function file(accountId) {
  return path.join(config.sessionsDir, accountId, "credentials.json");
}

function key() {
  if (!config.credentialsKey) {
    const e = new Error("saving/reusing a LinkedIn password needs CREDENTIALS_KEY set in the connector's .env");
    e.statusCode = 500;
    throw e;
  }
  return crypto.createHash("sha256").update(config.credentialsKey).digest();
}

function save(accountId, username, password) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", key(), iv);
  const enc = Buffer.concat([cipher.update(password, "utf8"), cipher.final()]);
  const dir = path.join(config.sessionsDir, accountId);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    file(accountId),
    JSON.stringify({
      username,
      iv: iv.toString("base64"),
      tag: cipher.getAuthTag().toString("base64"),
      data: enc.toString("base64"),
    }),
  );
}

/** @returns {{username: string, password: string} | null} */
function load(accountId) {
  let stored;
  try {
    stored = JSON.parse(fs.readFileSync(file(accountId), "utf8"));
  } catch {
    return null;
  }
  try {
    const decipher = crypto.createDecipheriv("aes-256-gcm", key(), Buffer.from(stored.iv, "base64"));
    decipher.setAuthTag(Buffer.from(stored.tag, "base64"));
    const dec = Buffer.concat([decipher.update(Buffer.from(stored.data, "base64")), decipher.final()]);
    return { username: stored.username, password: dec.toString("utf8") };
  } catch {
    return null; // wrong/rotated CREDENTIALS_KEY — treat as "no saved credentials", don't crash
  }
}

function clear(accountId) {
  try {
    fs.rmSync(file(accountId), { force: true });
  } catch {
    /* ignore */
  }
}

module.exports = { save, load, clear };
