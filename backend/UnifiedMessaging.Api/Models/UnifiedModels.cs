using System.Text.Json.Serialization;
using Microsoft.EntityFrameworkCore;

namespace UnifiedMessaging.Api.Models;

/// <summary>
/// A customer of this API (one API key = one client). The tenant boundary:
/// every UnifiedAccount belongs to exactly one Client, and X-Api-Key scopes
/// every /api/accounts call to that client's own accounts.
/// </summary>
public class Client
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public string Name { get; set; } = default!;

    /// <summary>SHA-256 digest of the API key. Never serialized. API keys are
    /// high-entropy random tokens (not user-chosen passwords), so a plain
    /// digest + unique index is enough for lookup; no per-key salt needed.</summary>
    [JsonIgnore] public string ApiKeyHash { get; set; } = default!;

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// A single connected inbox on some provider (one WhatsApp number, one Gmail
/// mailbox, one LinkedIn profile, ...). Every adapter maps into this shape.
/// </summary>
public class UnifiedAccount
{
    public Guid Id { get; set; } = Guid.NewGuid();

    /// <summary>Owning client (tenant boundary) — set at creation from the caller's API key.</summary>
    public Guid ClientId { get; set; }

    /// <summary>"whatsapp", "telegram", "gmail", "linkedin", ...</summary>
    public string Provider { get; set; } = default!;

    /// <summary>
    /// The account identifier as the provider knows it. For WhatsApp this is the
    /// phone JID once connected (e.g. "34123456789@s.whatsapp.net").
    /// </summary>
    public string? ExternalAccountId { get; set; }

    /// <summary>Human label shown to the customer ("Support line", "Sales").</summary>
    public string? DisplayName { get; set; }

    /// <summary>
    /// Last proxy URL used to connect (LinkedIn only). Persisted so the console
    /// can prefill/edit it instead of asking the customer to remember it.
    /// </summary>
    public string? ProxyUrl { get; set; }

    /// <summary>"pending", "waiting_for_scan", "connected", "disconnected", "needs_reauth".</summary>
    public string Status { get; set; } = AccountStatus.Pending;

    /// <summary>PBKDF2 hash of the account password. Never serialized.</summary>
    [JsonIgnore] public string PasswordHash { get; set; } = default!;

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;

    [JsonIgnore] public List<UnifiedMessage> Messages { get; set; } = new();
    [JsonIgnore] public List<WebhookSubscription> WebhookSubscriptions { get; set; } = new();
}

public static class AccountStatus
{
    public const string Pending = "pending";
    public const string WaitingForScan = "waiting_for_scan";
    /// <summary>Connect flow needs credentials submitted (LinkedIn: session cookie + proxy).</summary>
    public const string WaitingForCredentials = "waiting_for_credentials";
    public const string Connected = "connected";
    public const string Disconnected = "disconnected";
    public const string NeedsReauth = "needs_reauth";
}

public static class MessageDirection
{
    public const string Inbound = "inbound";
    public const string Outbound = "outbound";
}

public class UnifiedMessage
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;

    /// <summary>Conversation/thread id (WhatsApp: the remote JID).</summary>
    public string ChatId { get; set; } = default!;

    /// <summary>Who sent it, provider-native id.</summary>
    public string SenderId { get; set; } = default!;

    /// <summary>The provider's own message id, used for idempotency / dedupe.</summary>
    public string? ProviderMessageId { get; set; }

    public string? Text { get; set; }

    public List<UnifiedAttachment> Attachments { get; set; } = new();

    /// <summary>"inbound" / "outbound".</summary>
    public string Direction { get; set; } = default!;

    public DateTime Timestamp { get; set; } = DateTime.UtcNow;

    // ---- Reply / quote ----
    /// <summary>Provider id of the message this one replies to (null if not a reply).</summary>
    public string? ReplyToMessageId { get; set; }
    /// <summary>Short preview of the quoted message.</summary>
    public string? ReplyToText { get; set; }
    /// <summary>Sender of the quoted message.</summary>
    public string? ReplyToSenderId { get; set; }

    // ---- Mentions ----
    /// <summary>JIDs mentioned in this message.</summary>
    public List<string> Mentions { get; set; } = new();

    // ---- Poll (when this message IS a poll) ----
    public string? PollName { get; set; }
    public List<string> PollOptions { get; set; } = new();

    // ---- LinkedIn InMail / Open Profile ----
    /// <summary>Message subject (LinkedIn InMail / Open Profile messages carry one).</summary>
    public string? Subject { get; set; }
    /// <summary>True for a LinkedIn InMail (incl. Open Profile, sponsored, InMail replies).</summary>
    public bool IsInMail { get; set; }

    /// <summary>Untouched provider payload, kept for debugging / replay.</summary>
    public string? RawJson { get; set; }
}

public class UnifiedAttachment
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid MessageId { get; set; }

    /// <summary>"image", "video", "audio", "document", "sticker".</summary>
    public string Type { get; set; } = default!;
    public string? Url { get; set; }
    public string? MimeType { get; set; }
    public string? FileName { get; set; }
    public long? SizeBytes { get; set; }
}

public class WebhookSubscription
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string CallbackUrl { get; set; } = default!;

    /// <summary>Shared secret used to HMAC-sign each delivery.</summary>
    public string Secret { get; set; } = default!;

    public bool IsActive { get; set; } = true;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// One attempt log / dead-letter record for a webhook delivery to a customer.
/// </summary>
public class WebhookDelivery
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid SubscriptionId { get; set; }
    public Guid? MessageId { get; set; }

    public string EventType { get; set; } = default!;
    public string Payload { get; set; } = default!;

    /// <summary>"pending", "delivered", "failed" (exhausted retries -> dead letter).</summary>
    public string Status { get; set; } = "pending";

    public int Attempts { get; set; }
    public int? LastStatusCode { get; set; }
    public string? LastError { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
    public DateTime? DeliveredAt { get; set; }
    public DateTime? NextRetryAt { get; set; }
}

/// <summary>
/// A chat/thread the account is in. One row per (account, chatId), kept fresh as
/// messages flow so customers get an inbox view without scanning all messages.
/// </summary>
public class Conversation
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;
    public string ChatId { get; set; } = default!;

    public bool IsGroup { get; set; }
    /// <summary>Group subject, or contact push-name for 1:1 (best effort).</summary>
    public string? Name { get; set; }

    public DateTime? LastMessageAt { get; set; }
    public string? LastMessagePreview { get; set; }
    public string? LastMessageDirection { get; set; }
    public int UnreadCount { get; set; }

    public DateTime UpdatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// A LinkedIn notification synced in from the connector (connection requests,
/// someone reacted/commented on your post, etc). Read-only data — we never
/// generate these, only ingest and dedupe them. Provider-agnostic shape in
/// case another provider grows a notifications feed later.
/// </summary>
public class UnifiedNotification
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;

    /// <summary>The provider's own notification id, used for idempotency / dedupe.</summary>
    public string ProviderNotificationId { get; set; } = default!;

    /// <summary>Provider-specific category, e.g. "reaction", "comment", "connection_request".</summary>
    public string? Type { get; set; }
    public string? Text { get; set; }
    public string? ActorName { get; set; }
    public string? ActorUrn { get; set; }

    public DateTime OccurredAt { get; set; } = DateTime.UtcNow;
    public bool Read { get; set; }

    /// <summary>Untouched provider payload, kept for debugging / replay.</summary>
    public string? RawJson { get; set; }
}

/// <summary>
/// A LinkedIn feed post synced in read-only, either from the account's own
/// home feed or from a specific member's profile. Fetched on demand (not
/// auto-polled like notifications), deduped by <see cref="ProviderPostUrn"/>.
/// </summary>
public class UnifiedPost
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;

    /// <summary>The provider's own post id/URN, used for idempotency / dedupe.</summary>
    public string ProviderPostUrn { get; set; } = default!;

    public string? AuthorName { get; set; }
    public string? AuthorUrn { get; set; }
    public string? Text { get; set; }
    /// <summary>Web URL to view the post, when the provider gives us one.</summary>
    public string? Url { get; set; }

    public DateTime PublishedAt { get; set; } = DateTime.UtcNow;

    public List<string> Images { get; set; } = new();
    public List<string> Videos { get; set; } = new();
    public int? ReactionCount { get; set; }
    public int? CommentCount { get; set; }
    /// <summary>Needed to fetch this post's comments — a different, more compound urn than ProviderPostUrn.</summary>
    public string? SocialDetailUrn { get; set; }
    /// <summary>Same value, pre-encoded — copy-paste ready for the comments endpoint's query string.</summary>
    public string? SocialDetailUrnEncoded { get; set; }
    /// <summary>Pass this — not ProviderPostUrn — when calling reactions/reposts endpoints.</summary>
    public string? ShareUrn { get; set; }

    public bool IsRepost { get; set; }
    /// <summary>The reposter's own added text — only set when <see cref="IsRepost"/>.</summary>
    public string? QuoteText { get; set; }
    /// <summary>Provider URN of the original post, when this is a repost.</summary>
    public string? RepostedPostUrn { get; set; }

    public string? ArticleTitle { get; set; }
    public string? ArticleUrl { get; set; }

    public string? DocumentTitle { get; set; }
    public string? DocumentUrl { get; set; }
    public int? DocumentPageCount { get; set; }

    /// <summary>Set when this is a post in a LinkedIn group ("urn:li:fsd_group:...").</summary>
    public string? GroupUrn { get; set; }

    /// <summary>Untouched provider payload (includes the full reposted post, reaction
    /// breakdown, article image, etc. not otherwise flattened above).</summary>
    public string? RawJson { get; set; }
}

/// <summary>
/// A log of an engagement action (react/comment) taken through our API against
/// a provider's post — not a "message", so it doesn't belong in
/// <see cref="UnifiedMessage"/>. One row per action attempted.
/// </summary>
public class PostEngagement
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;
    public string PostUrn { get; set; } = default!;

    /// <summary>"react" | "unreact" | "comment".</summary>
    public string ActionType { get; set; } = default!;

    /// <summary>Set for ActionType "react" — e.g. "LIKE", "PRAISE".</summary>
    public string? ReactionType { get; set; }
    /// <summary>Set for ActionType "comment".</summary>
    public string? CommentText { get; set; }

    /// <summary>The id LinkedIn assigned the resulting reaction/comment, if it returned one.</summary>
    public string? ProviderActionId { get; set; }

    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// A comment someone else left on one of the account's own posts, detected by
/// the connector's poller — the inbound counterpart to <see cref="PostEngagement"/>
/// (which logs actions *we* took). Store-then-webhook, same as UnifiedMessage.
/// </summary>
public class UnifiedComment
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;
    public string PostUrn { get; set; } = default!;

    /// <summary>The provider's own comment id/URN, used for idempotency / dedupe.</summary>
    public string ProviderCommentId { get; set; } = default!;

    public string? Text { get; set; }
    public string? AuthorName { get; set; }
    public string? AuthorUrn { get; set; }

    public DateTime OccurredAt { get; set; } = DateTime.UtcNow;
    public string? RawJson { get; set; }
}

/// <summary>A reaction someone else left on one of the account's own posts, detected
/// by the connector's poller.</summary>
public class PostReaction
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;
    public string PostUrn { get; set; } = default!;
    public string ReactorProfileUrn { get; set; } = default!;

    /// <summary>LinkedIn's raw numeric reaction-type code — see ConnectorReaction for the caveat.</summary>
    public int ReactionTypeCode { get; set; }

    public DateTime DetectedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>A repost of one of the account's own posts, detected by the connector's poller.</summary>
public class PostRepost
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;
    public string PostUrn { get; set; } = default!;
    public string ReposterProfileUrn { get; set; } = default!;

    public string? ReposterName { get; set; }
    public string? QuoteText { get; set; }

    public DateTime DetectedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// Something the account follows, or something one of those published, detected
/// by the connector's follow poller: a newsletter subscription, a newsletter
/// issue, a group joined, or an event. (Group posts are <see cref="UnifiedPost"/>
/// rows with a GroupUrn instead, so they keep the full post fields.)
/// </summary>
public class FollowedItem
{
    public Guid Id { get; set; } = Guid.NewGuid();

    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }

    public string Provider { get; set; } = default!;

    /// <summary>"newsletter", "newsletter_issue", "group" or "event".</summary>
    public string Kind { get; set; } = default!;

    /// <summary>The provider's own id/URN for the item, used for dedupe.</summary>
    public string ProviderItemId { get; set; } = default!;

    /// <summary>For a newsletter_issue, the newsletter's seriesUrn.</summary>
    public string? ParentId { get; set; }

    public string? Title { get; set; }
    public string? Url { get; set; }

    /// <summary>The connector's normalized item (event times, venue, member count, ...).</summary>
    public string? RawJson { get; set; }

    public DateTime DetectedAt { get; set; } = DateTime.UtcNow;
}

/// <summary>
/// Marks that a follow-poller list ("newsletter", "event", "newsletter_issue:&lt;seriesUrn&gt;",
/// "group_posts:&lt;groupUrn&gt;", ...) has been received once for an account. The first
/// list is what already existed when polling began — stored, but no webhooks — and
/// every later new item is news. Tracked separately from the items themselves so a
/// list that starts empty (no events yet) still notifies on its first real item.
/// </summary>
public class FollowScope
{
    public Guid Id { get; set; } = Guid.NewGuid();
    public Guid AccountId { get; set; }
    [JsonIgnore] public UnifiedAccount? Account { get; set; }
    public string Scope { get; set; } = default!;
    public DateTime CreatedAt { get; set; } = DateTime.UtcNow;

    /// <summary>When the scope's first list arrived, or null if this is that first list
    /// (a marker row is then added to the context, saved with the caller's SaveChanges).</summary>
    public static async Task<DateTime?> WatchedSinceAsync(
        Data.AppDbContext db, Guid accountId, string scope, CancellationToken ct)
    {
        var existing = await db.FollowScopes.FirstOrDefaultAsync(x => x.AccountId == accountId && x.Scope == scope, ct);
        if (existing is not null) return existing.CreatedAt;
        db.FollowScopes.Add(new FollowScope { AccountId = accountId, Scope = scope });
        return null;
    }
}
