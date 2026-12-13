"use strict";

const test = require("node:test");
const assert = require("node:assert");

process.env.TIKTOK_CLIENT_KEY = "ck";
process.env.TIKTOK_CLIENT_SECRET = "cs";
process.env.TIKTOK_REDIRECT_URI = "https://example.test/oauth/callback";
const oauth = require("../src/oauth");

test("oauth state is signed: round-trips, rejects tampering and expiry", () => {
  const id = "2b3adf62-8aae-448c-9d5f-ed5ff0108f16";
  const s = oauth.makeState(id, 1000);
  assert.equal(oauth.readState(s, 2000), id);
  assert.equal(oauth.readState(s, 1000 + 15 * 60_000 + 1), null); // expired
  assert.equal(oauth.readState(s.replace(id, "00000000-0000-0000-0000-000000000000"), 2000), null); // other account
  assert.equal(oauth.readState(s.slice(0, -1) + (s.endsWith("A") ? "B" : "A"), 2000), null); // bad signature
  for (const junk of [undefined, "", "abc", "a.b", 42]) assert.equal(oauth.readState(junk, 2000), null);
});
const { parseCookies, withIds, videoPageUrl, shapeComments, shapeWebProfile, shapeWebVideos } = require("../src/dm");

test("authorize url carries client key, scopes, redirect and state", () => {
  const u = new URL(oauth.authorizeUrl("st4te"));
  assert.equal(u.origin + u.pathname, "https://www.tiktok.com/v2/auth/authorize/");
  assert.equal(u.searchParams.get("client_key"), "ck");
  assert.equal(u.searchParams.get("response_type"), "code");
  assert.equal(u.searchParams.get("redirect_uri"), "https://example.test/oauth/callback");
  assert.equal(u.searchParams.get("state"), "st4te");
  assert.match(u.searchParams.get("scope"), /user\.info\.basic/);
});

test("tokens store absolute expiry and refresh a minute early", () => {
  const t = oauth.toStored({ access_token: "a", refresh_token: "r", open_id: "o", expires_in: 86400, refresh_expires_in: 31536000 }, 1000);
  assert.equal(t.expires_at, 1000 + 86400 * 1000);
  assert.equal(oauth.needsRefresh(t, t.expires_at - 120_000), false);
  assert.equal(oauth.needsRefresh(t, t.expires_at - 30_000), true);
});

test("cookies parse from a header or a bare sessionid", () => {
  const c = parseCookies({ cookieHeader: "sessionid=abc; tt_csrf_token=x=y" });
  assert.deepEqual(c.map((x) => [x.name, x.value]), [["sessionid", "abc"], ["tt_csrf_token", "x=y"]]);
  assert.equal(c[0].domain, ".tiktok.com");
  assert.deepEqual(parseCookies({ sessionid: "s" }).map((x) => x.value), ["s"]);
  assert.equal(parseCookies({}).length, 0);
});

test("message ids are stable and tell repeated texts apart", () => {
  const msgs = [{ fromMe: false, text: "hi" }, { fromMe: false, text: "hi" }, { fromMe: true, text: "hi" }];
  const a = withIds("bob", msgs);
  const b = withIds("bob", msgs);
  assert.deepEqual(a.map((m) => m.id), b.map((m) => m.id));
  assert.equal(new Set(a.map((m) => m.id)).size, 3);
  assert.notEqual(withIds("alice", msgs)[0].id, a[0].id);
  // TikTok's own message id wins when the DOM has it.
  assert.equal(withIds("bob", [{ mid: "7716815840800540167", fromMe: false, text: "hi" }])[0].id, "7716815840800540167");
});

test("photo post body: PULL_FROM_URL photo carousel, validated", () => {
  const b = oauth.photoPostBody({ imageUrls: ["https://d.test/1.jpg", "https://d.test/2.jpg"], title: "t", coverIndex: 1 });
  assert.equal(b.media_type, "PHOTO");
  assert.equal(b.post_mode, "DIRECT_POST");
  assert.deepEqual(b.source_info, { source: "PULL_FROM_URL", photo_cover_index: 1, photo_images: ["https://d.test/1.jpg", "https://d.test/2.jpg"] });
  assert.equal(b.post_info.privacy_level, "SELF_ONLY");
  assert.throws(() => oauth.photoPostBody({ imageUrls: [] }), /1–35/);
  assert.throws(() => oauth.photoPostBody({ imageUrls: Array(36).fill("x") }), /1–35/);
  assert.throws(() => oauth.photoPostBody({ imageUrls: ["a"], coverIndex: 1 }), /coverIndex/);
});

test("video page url: own id, tiktok.com URL, nothing else", () => {
  assert.equal(videoPageUrl("7300000000000000001", "me_user"), "https://www.tiktok.com/@me_user/video/7300000000000000001");
  assert.equal(videoPageUrl("https://www.tiktok.com/@x/video/1"), "https://www.tiktok.com/@x/video/1");
  assert.equal(videoPageUrl("https://vm.tiktok.com/ZM123/"), "https://vm.tiktok.com/ZM123/");
  for (const bad of ["https://evil.test/@x/video/1", "https://tiktok.com.evil.test/", "http://www.tiktok.com/@x/video/1", "javascript:alert(1)", ""])
    assert.throws(() => videoPageUrl(bad, "me"), /tiktok\.com video URL/, bad);
});

test("comments shape from the web app's comment/list JSON", () => {
  const out = shapeComments({
    comments: [{ cid: "73", text: "nice", create_time: 1700000000, digg_count: 4, reply_comment_total: 2, user: { unique_id: "bob", nickname: "Bob" } }],
    total: 9, has_more: 1,
  });
  assert.deepEqual(out, {
    comments: [{ id: "73", text: "nice", createdAt: 1700000000000, likeCount: 4, replyCount: 2, author: { username: "bob", nickname: "Bob" } }],
    total: 9, hasMore: true,
  });
  assert.deepEqual(shapeComments({}), { comments: [], total: null, hasMore: false });
});

test("web profile maps rehydration userInfo onto Display API field names", () => {
  const p = shapeWebProfile({
    user: { uniqueId: "me_user", nickname: "Me", avatarLarger: "https://p.test/a.jpg", signature: "bio", verified: true },
    stats: { followerCount: 10, followingCount: 2, heartCount: 99, videoCount: 3 },
  });
  assert.equal(p.source, "web");
  assert.deepEqual(
    [p.user.username, p.user.display_name, p.user.avatar_url, p.user.bio_description, p.user.is_verified, p.user.follower_count, p.user.likes_count, p.user.video_count],
    ["me_user", "Me", "https://p.test/a.jpg", "bio", true, 10, 99, 3]);
});

test("web videos: counts, urls, and photo posts", () => {
  const out = shapeWebVideos({
    itemList: [
      { id: "1", desc: "clip", createTime: 1700000000, video: { duration: 12, cover: "c.jpg", playAddr: "play", downloadAddr: "dl" },
        stats: { diggCount: 5, commentCount: 2, shareCount: 1, playCount: 100 } },
      { id: "2", desc: "pics", imagePost: { images: [{ imageURL: { urlList: ["i1.jpg"] } }, { imageURL: { urlList: ["i2.jpg"] } }] },
        statsV2: { diggCount: "7", commentCount: "0", shareCount: "3", playCount: "50" } },
    ],
    cursor: "123", hasMore: true,
  }, "me_user");
  const [v, ph] = out.videos;
  assert.deepEqual([v.media_type, v.like_count, v.comment_count, v.share_count, v.view_count, v.play_url, v.share_url],
    ["VIDEO", 5, 2, 1, 100, "play", "https://www.tiktok.com/@me_user/video/1"]);
  assert.deepEqual([ph.media_type, ph.images, ph.like_count, ph.share_count, ph.share_url],
    ["PHOTO", ["i1.jpg", "i2.jpg"], 7, 3, "https://www.tiktok.com/@me_user/photo/2"]);
  assert.equal(out.has_more, true);
  assert.deepEqual(shapeWebVideos({}, "x").videos, []);
});

const captures = require("../src/captures");

test("videoIdOf takes an id or a video/photo URL, rejects anything else", () => {
  assert.equal(captures.videoIdOf("7717182749626420501"), "7717182749626420501");
  assert.equal(captures.videoIdOf("https://www.tiktok.com/@shahadat1757/video/7717182749626420501?lang=en"), "7717182749626420501");
  assert.equal(captures.videoIdOf("https://www.tiktok.com/@a.b/photo/123"), "123");
  assert.equal(captures.videoIdOf("https://evil.test/@a/video/123"), null);
  assert.equal(captures.videoIdOf("../etc"), null);
});

test("cleanCapture shapes comments like the live list and validates input", () => {
  const c = captures.cleanCapture({
    video: "https://www.tiktok.com/@me/video/42",
    comments: [{ username: "ann", nickname: " Ann ", text: " hi ", likeCount: 3, replyCount: 1, timeText: "2d ago" }, { text: 5, likeCount: -1 }],
  }, 1000);
  assert.deepStrictEqual(c.comments[0], {
    id: null, text: "hi", createdAt: null, timeText: "2d ago", likeCount: 3, replyCount: 1, author: { username: "ann", nickname: "Ann" },
  });
  assert.deepStrictEqual(c.comments[1], {
    id: null, text: "", createdAt: null, timeText: null, likeCount: null, replyCount: null, author: { username: null, nickname: null },
  });
  assert.equal(c.videoId, "42");
  assert.equal(c.source, "browser-capture");
  assert.equal(c.capturedAt, 1000);
  assert.throws(() => captures.cleanCapture({ video: "nope", comments: [] }), { statusCode: 400 });
  assert.throws(() => captures.cleanCapture({ video: "42" }), { statusCode: 400 });
});
