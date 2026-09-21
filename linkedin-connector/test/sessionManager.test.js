"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { threadIdFromUrn, shapeEvent } = require("../src/sessionManager");

// Ground truth captured from a real connected LinkedIn account (see chat log,
// 2026-09-15): threadIdFromUrn used to require a literal "conversation:" token
// that this real shape never has, so every real event's threadId came back
// null and got silently dropped downstream as content-less.
const REAL_EVENT_URN =
  "urn:li:fs_event:(2-NzEyZmNiZjAtZDZhMi00YzhkLTg1YWEtMDQ3Mjc1ZTFjNTcxXzAxMA==," +
  "2-MTc4OTQ1MTU0MTU4MWI0NTU3NC0xMDAmNzEyZmNiZjAtZDZhMi00YzhkLTg1YWEtMDQ3Mjc1ZTFjNTcxXzAxMA==)";

test("threadIdFromUrn extracts the first tuple arg from a real fs_event URN", () => {
  assert.equal(threadIdFromUrn(REAL_EVENT_URN), "2-NzEyZmNiZjAtZDZhMi00YzhkLTg1YWEtMDQ3Mjc1ZTFjNTcxXzAxMA==");
});

test("threadIdFromUrn still handles the older conversation: shape", () => {
  const urn = "urn:li:msg_event:(urn:li:msg_conversation:(urn:li:fsd_profile:X,2-AbCdEf==),123)";
  assert.equal(threadIdFromUrn(urn), "2-AbCdEf==");
});

test("threadIdFromUrn returns null for an unrelated URN", () => {
  assert.equal(threadIdFromUrn("urn:li:fsd_profile:ACoAAB123"), null);
  assert.equal(threadIdFromUrn(null), null);
});

test("shapeEvent recognizes an fs_event-shaped realtime element (not just msg_event)", () => {
  const el = {
    entityUrn: REAL_EVENT_URN,
    eventContent: { "com.linkedin.voyager.messaging.event.MessageEvent": { attributedBody: { text: "hey" } } },
  };
  const shaped = shapeEvent(el, null);
  assert.ok(shaped);
  assert.equal(shaped.threadId, "2-NzEyZmNiZjAtZDZhMi00YzhkLTg1YWEtMDQ3Mjc1ZTFjNTcxXzAxMA==");
  assert.equal(shaped.text, "hey");
});
