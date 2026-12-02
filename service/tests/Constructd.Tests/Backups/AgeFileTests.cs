using System.Security.Cryptography;
using System.Text;
using Construct.Keys;

namespace Constructd.Tests.Backups;

/// <summary><see cref="AgeFile.Check"/>: whether a stored backup's key opens its payload, read end to end.</summary>
public sealed class AgeFileTests
{
    private static string? Check(string identity, byte[] payload) => AgeFile.Check(identity, new MemoryStream(payload));

    [Theory]
    [InlineData(0)]
    [InlineData(100)]
    [InlineData(64 * 1024)]
    [InlineData(64 * 1024 * 2 + 7)]
    public void A_payload_opens_with_its_own_key(int size)
    {
        if (!ChaCha20Poly1305.IsSupported) return;
        var (identity, recipient) = AgeFile.Generate();
        Assert.Equal(recipient, AgeFile.RecipientOf(identity));
        Assert.StartsWith("AGE-SECRET-KEY-1", identity, StringComparison.Ordinal);
        Assert.StartsWith("age1", recipient, StringComparison.Ordinal);
        Assert.Null(Check(identity, AgeFile.Encrypt(recipient, RandomNumberGenerator.GetBytes(size))));
    }

    [Fact]
    public void A_wrong_key_damage_or_truncation_is_named()
    {
        if (!ChaCha20Poly1305.IsSupported) return;
        var (identity, recipient) = AgeFile.Generate();
        var payload = AgeFile.Encrypt(recipient, RandomNumberGenerator.GetBytes(70_000));
        var headerEnd = payload.AsSpan().IndexOf("\n---"u8);

        Assert.Equal("wrong-key", Check(AgeFile.Generate().Identity, payload));
        Assert.Equal("not-an-identity", Check("AGE-SECRET-KEY-1NOPE", payload));
        Assert.Equal("not-an-age-file", Check(identity, Encoding.ASCII.GetBytes("tar archive, not age\n")));

        var header = (byte[])payload.Clone();
        header[headerEnd + 6] ^= 1; // inside the header MAC
        Assert.Equal("header-damaged", Check(identity, header));

        var body = (byte[])payload.Clone();
        body[^20] ^= 1;
        Assert.Equal("payload-damaged", Check(identity, body));

        // A cut anywhere in the stream is found, also one at a chunk boundary (the last chunk is flagged).
        Assert.Equal("payload-damaged", Check(identity, payload[..^17]));
        Assert.Equal("payload-damaged", Check(identity, payload[..^(70_000 - 64 * 1024 + 16)]));
        var nonceStart = payload.AsSpan(headerEnd + 1).IndexOf((byte)'\n') + headerEnd + 2;
        Assert.Equal("payload-truncated", Check(identity, payload[..(nonceStart + 5)]));
        Assert.Equal("payload-truncated", Check(identity, payload[..(nonceStart + 16 + 3)]));
    }
}
