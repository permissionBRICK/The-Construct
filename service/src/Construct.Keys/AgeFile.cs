using System.Numerics;
using System.Security.Cryptography;
using System.Text;

namespace Construct.Keys;

/// <summary>
/// Just enough of the age v1 format (age-encryption.org/v1, X25519 recipients) to tell whether a backup key
/// <c>AGE-SECRET-KEY-1...</c> opens a stored backup payload: the header's X25519 stanza unwraps the file key, the
/// header MAC matches, and the first payload chunk authenticates. The engine checks this before a reinstall deletes
/// a VM it will restore from that backup, so a wrong key or a damaged payload fails while the VM still exists.
/// <see cref="Encrypt"/> writes the same format (tests stand in for the guest's <c>age</c> with it).
/// </summary>
/// <remarks>
/// .NET has no X25519 type, so the scalar multiplication below is RFC 7748's ladder over <see cref="BigInteger"/>.
/// It is not constant-time; it only ever runs on the engine with a key the device sent for this one check.
/// </remarks>
public static class AgeFile
{
    private const string Intro = "age-encryption.org/v1";
    private const string IdentityPrefix = "age-secret-key-";
    private const string RecipientPrefix = "age";
    private const int ChunkSize = 64 * 1024;
    private const int TagSize = 16;
    private const int MaxHeaderBytes = 64 * 1024;

    /// <summary>What a check found: null when the key opens the payload, else why not.</summary>
    public static string? Check(string identity, Stream payload)
    {
        ArgumentNullException.ThrowIfNull(payload);
        if (!ChaCha20Poly1305.IsSupported) return "crypto-unsupported";
        if (DecodeIdentity(identity) is not { } secret) return "not-an-identity";
        var header = ReadHeader(payload);
        if (header is null) return "not-an-age-file";
        var (lines, macInput, mac) = header.Value;

        byte[]? fileKey = null;
        var recipient = ScalarMultBase(secret);
        for (var i = 0; i < lines.Count; i++)
        {
            var parts = lines[i].Split(' ');
            if (parts.Length < 2 || parts[0] != "->") continue;
            // The stanza's body: base64 lines, the last one shorter than 64 characters.
            var body = new StringBuilder();
            var j = i + 1;
            for (; j < lines.Count; j++)
            {
                body.Append(lines[j]);
                if (lines[j].Length < 64) break;
            }

            if (parts[1] != "X25519" || parts.Length != 3) continue;
            if (RawBase64(parts[2]) is not { Length: 32 } share || RawBase64(body.ToString()) is not { Length: 32 } wrapped) continue;
            var shared = ScalarMult(secret, share);
            if (shared.All(b => b == 0)) continue;
            var key = HKDF.DeriveKey(HashAlgorithmName.SHA256, shared, 32, [.. share, .. recipient], Encoding.ASCII.GetBytes(Intro + "/X25519"));
            var candidate = new byte[16];
            try
            {
                using var aead = new ChaCha20Poly1305(key);
                aead.Decrypt(new byte[12], wrapped.AsSpan(0, 16), wrapped.AsSpan(16, 16), candidate);
                fileKey = candidate;
                break;
            }
            catch (CryptographicException) { }
        }

        if (fileKey is null) return "wrong-key";
        var macKey = HKDF.DeriveKey(HashAlgorithmName.SHA256, fileKey, 32, [], Encoding.ASCII.GetBytes("header"));
        if (!CryptographicOperations.FixedTimeEquals(HMACSHA256.HashData(macKey, macInput), mac)) return "header-damaged";

        // The payload: a 16-byte nonce, then STREAM chunks of 64 KiB plus their tag. Every chunk is authenticated, with a
        // big-endian counter and the last-chunk flag in its nonce, so damage or truncation anywhere in the file is found.
        var nonce = new byte[16];
        if (payload.ReadAtLeast(nonce, 16, throwOnEndOfStream: false) != 16) return "payload-truncated";
        var payloadKey = HKDF.DeriveKey(HashAlgorithmName.SHA256, fileKey, 32, nonce, Encoding.ASCII.GetBytes("payload"));
        var chunk = new byte[ChunkSize + TagSize];
        var next = new byte[ChunkSize + TagSize];
        var plain = new byte[ChunkSize];
        var chunkNonce = new byte[12];
        var read = payload.ReadAtLeast(chunk, chunk.Length, throwOnEndOfStream: false);
        using var stream = new ChaCha20Poly1305(payloadKey);
        for (ulong counter = 0; ; counter++)
        {
            if (read < TagSize) return "payload-truncated";
            var nextRead = read == chunk.Length ? payload.ReadAtLeast(next, next.Length, throwOnEndOfStream: false) : 0;
            var last = nextRead == 0;
            // Only the first chunk may be empty (an empty file); a later empty chunk means a cut-off stream.
            if (last && read == TagSize && counter > 0) return "payload-damaged";
            Array.Clear(chunkNonce);
            for (var b = 0; b < 8; b++) chunkNonce[10 - b] = (byte)(counter >> (8 * b));
            chunkNonce[11] = last ? (byte)1 : (byte)0;
            try { stream.Decrypt(chunkNonce, chunk.AsSpan(0, read - TagSize), chunk.AsSpan(read - TagSize, TagSize), plain.AsSpan(0, read - TagSize)); }
            catch (CryptographicException) { return "payload-damaged"; }
            if (last) return null;
            (chunk, next) = (next, chunk);
            read = nextRead;
        }
    }

    /// <summary>A new identity (<c>AGE-SECRET-KEY-1...</c>) and its recipient (<c>age1...</c>).</summary>
    public static (string Identity, string Recipient) Generate()
    {
        var secret = RandomNumberGenerator.GetBytes(32);
        return (Bech32.Encode(IdentityPrefix, secret).ToUpperInvariant(), Bech32.Encode(RecipientPrefix, ScalarMultBase(secret)));
    }

    /// <summary>The recipient of an identity, or null when it is none.</summary>
    public static string? RecipientOf(string identity) =>
        DecodeIdentity(identity) is { } secret ? Bech32.Encode(RecipientPrefix, ScalarMultBase(secret)) : null;

    /// <summary><paramref name="plaintext"/> encrypted to <paramref name="recipient"/> as age v1 does.</summary>
    public static byte[] Encrypt(string recipient, ReadOnlySpan<byte> plaintext)
    {
        if (Bech32.Decode(recipient) is not ({ } hrp, { Length: 32 } publicKey) || hrp != RecipientPrefix)
            throw new ArgumentException("Not an age recipient.", nameof(recipient));
        var fileKey = RandomNumberGenerator.GetBytes(16);
        var ephemeral = RandomNumberGenerator.GetBytes(32);
        var share = ScalarMultBase(ephemeral);
        var shared = ScalarMult(ephemeral, publicKey);
        var key = HKDF.DeriveKey(HashAlgorithmName.SHA256, shared, 32, [.. share, .. publicKey], Encoding.ASCII.GetBytes(Intro + "/X25519"));
        var wrapped = new byte[32];
        using (var aead = new ChaCha20Poly1305(key))
            aead.Encrypt(new byte[12], fileKey, wrapped.AsSpan(0, 16), wrapped.AsSpan(16, 16));

        var header = $"{Intro}\n-> X25519 {ToRawBase64(share)}\n{ToRawBase64(wrapped)}\n---";
        var macKey = HKDF.DeriveKey(HashAlgorithmName.SHA256, fileKey, 32, [], Encoding.ASCII.GetBytes("header"));
        var mac = HMACSHA256.HashData(macKey, Encoding.ASCII.GetBytes(header));
        using var output = new MemoryStream();
        output.Write(Encoding.ASCII.GetBytes(header + " " + ToRawBase64(mac) + "\n"));
        var nonce = RandomNumberGenerator.GetBytes(16);
        output.Write(nonce);
        var payloadKey = HKDF.DeriveKey(HashAlgorithmName.SHA256, fileKey, 32, nonce, Encoding.ASCII.GetBytes("payload"));
        using var stream = new ChaCha20Poly1305(payloadKey);
        var counter = 0L;
        var offset = 0;
        do
        {
            var length = Math.Min(ChunkSize, plaintext.Length - offset);
            var last = offset + length >= plaintext.Length;
            var chunkNonce = new byte[12];
            for (var b = 0; b < 8; b++) chunkNonce[10 - b] = (byte)(counter >> (8 * b));
            chunkNonce[11] = last ? (byte)1 : (byte)0;
            var cipher = new byte[length];
            var tag = new byte[TagSize];
            stream.Encrypt(chunkNonce, plaintext.Slice(offset, length), cipher, tag);
            output.Write(cipher);
            output.Write(tag);
            offset += length;
            counter++;
            if (last) break;
        } while (true);

        return output.ToArray();
    }

    private static byte[]? DecodeIdentity(string? identity)
    {
        if (identity is null) return null;
        return Bech32.Decode(identity.Trim()) is ({ } hrp, { Length: 32 } secret) && hrp == IdentityPrefix ? secret : null;
    }

    /// <summary>The header's lines before the MAC line, the bytes the MAC covers, and the MAC; null when it is no age v1 header.</summary>
    private static (List<string> Lines, byte[] MacInput, byte[] Mac)? ReadHeader(Stream payload)
    {
        var bytes = new List<byte>();
        var lines = new List<string>();
        var line = new List<byte>();
        while (bytes.Count < MaxHeaderBytes)
        {
            var b = payload.ReadByte();
            if (b < 0) return null;
            if (b != '\n')
            {
                bytes.Add((byte)b);
                line.Add((byte)b);
                continue;
            }

            var text = Encoding.ASCII.GetString([.. line]);
            if (lines.Count == 0 && text != Intro) return null;
            if (text.StartsWith("--- ", StringComparison.Ordinal))
            {
                var macInput = bytes.Take(bytes.Count - text.Length + 3).ToArray();
                return RawBase64(text[4..]) is { Length: 32 } mac ? (lines, macInput, mac) : null;
            }

            bytes.Add((byte)b);
            lines.Add(text);
            line.Clear();
        }

        return null;
    }

    private static byte[]? RawBase64(string text)
    {
        if (text.Length == 0 || text.Contains('=')) return text.Length == 0 ? [] : null;
        try { return Convert.FromBase64String(text + new string('=', (4 - text.Length % 4) % 4)); }
        catch (FormatException) { return null; }
    }

    private static string ToRawBase64(byte[] bytes) => Convert.ToBase64String(bytes).TrimEnd('=');

    // ── X25519 (RFC 7748) ────────────────────────────────────────────────────────

    private static readonly BigInteger P = BigInteger.Pow(2, 255) - 19;
    private static readonly BigInteger A24 = 121665;

    private static byte[] ScalarMultBase(byte[] scalar)
    {
        var basePoint = new byte[32];
        basePoint[0] = 9;
        return ScalarMult(scalar, basePoint);
    }

    private static byte[] ScalarMult(byte[] scalar, byte[] point)
    {
        var k = (byte[])scalar.Clone();
        k[0] &= 248;
        k[31] &= 127;
        k[31] |= 64;
        var u = (byte[])point.Clone();
        u[31] &= 127;
        var x1 = new BigInteger(u, isUnsigned: true, isBigEndian: false);
        BigInteger x2 = 1, z2 = 0, x3 = x1, z3 = 1;
        var swap = 0;
        for (var t = 254; t >= 0; t--)
        {
            var bit = (k[t >> 3] >> (t & 7)) & 1;
            swap ^= bit;
            if (swap == 1) { (x2, x3) = (x3, x2); (z2, z3) = (z3, z2); }
            swap = bit;
            var a = Mod(x2 + z2);
            var aa = Mod(a * a);
            var b = Mod(x2 - z2);
            var bb = Mod(b * b);
            var e = Mod(aa - bb);
            var c = Mod(x3 + z3);
            var d = Mod(x3 - z3);
            var da = Mod(d * a);
            var cb = Mod(c * b);
            x3 = Mod((da + cb) * (da + cb));
            z3 = Mod(x1 * Mod((da - cb) * (da - cb)));
            x2 = Mod(aa * bb);
            z2 = Mod(e * (aa + A24 * e));
        }

        if (swap == 1) { (x2, x3) = (x3, x2); (z2, z3) = (z3, z2); }
        var result = Mod(x2 * BigInteger.ModPow(z2, P - 2, P));
        var bytes = new byte[32];
        result.TryWriteBytes(bytes, out _, isUnsigned: true, isBigEndian: false);
        return bytes;
    }

    private static BigInteger Mod(BigInteger value)
    {
        var r = value % P;
        return r.Sign < 0 ? r + P : r;
    }

    // ── Bech32 (BIP 173, without its length limit, as age uses it) ───────────────

    private static class Bech32
    {
        private const string Charset = "qpzry9x8gf2tvdw0s3jn54khce6mua7l";

        public static string Encode(string hrp, byte[] data)
        {
            var values = ConvertBits(data, 8, 5, pad: true)!;
            var checksum = Checksum(hrp, values);
            return hrp + "1" + new string([.. values.Concat(checksum).Select(v => Charset[v])]);
        }

        public static (string? Hrp, byte[]? Data) Decode(string text)
        {
            if (text.Length < 8 || text.Any(c => c < 33 || c > 126)) return (null, null);
            if (text.Any(char.IsUpper) && text.Any(char.IsLower)) return (null, null);
            var lower = text.ToLowerInvariant();
            var separator = lower.LastIndexOf('1');
            if (separator < 1 || separator + 7 > lower.Length) return (null, null);
            var hrp = lower[..separator];
            var values = new byte[lower.Length - separator - 1];
            for (var i = 0; i < values.Length; i++)
            {
                var v = Charset.IndexOf(lower[separator + 1 + i], StringComparison.Ordinal);
                if (v < 0) return (null, null);
                values[i] = (byte)v;
            }

            if (Polymod([.. Expand(hrp), .. values]) != 1) return (null, null);
            return (hrp, ConvertBits(values[..^6], 5, 8, pad: false));
        }

        private static byte[] Checksum(string hrp, byte[] values)
        {
            var mod = Polymod([.. Expand(hrp), .. values, 0, 0, 0, 0, 0, 0]) ^ 1;
            return [.. Enumerable.Range(0, 6).Select(i => (byte)((mod >> (5 * (5 - i))) & 31))];
        }

        private static byte[] Expand(string hrp) => [.. hrp.Select(c => (byte)(c >> 5)), 0, .. hrp.Select(c => (byte)(c & 31))];

        private static uint Polymod(byte[] values)
        {
            uint[] generator = [0x3b6a57b2, 0x26508e6d, 0x1ea119fa, 0x3d4233dd, 0x2a1462b3];
            uint chk = 1;
            foreach (var v in values)
            {
                var top = chk >> 25;
                chk = ((chk & 0x1ffffff) << 5) ^ v;
                for (var i = 0; i < 5; i++) if (((top >> i) & 1) != 0) chk ^= generator[i];
            }

            return chk;
        }

        private static byte[]? ConvertBits(byte[] data, int from, int to, bool pad)
        {
            int acc = 0, bits = 0;
            var max = (1 << to) - 1;
            var result = new List<byte>();
            foreach (var value in data)
            {
                acc = (acc << from) | value;
                bits += from;
                while (bits >= to)
                {
                    bits -= to;
                    result.Add((byte)((acc >> bits) & max));
                }
            }

            if (pad) { if (bits > 0) result.Add((byte)((acc << (to - bits)) & max)); }
            else if (bits >= from || ((acc << (to - bits)) & max) != 0) return null;
            return [.. result];
        }
    }
}
