using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json;
using System.Text.Json.Nodes;
using System.Text.RegularExpressions;
using Construct.Agent.Device;
using Construct.Keys;

namespace Construct.Agent;

/// <summary>
/// A stored backup kept on this device and brought back from it. The agent streams the bytes between the engine and the
/// file the user picks in the OS dialog: they never pass through the UI. The file is one JSON header line
/// (<see cref="BackupFileFormat"/>: the backup's id, VM, time, size, hash and its keys file) followed by the backup's
/// encrypted payload as the engine stores it. The payload stays encrypted to the account's backup key, so the file opens
/// only with a device of this account; it is restored under its own id because its key is wrapped for that id.
/// </summary>
public sealed partial class DeviceAgent
{
    /// <summary>Saves backup <paramref name="backupId"/> of <paramref name="vm"/> to a file the user picks on this device.</summary>
    public async Task<BackupFileSaved> SaveBackupToFileAsync(IDevicePlatform platform, string engineId, string vm, string backupId, CancellationToken ct)
    {
        if (!BackupFileFormat.IsBackupId(backupId)) throw new AgentFailure(400, "invalid-request", "A backup id is 32 lowercase hex digits.");
        var entry = Find(engineId) ?? throw NoEngine();
        var root = $"api/v1/vms/{Uri.EscapeDataString(vm)}/backups";
        var list = await EngineSendAsync(entry, HttpMethod.Get, root, null, ct).ConfigureAwait(false);
        var summary = (list?["backups"] as JsonArray)?.OfType<JsonObject>().FirstOrDefault(b => b["id"]?.GetValue<string>() == backupId)
            ?? throw new AgentFailure(404, "not-found", "No such backup.");
        var keys = await EngineSendAsync(entry, HttpMethod.Get, $"{root}/{backupId}/keys", null, ct).ConfigureAwait(false)
            ?? throw new AgentFailure(404, "not-found", "The backup has no keys file.");
        var createdAt = summary["createdAt"]?.GetValue<DateTimeOffset>() ?? DateTimeOffset.UtcNow;
        var sha256 = summary["sha256"]?.GetValue<string>();

        var chosen = await platform.PickSavePathAsync(BackupFileFormat.SuggestedName(vm, createdAt), BackupFileFormat.FilterLabel, BackupFileFormat.Extension, ct)
            .ConfigureAwait(false);
        if (chosen is null) return new BackupFileSaved(false, true, null, null);

        var header = new BackupFileHeader(BackupFileFormat.Format, backupId, vm, createdAt, summary["sizeBytes"]?.GetValue<long?>(), sha256, keys);
        // A name of this export alone, created new: a file someone else put next to the chosen one is never written
        // through or removed, and only the file this export created is cleaned up.
        var partial = $"{chosen}.{Guid.NewGuid():n}.partial";
        var createdTemp = false;
        var moved = false;
        try
        {
            using var http = EngineClientFor(entry.Id) ?? throw NoEngine();
            using var request = new HttpRequestMessage(HttpMethod.Get, $"{root}/{backupId}/content");
            using var response = await SendStreamingAsync(http, request, ct).ConfigureAwait(false);
            long written;
            string hash;
            await using (var file = new FileStream(partial, FileMode.CreateNew, FileAccess.Write, FileShare.None, 1 << 16, useAsync: true))
            {
                createdTemp = true;
                await file.WriteAsync(BackupFileFormat.HeaderLine(header), ct).ConfigureAwait(false);
                await using var content = await response.Content.ReadAsStreamAsync(ct).ConfigureAwait(false);
                (written, hash) = await CopyHashingAsync(content, file, ct).ConfigureAwait(false);
            }

            if (sha256 is { Length: > 0 } expected && !string.Equals(expected, hash, StringComparison.OrdinalIgnoreCase))
                throw new AgentFailure(502, "backup-corrupt", "The backup the engine sent does not match its hash; nothing was saved.");
            File.Move(partial, chosen, overwrite: true);
            moved = true;
            return new BackupFileSaved(true, false, chosen, written);
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new AgentFailure(409, "save-failed", "The backup could not be saved there: " + ex.Message);
        }
        finally
        {
            if (createdTemp && !moved) TryDelete(partial);
        }
    }

    /// <summary>
    /// Restores a backup file the user picks on this device into <paramref name="vm"/>: the header is checked, the account's
    /// backup key must open it, then it is imported under its own id (unless the host still has that backup) and the restore
    /// job starts as for a stored backup.
    /// </summary>
    public async Task<BackupFileRestore> RestoreBackupFromFileAsync(IDevicePlatform platform, string engineId, string vm, string? requestId, CancellationToken ct)
    {
        var entry = Find(engineId) ?? throw NoEngine();
        var chosen = await platform.PickOpenPathAsync(BackupFileFormat.FilterLabel, BackupFileFormat.Extension, ct).ConfigureAwait(false);
        if (chosen is null) return new BackupFileRestore(false, true, null, null, false, false);

        FileStream file;
        try { file = new FileStream(chosen, FileMode.Open, FileAccess.Read, FileShare.Read, 1 << 16, useAsync: true); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
        {
            throw new AgentFailure(409, "open-failed", "The file could not be read: " + ex.Message);
        }

        var root = $"api/v1/vms/{Uri.EscapeDataString(vm)}/backups";
        string backupId;
        var imported = false;
        await using (file)
        {
            var header = await BackupFileFormat.ReadHeaderAsync(file, ct).ConfigureAwait(false);
            backupId = header.BackupId;
            var keysJson = header.Keys.ToJsonString();
            // Refused before anything reaches the engine when no key of this account opens it.
            _ = await UnwrapBackupKeyAsync(keysJson, backupId, ct).ConfigureAwait(false);

            var payloadBytes = file.Length - file.Position;
            var exists = false;
            try
            {
                // The file's digest goes with the import: the engine refuses a payload that differs before it completes.
                await EngineSendAsync(entry, HttpMethod.Post, root + "/import",
                    new { backupId, estimatedBytes = payloadBytes, sha256 = header.Sha256?.ToLowerInvariant() }, ct).ConfigureAwait(false);
            }
            catch (AgentFailure failure) when (failure.Code == "backup-exists")
            {
                // The host still has it: that one restores as it is.
                exists = true;
            }

            if (!exists)
            {
                try
                {
                    await EngineSendAsync(entry, HttpMethod.Put, $"{root}/{backupId}/import/keys", header.Keys, ct).ConfigureAwait(false);
                    using var http = EngineClientFor(entry.Id) ?? throw NoEngine();
                    using var request = new HttpRequestMessage(HttpMethod.Put, $"{root}/{backupId}/import/content")
                    {
                        Content = new StreamContent(file, 1 << 16),
                    };
                    request.Content.Headers.ContentType = new("application/octet-stream");
                    request.Content.Headers.ContentLength = payloadBytes;
                    using var response = await SendStreamingAsync(http, request, ct).ConfigureAwait(false);
                    var uploaded = await response.Content.ReadFromJsonAsync<JsonObject>(ct).ConfigureAwait(false);
                    if (header.Sha256 is { Length: > 0 } expected && uploaded?["sha256"]?.GetValue<string>() is { } got &&
                        !string.Equals(expected, got, StringComparison.OrdinalIgnoreCase))
                        throw new AgentFailure(409, "backup-corrupt", "The file's backup does not match its hash; it was not restored.");
                    imported = true;
                }
                catch
                {
                    // An import that did not finish leaves nothing behind on the host.
                    try { await EngineSendAsync(entry, HttpMethod.Delete, $"{root}/{backupId}?confirm=true", null, CancellationToken.None).ConfigureAwait(false); }
                    catch (AgentFailure) { }
                    throw;
                }
            }
        }

        var started = await RestoreBackupAsync(engineId, vm, backupId, requestId, ct).ConfigureAwait(false);
        return new BackupFileRestore(true, false, backupId, started.JobId, imported, started.Replayed);
    }

    /// <summary>The backup's key <c>E</c> from its keys file: with the account's <c>B</c>, else an old backup key it holds.</summary>
    private async Task<string> UnwrapBackupKeyAsync(string keysJson, string backupId, CancellationToken ct)
    {
        var keys = await OpenKeysAsync(ct).ConfigureAwait(false);
        return BackupKeyFile.Unwrap(keysJson, backupId, keys.Backup)
            ?? await LegacyBackupKeyAsync(keysJson, backupId, ct).ConfigureAwait(false)
            ?? throw new AgentFailure(409, "backup-key-not-held", "Neither this account's backup key nor an old backup key it holds opens that backup.");
    }

    /// <summary>Sends a request whose body or answer streams (no overall timeout); a refusal throws the engine's code.</summary>
    private static async Task<HttpResponseMessage> SendStreamingAsync(HttpClient http, HttpRequestMessage request, CancellationToken ct)
    {
        HttpResponseMessage response;
        try { response = await http.SendAsync(request, HttpCompletionOption.ResponseHeadersRead, ct).ConfigureAwait(false); }
        catch (HttpRequestException ex) { throw new AgentFailure(502, "engine-unreachable", ex.Message); }
        if (response.IsSuccessStatusCode) return response;
        using (response)
        {
            var text = await response.Content.ReadAsStringAsync(ct).ConfigureAwait(false);
            throw EngineRefusal(response.StatusCode, text);
        }
    }

    private static async Task<(long Bytes, string Sha256)> CopyHashingAsync(Stream from, Stream to, CancellationToken ct)
    {
        using var hash = IncrementalHash.CreateHash(HashAlgorithmName.SHA256);
        var buffer = new byte[1 << 16];
        long total = 0;
        int read;
        while ((read = await from.ReadAsync(buffer, ct).ConfigureAwait(false)) > 0)
        {
            hash.AppendData(buffer, 0, read);
            await to.WriteAsync(buffer.AsMemory(0, read), ct).ConfigureAwait(false);
            total += read;
        }

        return (total, Convert.ToHexStringLower(hash.GetHashAndReset()));
    }

    private static void TryDelete(string path)
    {
        try { File.Delete(path); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }
}

/// <summary>The header line of a backup file kept on a device.</summary>
public sealed record BackupFileHeader(string Format, string BackupId, string Vm, DateTimeOffset CreatedAt, long? SizeBytes, string? Sha256, JsonObject Keys);

/// <summary>The backup file a device keeps (<c>.cbak</c>): one JSON header line, then the encrypted payload.</summary>
public static partial class BackupFileFormat
{
    public const string Format = "construct-backup-file/1";
    public const string Extension = "cbak";
    public const string FilterLabel = "Construct backup";

    /// <summary>The longest header line read (the keys file is small; this bounds a file that is not one).</summary>
    public const int MaxHeaderBytes = 256 * 1024;

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    public static bool IsBackupId(string? id) => id is { Length: 32 } && BackupIdPattern().IsMatch(id);

    /// <summary><c>&lt;vm&gt;-backup-&lt;yyyyMMdd-HHmm&gt;.cbak</c>, with anything that is not a plain name character dropped from the VM's name.</summary>
    public static string SuggestedName(string vm, DateTimeOffset createdAt)
    {
        var safe = new string([.. vm.Where(c => char.IsAsciiLetterOrDigit(c) || c is '-' or '_')]);
        if (safe.Length == 0) safe = "vm";
        if (safe.Length > 64) safe = safe[..64];
        return $"{safe}-backup-{createdAt.UtcDateTime:yyyyMMdd-HHmm}.{Extension}";
    }

    public static byte[] HeaderLine(BackupFileHeader header) => Encoding.UTF8.GetBytes(JsonSerializer.Serialize(header, Json) + "\n");

    /// <summary>
    /// Reads and checks the header line, leaving <paramref name="file"/> at the first payload byte. A file that is not a
    /// backup file, or whose header does not agree with its keys file, answers 400 <c>not-a-backup-file</c>.
    /// </summary>
    public static async Task<BackupFileHeader> ReadHeaderAsync(Stream file, CancellationToken ct)
    {
        var buffer = new byte[Math.Min(MaxHeaderBytes, Math.Max(1, file.Length))];
        var filled = 0;
        int newline = -1;
        while (filled < buffer.Length && newline < 0)
        {
            var read = await file.ReadAsync(buffer.AsMemory(filled), ct).ConfigureAwait(false);
            if (read == 0) break;
            newline = Array.IndexOf(buffer, (byte)'\n', filled, read);
            filled += read;
        }

        if (newline < 0) throw NotABackupFile("it has no header line");
        BackupFileHeader? header;
        // A field of another JSON type than the header's (a number for a string, an array for the keys) is no backup file either.
        try { header = JsonSerializer.Deserialize<BackupFileHeader>(buffer.AsSpan(0, newline), Json); }
        catch (Exception ex) when (ex is JsonException or InvalidOperationException or NotSupportedException or FormatException)
        {
            throw NotABackupFile("its header is not a backup file's");
        }
        if (header is null || header.Format != Format) throw NotABackupFile("its format is not " + Format);
        if (!IsBackupId(header.BackupId)) throw NotABackupFile("its backup id is not 32 hex digits");
        if (header.Keys is null || header.Keys["backupId"] is not JsonValue keysId || keysId.GetValueKind() != JsonValueKind.String
            || keysId.GetValue<string>() != header.BackupId)
            throw NotABackupFile("its keys are for another backup");
        if (header.Keys["format"] is { } keysFormat && keysFormat.GetValueKind() != JsonValueKind.String) throw NotABackupFile("its keys file is malformed");
        if (header.Keys["recipients"] is { } recipients && recipients.GetValueKind() != JsonValueKind.Array) throw NotABackupFile("its keys file is malformed");
        if (header.Sha256 is { } sha && !Sha256Pattern().IsMatch(sha)) throw NotABackupFile("its hash is not a SHA-256");
        file.Position = newline + 1;
        if (file.Length - file.Position <= 0) throw NotABackupFile("it holds no backup");
        return header;
    }

    private static AgentFailure NotABackupFile(string why) => new(400, "not-a-backup-file", $"This is not a Construct backup file: {why}.");

    [GeneratedRegex("^[0-9a-f]{32}$")]
    private static partial Regex BackupIdPattern();

    [GeneratedRegex("^[0-9a-fA-F]{64}$")]
    private static partial Regex Sha256Pattern();
}

/// <summary>Whether the backup was saved (where, and how many payload bytes), or the user cancelled the dialog.</summary>
public sealed record BackupFileSaved(bool Saved, bool Cancelled, string? Path, long? SizeBytes);

/// <summary>
/// The restore from a file: started (its job and the backup's id; <c>imported</c> false when the host still had that
/// backup), or cancelled in the dialog.
/// </summary>
public sealed record BackupFileRestore(bool Started, bool Cancelled, string? BackupId, string? JobId, bool Imported, bool Replayed);
