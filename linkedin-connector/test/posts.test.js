"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractPosts } = require("../src/sessionManager");

test("extractPosts pulls id/text/author out of an elements array", () => {
  const data = {
    elements: [
      {
        entityUrn: "urn:li:fsd_update:1",
        actor: { name: { text: "Jane Doe" }, urn: "urn:li:fsd_profile:JANE" },
        commentary: { text: { text: "Excited to share this update!" } },
        permalink: "https://www.linkedin.com/feed/update/urn:li:fsd_update:1",
        createdAt: 1757000000000,
      },
    ],
  };
  const out = extractPosts(data);
  assert.equal(out.length, 1);
  assert.equal(out[0].providerPostUrn, "urn:li:fsd_update:1");
  assert.equal(out[0].authorName, "Jane Doe");
  assert.equal(out[0].text, "Excited to share this update!");
  assert.equal(out[0].url, "https://www.linkedin.com/feed/update/urn:li:fsd_update:1");
});

test("extractPosts skips elements with no id", () => {
  assert.deepEqual(extractPosts({ elements: [{ commentary: "no id here" }] }), []);
});

test("extractPosts tolerates an empty/unexpected response", () => {
  assert.deepEqual(extractPosts({}), []);
  assert.deepEqual(extractPosts(null), []);
});
