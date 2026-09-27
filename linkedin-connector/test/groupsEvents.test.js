"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const {
  extractGroups,
  extractGroup,
  extractGroupPosts,
  extractEventIds,
  extractEvent,
  _takeRoundRobin,
  _urnTimestamp,
} = require("../src/sessionManager");

test("_urnTimestamp decodes a post urn's creation time and rejects non-ids", () => {
  // Checked live: LinkedIn showed this post as "2d •" on 2026-09-27.
  assert.equal(new Date(_urnTimestamp("urn:li:activity:7509086018990645248")).toISOString(), "2026-09-25T03:06:58.999Z");
  assert.equal(_urnTimestamp("urn:li:inAppPromotion:12527"), null);
  assert.equal(_urnTimestamp(null), null);
});

test("_takeRoundRobin walks the list n at a time and wraps", () => {
  const cursor = { g: 0 };
  assert.deepEqual(_takeRoundRobin([1, 2, 3, 4, 5], cursor, "g", 2), [1, 2]);
  assert.deepEqual(_takeRoundRobin([1, 2, 3, 4, 5], cursor, "g", 2), [3, 4]);
  assert.deepEqual(_takeRoundRobin([1, 2, 3, 4, 5], cursor, "g", 2), [5, 1]);
  assert.deepEqual(_takeRoundRobin([1, 2], cursor, "g", 5), [2, 1]); // list shrank: no repeats in one take
  assert.deepEqual(_takeRoundRobin([], cursor, "g", 2), []);
});

test("extractGroupPosts drops promotions (no creation time in their urn)", () => {
  const update = (urn) => ({ $type: "com.linkedin.voyager.dash.feed.Update", entityUrn: urn, metadata: { backendUrn: urn } });
  const out = extractGroupPosts({
    data: {
      data: {
        feedDashGroupsUpdatesByGroupsFeed: {
          "*elements": ["urn:li:activity:7509086018990645248", "urn:li:inAppPromotion:12527"],
        },
      },
    },
    included: [update("urn:li:activity:7509086018990645248"), update("urn:li:inAppPromotion:12527")],
  });
  assert.deepEqual(
    out.map((p) => p.providerPostUrn),
    ["urn:li:activity:7509086018990645248"],
  );
  assert.equal(new Date(out[0].publishedAt).toISOString(), "2026-09-25T03:06:58.999Z");
});

// Trimmed from a real captured voyagerGroupsDashGroups response.
const GROUPS_FIXTURE = {
  data: {
    data: {
      groupsDashGroupsByMember: {
        paging: { count: 10, start: 0, total: 22 },
        "*elements": ["urn:li:fsd_group:6610234"],
      },
    },
  },
  included: [
    {
      $type: "com.linkedin.voyager.dash.groups.Group",
      entityUrn: "urn:li:fsd_group:6610234",
      name: "Data Science",
      memberCount: 287029,
      publicVisibility: true,
      "*viewerGroupMembership": "urn:li:fsd_groupMembership:(6610234,ME)",
      logoResolutionResult: {
        vectorImage: {
          rootUrl: "https://media.licdn.com/logo/",
          artifacts: [
            { width: 24, fileIdentifyingUrlPathSegment: "24" },
            { width: 400, fileIdentifyingUrlPathSegment: "400" },
          ],
        },
      },
    },
    {
      $type: "com.linkedin.voyager.dash.groups.GroupMembership",
      entityUrn: "urn:li:fsd_groupMembership:(6610234,ME)",
      status: "MEMBER",
    },
  ],
};

test("extractGroups pulls total + groups with membership status and logo", () => {
  const out = extractGroups(GROUPS_FIXTURE);
  assert.equal(out.total, 22);
  assert.equal(out.groups.length, 1);
  assert.deepEqual(out.groups[0], {
    groupUrn: "urn:li:fsd_group:6610234",
    groupId: "6610234",
    name: "Data Science",
    memberCount: 287029,
    publicVisibility: true,
    logo: "https://media.licdn.com/logo/400",
    membershipStatus: "MEMBER",
  });
});

test("extractGroups tolerates an empty/unexpected response", () => {
  assert.deepEqual(extractGroups(null), { total: null, groups: [] });
});

// Trimmed from a real captured REST voyagerGroupsDashGroups/<urn> response (group is `data` itself).
test("extractGroup reads the REST shape where the group is data itself", () => {
  const out = extractGroup({
    data: {
      $type: "com.linkedin.voyager.dash.groups.Group",
      entityUrn: "urn:li:fsd_group:6610234",
      name: "Data Science",
      description: { text: "About data" },
      rules: "Be nice",
      postApprovalEnabled: true,
      createdAt: 1390381697000,
      logo: { vectorImage: null },
    },
    included: [],
  });
  assert.equal(out.groupId, "6610234");
  assert.equal(out.description, "About data");
  assert.equal(out.rules, "Be nice");
  assert.equal(out.createdAt, "2014-01-22T09:08:17.000Z");
  assert.equal(extractGroup({ data: {} }), null);
});

test("extractGroupPosts unwraps the GraphQL envelope and reuses extractPosts", () => {
  assert.deepEqual(extractGroupPosts({ data: { data: { feedDashGroupsUpdatesByGroupsFeed: { "*elements": [] } } } }), []);
  assert.deepEqual(extractGroupPosts(null), []);
});

test("extractEventIds finds deduped event urns anywhere in the payload", () => {
  const out = extractEventIds({
    included: [
      { entityUrn: "urn:li:fsd_professionalEvent:7498111491032772608" },
      { "*target": "urn:li:fsd_professionalEvent:7498111491032772608" },
      { entityUrn: "urn:li:fsd_professionalEvent:7418334023002779648" },
    ],
  });
  assert.deepEqual(
    out.map((e) => e.eventId),
    ["7498111491032772608", "7418334023002779648"],
  );
  assert.deepEqual(extractEventIds(null), []);
});

// Trimmed from a real captured voyagerEventsDashProfessionalEvents response.
test("extractEvent pulls time/venue/organizer/viewer status", () => {
  const urn = "urn:li:fsd_professionalEvent:7498111491032772608";
  const out = extractEvent({
    data: { data: { eventsDashProfessionalEventsByEventIdentifier: { "*elements": [urn] } } },
    included: [
      {
        $type: "com.linkedin.voyager.dash.events.ProfessionalEvent",
        entityUrn: urn,
        name: "Tech Showcase",
        description: { text: "Why attend?" },
        timeRange: { start: 1790614800000, end: 1790636400000 },
        timeZone: "AMERICA_CHICAGO",
        lifecycleState: "FUTURE",
        cancelled: false,
        venueDetails: "Museum",
        address: { line1: "222 SW Washington St, Peoria" },
        socialProof: { text: { text: "99 attendees" } },
        organizer: { organizingProfileUrn: null, "*organizingCompanyUrn": "urn:li:fsd_company:105191" },
        "*viewerStatus": "urn:li:fsd_scheduledContentViewerState:x",
      },
      { entityUrn: "urn:li:fsd_scheduledContentViewerState:x", scheduledContentViewerStatus: "NOT_INTERESTED" },
    ],
  });
  assert.equal(out.eventId, "7498111491032772608");
  assert.equal(out.name, "Tech Showcase");
  assert.equal(out.startAt, "2026-09-28T17:00:00.000Z");
  assert.equal(out.venue, "Museum");
  assert.equal(out.attendeeSummary, "99 attendees");
  assert.equal(out.organizerCompanyUrn, "urn:li:fsd_company:105191");
  assert.equal(out.viewerStatus, "NOT_INTERESTED");
  assert.equal(out.url, "https://www.linkedin.com/events/7498111491032772608/");
  assert.equal(extractEvent({}), null);
});
