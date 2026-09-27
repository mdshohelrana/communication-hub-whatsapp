"use strict";

const config = require("./config");

/**
 * Fire-and-forget-ish POST to the .NET backend with the shared secret header.
 * Logs and swallows errors so a backend blip never kills a session.
 */
async function postToBackend(path, body, logger) {
  const url = `${config.backendUrl}${path}`;
  try {
    const res = await fetch(url, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Connector-Secret": config.connectorSecret,
      },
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
  postToBackend("/api/internal/linkedin/status", { accountId, status, ...extra }, logger);

// `raw` is the normalized LinkedIn message shape the .NET LinkedInAdapter expects:
// { threadId, eventUrn, from, fromMe, subject?, body:{text}, attachments[], createdAt }
const forwardMessage = (accountId, raw, logger) =>
  postToBackend("/api/webhooks/linkedin", { accountId, raw }, logger);

// `notification` shape: { providerNotificationId, type?, text?, actorName?, actorUrn?, occurredAt }
const forwardNotification = (accountId, notification, logger) =>
  postToBackend("/api/webhooks/linkedin/notifications", { accountId, notification }, logger);

// `post` shape: the same normalized object extractPosts produces.
const forwardPost = (accountId, post, logger) =>
  postToBackend("/api/webhooks/linkedin/posts", { accountId, post }, logger);

// `comment` shape: one entry from extractComments.
const forwardPostComment = (accountId, postUrn, comment, logger) =>
  postToBackend("/api/webhooks/linkedin/posts/comments", { accountId, postUrn, comment }, logger);

// `reaction` shape: one entry from extractReactions.
const forwardPostReaction = (accountId, postUrn, reaction, logger) =>
  postToBackend("/api/webhooks/linkedin/posts/reactions", { accountId, postUrn, reaction }, logger);

// `repost` shape: one entry from extractReposts.
const forwardRepost = (accountId, postUrn, repost, logger) =>
  postToBackend("/api/webhooks/linkedin/posts/reposts", { accountId, postUrn, repost }, logger);

// One whole list from the follow poller — the backend needs the full list, not
// just what's new, to tell a first poll (stored silently) from a later one.
// kind: "newsletter"|"newsletter_issue"|"group"|"event"; parentId: seriesUrn for
// issues; each item: { id, title?, url?, data }.
const forwardFollowedItems = (accountId, kind, parentId, items, logger) =>
  postToBackend("/api/webhooks/linkedin/items", { accountId, kind, parentId, items }, logger);

// One group's latest posts (extractPosts shape), same full-list rule as above.
const forwardGroupPosts = (accountId, groupUrn, posts, logger) =>
  postToBackend("/api/webhooks/linkedin/groups/posts", { accountId, groupUrn, posts }, logger);

module.exports = {
  forwardFollowedItems,
  forwardGroupPosts,
  postToBackend,
  reportStatus,
  forwardMessage,
  forwardNotification,
  forwardPost,
  forwardPostComment,
  forwardPostReaction,
  forwardRepost,
};
