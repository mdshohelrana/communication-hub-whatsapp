"use strict";

const config = require("./config");

/**
 * POST to the .NET backend with the shared secret header. Logs and swallows
 * errors so a backend blip never kills a session.
 */
// ponytail: ~1 min of retries when the backend is down (e.g. still booting); a longer outage still drops the event.
const RETRY_DELAYS_MS = [2000, 5000, 10000, 20000, 30000];

async function postToBackend(path, body, logger) {
  const url = `${config.backendUrl}${path}`;
  for (let attempt = 0; ; attempt++) {
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "X-Connector-Secret": config.connectorSecret },
        body: JSON.stringify(body),
      });
      if (!res.ok) {
        const text = await res.text().catch(() => "");
        logger?.warn({ url, status: res.status, text }, "backend rejected event");
      }
      return;
    } catch (err) {
      // Only network failures retry; a backend that answers (even with an error) is not retried.
      if (attempt >= RETRY_DELAYS_MS.length) return logger?.error({ url, err: err.message }, "failed to reach backend, giving up");
      logger?.warn({ url, err: err.message, retryInMs: RETRY_DELAYS_MS[attempt] }, "backend unreachable, retrying");
      await new Promise((r) => setTimeout(r, RETRY_DELAYS_MS[attempt]));
    }
  }
}

const reportStatus = (accountId, status, extra, logger) =>
  postToBackend("/api/internal/tiktok/status", { accountId, status, ...extra }, logger);

// `raw` is what TikTokAdapter.ParseIncoming expects:
// { chatId, messageId, from, fromMe, text, createdAt }
const forwardMessage = (accountId, raw, logger) =>
  postToBackend("/api/webhooks/tiktok", { accountId, raw }, logger);

module.exports = { reportStatus, forwardMessage };
