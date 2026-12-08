"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { parseRecipient, extractProfile, extractInvitations } = require("../src/outreach");
const { shapeEvent } = require("../src/sessionManager");

test("parseRecipient handles urns, ids, profile URLs and vanities", () => {
  assert.deepEqual(parseRecipient("urn:li:member:123"), { urn: "urn:li:fsd_profile:123" });
  assert.deepEqual(parseRecipient("ACoAABcdEfGhIjKl"), { urn: "urn:li:fsd_profile:ACoAABcdEfGhIjKl" });
  assert.deepEqual(parseRecipient("https://www.linkedin.com/in/jane-doe-1a2b/?trk=x"), { publicId: "jane-doe-1a2b" });
  assert.deepEqual(parseRecipient(" jane-doe "), { publicId: "jane-doe" });
  assert.equal(parseRecipient(""), null);
});

test("extractProfile reads a normalized profile, connection and open-profile flags", () => {
  const data = {
    data: { "*elements": ["urn:li:fsd_profile:ACoA1"] },
    included: [
      {
        $type: "com.linkedin.voyager.dash.identity.profile.Profile",
        entityUrn: "urn:li:fsd_profile:ACoA1",
        publicIdentifier: "jane",
        firstName: "Jane",
        lastName: "Doe",
        headline: "CTO",
        premium: true,
        memberRelationship: { memberRelationshipUnion: { noConnection: {} } },
      },
      { $type: "x.Settings", openProfile: true },
    ],
  };
  assert.deepEqual(extractProfile(data), {
    profileUrn: "urn:li:fsd_profile:ACoA1",
    publicId: "jane",
    name: "Jane Doe",
    headline: "CTO",
    premium: true,
    connected: false,
    openProfile: true,
  });
});

test("extractProfile leaves unknown flags null and finds nothing in junk", () => {
  const p = extractProfile({ included: [{ entityUrn: "urn:li:fsd_profile:B", firstName: "Bo" }] });
  assert.equal(p.connected, null);
  assert.equal(p.openProfile, null);
  assert.equal(p.premium, null);
  assert.equal(extractProfile({ included: [{ $type: "other" }] }), null);
});

test("extractInvitations reads inline elements[].invitation", () => {
  const out = extractInvitations({
    elements: [
      {
        invitation: {
          entityUrn: "urn:li:fs_relInvitation:6999",
          sharedSecret: "s3cret",
          message: "Loved your talk!",
          invitationType: "CONNECTION",
          sentTime: 1757000000000,
          fromMember: { entityUrn: "urn:li:fs_miniProfile:ACoA2", firstName: "Sam", lastName: "Lee", occupation: "PM", publicIdentifier: "samlee" },
        },
      },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].invitationId, "6999");
  assert.equal(out[0].sharedSecret, "s3cret");
  assert.equal(out[0].note, "Loved your talk!");
  assert.deepEqual(out[0].from, { profileUrn: "urn:li:fsd_profile:ACoA2", publicId: "samlee", name: "Sam Lee", headline: "PM" });
});

test("extractInvitations resolves *fromMember refs in a normalized payload", () => {
  const out = extractInvitations({
    included: [
      { $type: "com.linkedin.voyager.relationships.invitation.Invitation", entityUrn: "urn:li:fs_relInvitation:7", sharedSecret: "x", "*fromMember": "urn:li:fs_miniProfile:ACoA3" },
      { entityUrn: "urn:li:fs_miniProfile:ACoA3", firstName: "Ana", lastName: "Ruiz" },
    ],
  });
  assert.equal(out.length, 1);
  assert.equal(out[0].note, null);
  assert.equal(out[0].from.name, "Ana Ruiz");
  assert.equal(out[0].from.profileUrn, "urn:li:fsd_profile:ACoA3");
});

test("shapeEvent flags InMail by event subtype", () => {
  const base = { entityUrn: "urn:li:fs_event:(2-abc==,1)", eventContent: { attributedBody: { text: "hi" } } };
  assert.equal(shapeEvent({ ...base, subtype: "INMAIL" }, "2-abc==").isInMail, true);
  assert.equal(shapeEvent({ ...base, subtype: "MEMBER_TO_MEMBER" }, "2-abc==").isInMail, false);
});
