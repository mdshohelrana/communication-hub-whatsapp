using UnifiedMessaging.Api.Contracts;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Webhooks;

/// <summary>
/// The single, provider-agnostic envelope every customer webhook receives.
/// Same shape whether the underlying channel is WhatsApp, Telegram or Gmail.
/// </summary>
public record WebhookEvent(
    string Id,
    string Type,          // "message.received", "message.sent", "account.needs_reauth", ...
    string Provider,
    Guid AccountId,
    DateTime OccurredAt,
    object Data)
{
    private static string NewId() => $"evt_{Guid.NewGuid():N}";

    public static WebhookEvent Message(UnifiedMessage m) => new(
        Id: NewId(),
        Type: m.Direction == MessageDirection.Inbound ? "message.received" : "message.sent",
        Provider: m.Provider,
        AccountId: m.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new MessagePayload(
            Id: m.Id,
            ChatId: m.ChatId,
            SenderId: m.SenderId,
            Text: m.Text,
            Direction: m.Direction,
            Timestamp: m.Timestamp,
            Attachments: m.Attachments
                .Select(a => new AttachmentPayload(a.Type, a.Url, a.MimeType, a.FileName, a.SizeBytes)).ToList(),
            ReplyTo: m.ReplyToMessageId is null ? null
                : new ReplyPayload(m.ReplyToMessageId, m.ReplyToText, m.ReplyToSenderId),
            Mentions: m.Mentions,
            Poll: m.PollName is null ? null : new PollPayload(m.PollName, m.PollOptions),
            Subject: m.Subject,
            IsInMail: m.IsInMail));

    public static WebhookEvent Reaction(ReactionInfo r) => new(
        Id: NewId(),
        Type: r.Removed ? "message.reaction_removed" : "message.reaction_added",
        Provider: "whatsapp",
        AccountId: r.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new ReactionEventPayload(r.ChatId, r.TargetMessageId, r.Emoji, r.OnYourMessage, r.ReactedBy, r.ReactedByMe));

    public static WebhookEvent Group(GroupEventInfo g) => new(
        Id: NewId(),
        Type: g.Type switch
        {
            "add" => "group.participants_added",
            "remove" => "group.participants_removed",
            "promote" => "group.participant_promoted",
            "demote" => "group.participant_demoted",
            "subject" => "group.subject_updated",
            "description" => "group.description_updated",
            "joined" => "group.joined",
            _ => "group.updated",
        },
        Provider: "whatsapp",
        AccountId: g.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new GroupEventPayload(g.GroupJid, g.Participants, g.Actor, g.Subject, g.Description));

    public static WebhookEvent PollVote(PollVoteInfo v) => new(
        Id: NewId(),
        Type: "poll.vote",
        Provider: "whatsapp",
        AccountId: v.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new PollVotePayload(v.ChatId, v.PollMessageId, v.VoterId, v.SelectedOptions));

    public static WebhookEvent AccountStatus(UnifiedAccount a, string type) => new(
        Id: NewId(),
        Type: type,
        Provider: a.Provider,
        AccountId: a.Id,
        OccurredAt: DateTime.UtcNow,
        Data: new AccountPayload(a.Id, a.Provider, a.Status, a.DisplayName));

    public static WebhookEvent Post(UnifiedPost p) => new(
        Id: NewId(),
        Type: "post.received",
        Provider: p.Provider,
        AccountId: p.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new PostPayload(p.ProviderPostUrn, p.AuthorName, p.AuthorUrn, p.Text, p.Url, p.PublishedAt));

    // "linkedin_group.*", not "group.*": those are WhatsApp's, with a different payload.
    public static WebhookEvent GroupPost(UnifiedPost p) => new(
        Id: NewId(),
        Type: "linkedin_group.post_created",
        Provider: p.Provider,
        AccountId: p.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new GroupPostPayload(p.GroupUrn!, p.ProviderPostUrn, p.AuthorName, p.AuthorUrn, p.Text, p.Url, p.PublishedAt));

    public static WebhookEvent Followed(FollowedItem i) => new(
        Id: NewId(),
        Type: i.Kind switch
        {
            "newsletter" => "newsletter.subscribed",
            "newsletter_issue" => "newsletter.issue_published",
            "group" => "linkedin_group.joined",
            "event" => "event.added",
            "invitation" => "invitation.received",
            _ => $"{i.Kind}.added",
        },
        Provider: i.Provider,
        AccountId: i.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new FollowedItemPayload(i.Kind, i.ProviderItemId, i.ParentId, i.Title, i.Url,
            i.RawJson is null ? null : System.Text.Json.JsonSerializer.Deserialize<System.Text.Json.JsonElement>(i.RawJson)));

    public static WebhookEvent PostComment(UnifiedComment c) => new(
        Id: NewId(),
        Type: "post.comment_added",
        Provider: c.Provider,
        AccountId: c.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new PostCommentPayload(c.PostUrn, c.ProviderCommentId, c.Text, c.AuthorName, c.AuthorUrn, c.OccurredAt));

    public static WebhookEvent PostReacted(PostReaction r) => new(
        Id: NewId(),
        Type: "post.reaction_added",
        Provider: r.Provider,
        AccountId: r.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new PostReactionPayload(r.PostUrn, r.ReactorProfileUrn, r.ReactionTypeCode));

    public static WebhookEvent Reposted(PostRepost r) => new(
        Id: NewId(),
        Type: "post.reposted",
        Provider: r.Provider,
        AccountId: r.AccountId,
        OccurredAt: DateTime.UtcNow,
        Data: new PostRepostPayload(r.PostUrn, r.ReposterProfileUrn, r.ReposterName, r.QuoteText));
}

public record MessagePayload(
    Guid Id,
    string ChatId,
    string SenderId,
    string? Text,
    string Direction,
    DateTime Timestamp,
    List<AttachmentPayload> Attachments,
    ReplyPayload? ReplyTo,
    List<string> Mentions,
    PollPayload? Poll,
    string? Subject = null,
    bool IsInMail = false);

public record AttachmentPayload(string Type, string? Url, string? MimeType, string? FileName, long? SizeBytes);
public record ReplyPayload(string MessageId, string? Text, string? SenderId);
public record PollPayload(string Name, List<string> Options);

public record AccountPayload(Guid Id, string Provider, string Status, string? DisplayName);

public record ReactionEventPayload(
    string ChatId, string? TargetMessageId, string? Emoji, bool OnYourMessage,
    string? ReactedBy, bool ReactedByMe);

public record GroupEventPayload(
    string GroupJid, string[] Participants, string? Actor, string? Subject, string? Description);

public record PollVotePayload(string ChatId, string PollMessageId, string VoterId, string[] SelectedOptions);

public record PostPayload(
    string PostUrn, string? AuthorName, string? AuthorUrn, string? Text, string? Url, DateTime PublishedAt);

public record GroupPostPayload(
    string GroupUrn, string PostUrn, string? AuthorName, string? AuthorUrn, string? Text, string? Url, DateTime PublishedAt);

/// <summary>Details is the connector's normalized item (event times/venue, group member count, issue image, ...).</summary>
public record FollowedItemPayload(
    string Kind, string Id, string? ParentId, string? Title, string? Url, System.Text.Json.JsonElement? Details);

public record PostCommentPayload(
    string PostUrn, string CommentUrn, string? Text, string? AuthorName, string? AuthorUrn, DateTime OccurredAt);

public record PostReactionPayload(string PostUrn, string ReactorProfileUrn, int ReactionTypeCode);

public record PostRepostPayload(string PostUrn, string ReposterProfileUrn, string? ReposterName, string? QuoteText);
