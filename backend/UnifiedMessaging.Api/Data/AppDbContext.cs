using Microsoft.EntityFrameworkCore;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Data;

public class AppDbContext(DbContextOptions<AppDbContext> options) : DbContext(options)
{
    public DbSet<Client> Clients => Set<Client>();
    public DbSet<UnifiedAccount> Accounts => Set<UnifiedAccount>();
    public DbSet<UnifiedMessage> Messages => Set<UnifiedMessage>();
    public DbSet<UnifiedAttachment> Attachments => Set<UnifiedAttachment>();
    public DbSet<WebhookSubscription> WebhookSubscriptions => Set<WebhookSubscription>();
    public DbSet<WebhookDelivery> WebhookDeliveries => Set<WebhookDelivery>();
    public DbSet<Conversation> Conversations => Set<Conversation>();
    public DbSet<UnifiedNotification> Notifications => Set<UnifiedNotification>();
    public DbSet<PostEngagement> PostEngagements => Set<PostEngagement>();
    public DbSet<UnifiedPost> Posts => Set<UnifiedPost>();
    public DbSet<UnifiedComment> Comments => Set<UnifiedComment>();
    public DbSet<PostReaction> PostReactions => Set<PostReaction>();
    public DbSet<PostRepost> PostReposts => Set<PostRepost>();
    public DbSet<FollowedItem> FollowedItems => Set<FollowedItem>();
    public DbSet<FollowScope> FollowScopes => Set<FollowScope>();

    protected override void OnModelCreating(ModelBuilder b)
    {
        b.Entity<Client>(e =>
        {
            e.HasIndex(x => x.ApiKeyHash).IsUnique();
        });

        b.Entity<UnifiedAccount>(e =>
        {
            e.HasIndex(x => new { x.Provider, x.ExternalAccountId });
            e.HasIndex(x => x.ClientId);
            e.Property(x => x.Provider).HasMaxLength(32);
            e.Property(x => x.Status).HasMaxLength(32);
        });

        b.Entity<UnifiedMessage>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany(x => x.Messages)
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);

            // Dedupe incoming messages by (account, provider message id).
            e.HasIndex(x => new { x.AccountId, x.ProviderMessageId }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.ChatId, x.Timestamp });
        });

        b.Entity<UnifiedAttachment>(e =>
        {
            e.HasOne<UnifiedMessage>()
                .WithMany(x => x.Attachments)
                .HasForeignKey(x => x.MessageId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        b.Entity<WebhookSubscription>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany(x => x.WebhookSubscriptions)
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => x.AccountId);
        });

        b.Entity<WebhookDelivery>(e =>
        {
            e.HasIndex(x => new { x.Status, x.NextRetryAt });
        });

        b.Entity<Conversation>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.ChatId }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.LastMessageAt });
        });

        b.Entity<UnifiedNotification>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            // Dedupe incoming notifications by (account, provider notification id) —
            // same idempotency pattern as UnifiedMessage.
            e.HasIndex(x => new { x.AccountId, x.ProviderNotificationId }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.OccurredAt });
        });

        b.Entity<PostEngagement>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.CreatedAt });
        });

        b.Entity<UnifiedPost>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.ProviderPostUrn }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.PublishedAt });
            e.HasIndex(x => new { x.AccountId, x.GroupUrn });
        });

        b.Entity<FollowedItem>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.Kind, x.ProviderItemId }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.Kind, x.ParentId });
        });

        b.Entity<FollowScope>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.Scope }).IsUnique();
        });

        b.Entity<UnifiedComment>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            // Dedupe incoming comments by (account, provider comment id) — same
            // idempotency pattern as UnifiedMessage/UnifiedNotification.
            e.HasIndex(x => new { x.AccountId, x.ProviderCommentId }).IsUnique();
            e.HasIndex(x => new { x.AccountId, x.PostUrn });
        });

        b.Entity<PostReaction>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            // A person can only have one reaction on a given post at a time.
            e.HasIndex(x => new { x.AccountId, x.PostUrn, x.ReactorProfileUrn }).IsUnique();
        });

        b.Entity<PostRepost>(e =>
        {
            e.HasOne(x => x.Account)
                .WithMany()
                .HasForeignKey(x => x.AccountId)
                .OnDelete(DeleteBehavior.Cascade);
            e.HasIndex(x => new { x.AccountId, x.PostUrn, x.ReposterProfileUrn }).IsUnique();
        });
    }
}
