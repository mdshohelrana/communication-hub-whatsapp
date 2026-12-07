"use strict";

const config = require("./config");

/**
 * POST to the .NET backend with the shared secret header. Logs and swallows
 * errors so a backend blip never kills a session.
 */
async function postToBackend(path, body, logger) {
  const url = `${config.backendUrl}${path}`;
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
  } catch (err) {
    logger?.error({ url, err: err.message }, "failed to reach backend");
  }
}

const reportStatus = (accountId, status, extra, logger) =>
  postToBackend("/api/internal/tiktok/status", { accountId, status, ...extra }, logger);

// `raw` is what TikTokAdapter.ParseIncoming expects:
// { chatId, messageId, from, fromMe, text, createdAt }
const forwardMessage = (accountId, raw, logger) =>
  postToBackend("/api/webhooks/tiktok", { accountId, raw }, logger);

module.exports = { reportStatus, forwardMessage };
