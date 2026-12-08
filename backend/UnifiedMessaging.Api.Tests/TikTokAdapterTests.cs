using System.Text.Json;
using Microsoft.Extensions.Logging.Abstractions;
using UnifiedMessaging.Api.Adapters.TikTok;
using UnifiedMessaging.Api.Models;

namespace UnifiedMessaging.Api.Tests;

public class TikTokAdapterTests
{
    private static readonly TikTokAdapter Adapter = new(connector: null!, NullLogger<TikTokAdapter>.Instance);

    private static JsonElement Payload(string rawJson) =>
        JsonDocument.Parse($$"""{ "accountId": "{{Guid.NewGuid()}}", "raw": {{rawJson}} }""").RootElement;

    [Fact]
    public void Parses_inbound_and_outbound_dms()
    {
        var inbound = Adapter.ParseIncoming(Payload("""
        { "chatId": "bob", "messageId": "abc", "from": "bob", "fromMe": false, "text": "yo", "createdAt": 1757082000000 }
        """))!;
        Assert.Equal("bob", inbound.ChatId);
        Assert.Equal("bob", inbound.SenderId);
        Assert.Equal("abc", inbound.ProviderMessageId);
        Assert.Equal(MessageDirection.Inbound, inbound.Direction);
        Assert.Equal(DateTimeOffset.FromUnixTimeMilliseconds(1757082000000).UtcDateTime, inbound.Timestamp);

        var outbound = Adapter.ParseIncoming(Payload("""{ "chatId": "bob", "fromMe": true, "text": "hi" }"""))!;
        Assert.Equal("me", outbound.SenderId);
        Assert.Equal(MessageDirection.Outbound, outbound.Direction);
    }

    [Theory]
    [InlineData("""{ "chatId": "bob", "text": "" }""")]
    [InlineData("""{ "text": "no chat" }""")]
    public void Skips_payloads_without_chat_or_text(string raw) =>
        Assert.Null(Adapter.ParseIncoming(Payload(raw)));
}
