"use strict";

const test = require("node:test");
const assert = require("node:assert/strict");
const { extractNewsletter, extractNewsletterIssues, extractNewsletters } = require("../src/sessionManager");

// Trimmed from a real captured voyagerPublishingDashContentSeries response.
const NEWSLETTER_FIXTURE = {
  included: [
    {
      $type: "com.linkedin.voyager.dash.publishing.ContentSeries",
      entityUrn: "urn:li:fsd_contentSeries:123",
      title: "Test Newsletter",
      description: "A newsletter about tests",
      issueCount: 6,
      author: { "*profileUrn": "urn:li:fsd_profile:AUTHOR" },
      shareableLink: "https://www.linkedin.com/newsletters/test-newsletter-123",
      logo: null,
      "*subscribeAction": "urn:li:fsd_subscribeAction:urn:li:fsd_contentSeries:123",
    },
    {
      $type: "com.linkedin.voyager.dash.publishing.SubscribeAction",
      entityUrn: "urn:li:fsd_subscribeAction:urn:li:fsd_contentSeries:123",
      subscribed: true,
      subscriberCount: 42,
    },
  ],
};

// Trimmed from a real captured voyagerFeedDashSeriesUpdates response.
const ISSUES_FIXTURE = {
  data: {
    data: {
      feedDashSeriesUpdatesByContentSeriesUrn: {
        "*elements": ["urn:li:fsd_update:(urn:li:linkedInArticle:1,NEWSLETTER,EMPTY,DEFAULT,false)"],
      },
    },
  },
  included: [
    {
      $type: "com.linkedin.voyager.dash.feed.Update",
      entityUrn: "urn:li:fsd_update:(urn:li:linkedInArticle:1,NEWSLETTER,EMPTY,DEFAULT,false)",
      metadata: { backendUrn: "urn:li:activity:1" },
      "*socialDetail": "urn:li:fsd_socialDetail:1",
      content: {
        articleComponent: {
          articleUrn: "urn:li:linkedInArticle:1",
          title: { text: "Issue One" },
          subtitle: { text: "Jane Doe" },
          navigationContext: { actionTarget: "https://www.linkedin.com/pulse/issue-one" },
          largeImage: null,
        },
      },
    },
    {
      $type: "com.linkedin.voyager.dash.social.SocialDetail",
      entityUrn: "urn:li:fsd_socialDetail:1",
      "*totalSocialActivityCounts": "urn:li:fsd_socialActivityCounts:1",
    },
    {
      $type: "com.linkedin.voyager.dash.feed.SocialActivityCounts",
      entityUrn: "urn:li:fsd_socialActivityCounts:1",
      numLikes: 10,
      numComments: 2,
      numShares: 0,
      reactionTypeCounts: [],
    },
  ],
};

test("extractNewsletter pulls title/subscribe state out of the ContentSeries + SubscribeAction pair", () => {
  const out = extractNewsletter(NEWSLETTER_FIXTURE);
  assert.equal(out.seriesUrn, "urn:li:fsd_contentSeries:123");
  assert.equal(out.title, "Test Newsletter");
  assert.equal(out.subscribed, true);
  assert.equal(out.subscriberCount, 42);
});

test("extractNewsletter returns null when no ContentSeries is present", () => {
  assert.equal(extractNewsletter({ included: [] }), null);
});

test("extractNewsletterIssues pulls title/author/counts out of the article-shaped Update", () => {
  const out = extractNewsletterIssues(ISSUES_FIXTURE);
  assert.equal(out.length, 1);
  assert.equal(out[0].providerPostUrn, "urn:li:activity:1");
  assert.equal(out[0].title, "Issue One");
  assert.equal(out[0].authorName, "Jane Doe");
  assert.equal(out[0].reactionCount, 10);
  assert.equal(out[0].commentCount, 2);
});

test("extractNewsletterIssues tolerates an empty/unexpected response", () => {
  assert.deepEqual(extractNewsletterIssues({}), []);
  assert.deepEqual(extractNewsletterIssues(null), []);
});

// Shaped like a real captured SDUI pagination payload: each newsletter's link
// appears several times, plus display-truncated copies.
test("extractNewsletters pulls deduped slug/seriesUrn out of the SDUI link text", () => {
  const text =
    '"href":"https://www.linkedin.com/newsletters/the-net-insider-6976623361984471040/"' +
    '"url":"https://www.linkedin.com/newsletters/the-net-insider-6976623361984471040"' +
    '"text":"linkedin.com/newsletters/the-net-insider-69766"' +
    '"href":"https://www.linkedin.com/newsletters/%E0%A6%AE%E0%A6%A8-7424152342251401216/"';
  const out = extractNewsletters(text);
  assert.equal(out.length, 2);
  assert.equal(out[0].seriesUrn, "urn:li:fsd_contentSeries:6976623361984471040");
  assert.equal(out[0].slug, "the-net-insider-6976623361984471040");
  assert.equal(out[0].subscribed, true);
  assert.equal(out[1].slug, "মন-7424152342251401216");
});

test("extractNewsletters tolerates an empty/unexpected response", () => {
  assert.deepEqual(extractNewsletters({}), []);
  assert.deepEqual(extractNewsletters(null), []);
});
