"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractNotifications } = require("../src/sessionManager");

test("extractNotifications pulls id/text/actor out of an elements array", () => {
  const data = {
    elements: [
      {
        entityUrn: "urn:li:fsd_notification:1",
        notificationType: "REACTION",
        headline: { text: "Jane liked your post" },
        actorName: "Jane Doe",
        actorUrn: "urn:li:fsd_profile:JANE",
        publishedAt: 1757000000000,
      },
    ],
  };
  const out = extractNotifications(data);
  assert.equal(out.length, 1);
  assert.equal(out[0].providerNotificationId, "urn:li:fsd_notification:1");
  assert.equal(out[0].text, "Jane liked your post");
  assert.equal(out[0].actorName, "Jane Doe");
});

test("extractNotifications skips elements with no id", () => {
  assert.deepEqual(extractNotifications({ elements: [{ headline: "no id here" }] }), []);
});

test("extractNotifications tolerates a completely empty/unexpected response", () => {
  assert.deepEqual(extractNotifications({}), []);
  assert.deepEqual(extractNotifications(null), []);
});
