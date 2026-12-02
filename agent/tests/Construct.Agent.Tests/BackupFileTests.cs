using System.Collections.Concurrent;
using System.Net;
using System.Net.Http.Json;
using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Nodes;
using Construct.Agent.Tests.Support;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Microsoft.Extensions.DependencyInjection;

namespace Construct.Agent.Tests;

/// <summary>
/// A stored backup kept on this device and brought back from it: the agent streams it between the engine and the file
/// the user picks (never through the UI), the file opens only with the account's backup key, and it comes back under its
/// own id. A reinstall from a stored backup gets that backup's key from the agent the same way a restore does.
/// </summary>
public sealed class BackupFileTests
{
    private const string BackupKey = "AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQQ";

    private sealed class RecordingSsh : ISshRunner
    {
        public ConcurrentQueue<(string Command, string? Input)> Calls { get; } = new();

        public Task<int> RunAsync(SshTarget target, string command, string? standardInput, IProgress<string>? lines, TimeSpan timeout, CancellationToken ct)
        {
            Calls.Enqueue((command, standardInput));
            return Task.FromResult(0);
        }

        public Task CopyAsync(SshTarget target, string localPath, string remotePath, CancellationToken ct) => Task.CompletedTask;
    }

    private sealed class Rig : IAsyncDisposable
    {
        public required RecordingSsh Ssh { get; init; }
        public required EngineHost Engine { get; init; }
        public required TestAgent Laptop { get; init; }
        public required string EngineId { get; init; }

        public async ValueTask DisposeAsync()
        {
            await Laptop.DisposeAsync();
            Engine.Dispose();
        }
    }

    private static async Task<Rig> StartAsync()
    {
        var ssh = new RecordingSsh();
        var engine = new EngineHost(services => services.AddSingleton<ISshRunner>(ssh));
        var signIn = await engine.AddUserAsync("alice");
        var laptop = await TestAgent.StartAsync();
        var engineId = await laptop.AddEngineAsync(engine, signIn);
        await laptop.PostAsync("api/device/setup", new { engine = engineId, deviceName = "laptop" });
        using (var created = await laptop.Api.PostAsJsonAsync($"api/engines/{engineId}/api/v1/vms", new { name = "dev", cpu = 2, ramGb = 4, diskGb = 40 }))
        {
            Assert.True(created.StatusCode == HttpStatusCode.Accepted, await created.Content.ReadAsStringAsync());
            await WaitAsync(laptop, engineId, JsonNode.Parse(await created.Content.ReadAsStringAsync())!["jobId"]!.GetValue<string>());
        }

        return new Rig { Ssh = ssh, Engine = engine, Laptop = laptop, EngineId = engineId };
    }

    [Fact]
    public async Task A_backup_saved_to_a_file_comes_back_under_its_own_id_and_restores()
    {
        await using var rig = await StartAsync();
        var publicPem = await rig.Laptop.Host.Agent.BackupPublicKeyAsync(CancellationToken.None);
        var payload = RandomNumberGenerator.GetBytes(300_000);
        var id = await StoreBackupAsync(rig.Engine, publicPem, payload);
        var path = $"api/engines/{rig.EngineId}/vms/dev/backups";

        // No save dialog on this device: 501, and nothing is written.
        var missing = await rig.Laptop.PostAsync($"{path}/{id}/save-file", null, HttpStatusCode.NotImplemented);
        Assert.Equal("not-available", missing["code"]!.GetValue<string>());

        // Cancelled in the dialog: nothing saved.
        rig.Laptop.Platform.SaveDialog = _ => null;
        var cancelled = await rig.Laptop.PostAsync($"{path}/{id}/save-file", null);
        Assert.True(cancelled["cancelled"]!.GetValue<bool>());

        var file = Path.Combine(rig.Laptop.Directory, "kept.cbak");
        // A file already at the old predictable temporary name is someone else's: the export neither writes through it nor removes it.
        await File.WriteAllTextAsync(file + ".partial", "not ours");
        rig.Laptop.Platform.SaveDialog = _ => file;
        var saved = await rig.Laptop.PostAsync($"{path}/{id}/save-file", null);
        Assert.True(saved["saved"]!.GetValue<bool>(), saved.ToJsonString());
        Assert.Equal(file, saved["path"]!.GetValue<string>());
        Assert.Equal(payload.Length, saved["sizeBytes"]!.GetValue<long>());
        var (dialog, label, extension) = rig.Laptop.Platform.Picked.Last();
        Assert.Matches("^save:dev-backup-\\d{8}-\\d{4}\\.cbak$", dialog);
        Assert.Equal(("Construct backup", "cbak"), (label, extension));
        Assert.Equal("not ours", await File.ReadAllTextAsync(file + ".partial"));
        Assert.Empty(Directory.GetFiles(rig.Laptop.Directory, "kept.cbak.*.partial"));

        // One header line with the keys file, then the payload as the engine stores it (still encrypted).
        var bytes = await File.ReadAllBytesAsync(file);
        var newline = Array.IndexOf(bytes, (byte)'\n');
        var header = JsonNode.Parse(bytes.AsSpan(0, newline))!;
        Assert.Equal("construct-backup-file/1", header["format"]!.GetValue<string>());
        Assert.Equal(id, header["backupId"]!.GetValue<string>());
        Assert.Equal("dev", header["vm"]!.GetValue<string>());
        Assert.Equal(id, header["keys"]!["backupId"]!.GetValue<string>());
        Assert.Equal(payload, bytes[(newline + 1)..]);
        Assert.DoesNotContain(BackupKey, Encoding.Latin1.GetString(bytes));

        // The host still has it: the restore uses that one.
        rig.Laptop.Platform.OpenDialog = () => file;
        var restored = await rig.Laptop.PostAsync($"{path}/restore-file", new { requestId = "r1" });
        Assert.True(restored["started"]!.GetValue<bool>(), restored.ToJsonString());
        Assert.False(restored["imported"]!.GetValue<bool>());
        Assert.Equal(id, restored["backupId"]!.GetValue<string>());
        await WaitAsync(rig.Laptop, rig.EngineId, restored["jobId"]!.GetValue<string>());

        // Gone from the host: imported under its own id, then restored with the key only the job sees.
        using (var deleted = await rig.Laptop.Api.DeleteAsync($"api/engines/{rig.EngineId}/api/v1/vms/dev/backups/{id}?confirm=true"))
            Assert.Equal(HttpStatusCode.NoContent, deleted.StatusCode);
        var imported = await rig.Laptop.PostAsync($"{path}/restore-file", new { requestId = "r2" });
        Assert.True(imported["imported"]!.GetValue<bool>(), imported.ToJsonString());
        Assert.Equal(id, imported["backupId"]!.GetValue<string>());
        Assert.DoesNotContain(BackupKey, imported.ToJsonString());
        await WaitAsync(rig.Laptop, rig.EngineId, imported["jobId"]!.GetValue<string>());
        var stored = rig.Engine.Services.GetRequiredService<IBackupStore>();
        var back = await stored.GetAsync(id, CancellationToken.None);
        Assert.NotNull(back);
        Assert.Equal(BackupOrigins.Import, back!.Origin);
        Assert.True(back.IsComplete);
        Assert.Equal(Convert.ToHexStringLower(SHA256.HashData(payload)), back.Sha256);
        Assert.Contains(rig.Ssh.Calls, c => c.Input?.Contains(BackupKey) == true);
        Assert.DoesNotContain(rig.Ssh.Calls, c => c.Command.Contains(BackupKey));
        Assert.DoesNotContain(BackupKey, rig.Laptop.StateFileText());
    }

    [Fact]
    public async Task A_file_that_is_not_a_backup_or_that_this_account_cannot_open_never_reaches_the_engine()
    {
        await using var rig = await StartAsync();
        var path = $"api/engines/{rig.EngineId}/vms/dev/backups";
        var stored = rig.Engine.Services.GetRequiredService<IBackupStore>();

        // No open dialog here: 501.
        Assert.Equal("not-available", (await rig.Laptop.PostAsync($"{path}/restore-file", null, HttpStatusCode.NotImplemented))["code"]!.GetValue<string>());
        rig.Laptop.Platform.OpenDialog = () => null;
        Assert.True((await rig.Laptop.PostAsync($"{path}/restore-file", null))["cancelled"]!.GetValue<bool>());

        var junk = Path.Combine(rig.Laptop.Directory, "junk.cbak");
        var shaped = "{\"format\":\"construct-backup-file/1\",\"backupId\":\"" + new string('a', 32) + "\",\"vm\":\"dev\",\"createdAt\":\"2026-11-04T10:00:00Z\",";
        foreach (var text in new[]
                 {
                     "no newline at all", "{\"format\":\"other\"}\nxx", "not json\nxx",
                     // Fields of another JSON type: a number, an array or an object where the header holds a string.
                     shaped + "\"keys\":{\"backupId\":5}}\nxx",
                     shaped + "\"keys\":{\"backupId\":[\"" + new string('a', 32) + "\"]}}\nxx",
                     shaped + "\"keys\":[]}\nxx",
                     "{\"format\":\"construct-backup-file/1\",\"backupId\":7,\"vm\":\"dev\",\"keys\":{}}\nxx",
                     shaped + "\"sha256\":{},\"keys\":{\"backupId\":\"" + new string('a', 32) + "\"}}\nxx",
                     shaped + "\"keys\":{\"backupId\":\"" + new string('a', 32) + "\",\"recipients\":\"x\"}}\nxx",
                 })
        {
            await File.WriteAllTextAsync(junk, text);
            rig.Laptop.Platform.OpenDialog = () => junk;
            var refused = await rig.Laptop.PostAsync($"{path}/restore-file", null, HttpStatusCode.BadRequest);
            Assert.Equal("not-a-backup-file", refused["code"]!.GetValue<string>());
        }

        // A header whose keys name another backup is refused too.
        using var other = RSA.Create(3072);
        var id = Guid.NewGuid().ToString("n");
        var mismatched = new JsonObject
        {
            ["format"] = "construct-backup-file/1", ["backupId"] = id, ["vm"] = "dev", ["createdAt"] = "2026-11-04T10:00:00Z",
            ["keys"] = Keys(Guid.NewGuid().ToString("n"), other.ExportSubjectPublicKeyInfoPem()),
        };
        await File.WriteAllTextAsync(junk, mismatched.ToJsonString() + "\npayload");
        Assert.Equal("not-a-backup-file", (await rig.Laptop.PostAsync($"{path}/restore-file", null, HttpStatusCode.BadRequest))["code"]!.GetValue<string>());

        // A backup made for another account's key: refused before anything is imported.
        var foreign = new JsonObject
        {
            ["format"] = "construct-backup-file/1", ["backupId"] = id, ["vm"] = "dev", ["createdAt"] = "2026-11-04T10:00:00Z",
            ["keys"] = Keys(id, other.ExportSubjectPublicKeyInfoPem()),
        };
        await File.WriteAllTextAsync(junk, foreign.ToJsonString() + "\npayload");
        Assert.Equal("backup-key-not-held", (await rig.Laptop.PostAsync($"{path}/restore-file", null, HttpStatusCode.Conflict))["code"]!.GetValue<string>());
        Assert.Null(await stored.GetAsync(id, CancellationToken.None));

        // A file whose payload does not match its hash: the import is removed again.
        var publicPem = await rig.Laptop.Host.Agent.BackupPublicKeyAsync(CancellationToken.None);
        var corrupt = new JsonObject
        {
            ["format"] = "construct-backup-file/1", ["backupId"] = id, ["vm"] = "dev", ["createdAt"] = "2026-11-04T10:00:00Z",
            ["sha256"] = new string('0', 64), ["keys"] = Keys(id, publicPem),
        };
        await File.WriteAllTextAsync(junk, corrupt.ToJsonString() + "\npayload");
        Assert.Equal("backup-corrupt", (await rig.Laptop.PostAsync($"{path}/restore-file", null, HttpStatusCode.Conflict))["code"]!.GetValue<string>());
        Assert.Null(await stored.GetAsync(id, CancellationToken.None));

        // A bad backup id on save is refused before the dialog.
        rig.Laptop.Platform.SaveDialog = _ => junk;
        Assert.Equal("invalid-request", (await rig.Laptop.PostAsync($"{path}/NOT-AN-ID/save-file", null, HttpStatusCode.BadRequest))["code"]!.GetValue<string>());
        Assert.DoesNotContain(rig.Laptop.Platform.Picked, p => p.Dialog.StartsWith("save:", StringComparison.Ordinal));
    }

    [Fact]
    public async Task A_reinstall_from_a_stored_backup_gets_its_key_from_the_agent()
    {
        await using var rig = await StartAsync();
        var publicPem = await rig.Laptop.Host.Agent.BackupPublicKeyAsync(CancellationToken.None);
        var good = await StoreBackupAsync(rig.Engine, publicPem, RandomNumberGenerator.GetBytes(1000));
        using var other = RSA.Create(3072);
        var foreign = await StoreBackupAsync(rig.Engine, other.ExportSubjectPublicKeyInfoPem(), RandomNumberGenerator.GetBytes(1000));
        var jobs = $"api/engines/{rig.EngineId}/vms/dev/jobs";

        using (var refused = await rig.Laptop.Api.PostAsJsonAsync(jobs, new { kind = "reinstall", requestId = "a", backupMode = "existing", backupId = foreign }))
        {
            Assert.Equal(HttpStatusCode.Conflict, refused.StatusCode);
            Assert.Contains("backup-key-not-held", await refused.Content.ReadAsStringAsync());
        }

        using (var noId = await rig.Laptop.Api.PostAsJsonAsync(jobs, new { kind = "reinstall", requestId = "b", backupMode = "existing" }))
            Assert.Equal(HttpStatusCode.BadRequest, noId.StatusCode);

        using var started = await rig.Laptop.Api.PostAsJsonAsync(jobs, new { kind = "reinstall", requestId = "c", backupMode = "existing", backupId = good, commit = new string('a', 40),
            desired = new { projects = Array.Empty<string>(), settings = new { } } });
        var text = await started.Content.ReadAsStringAsync();
        Assert.True(started.StatusCode == HttpStatusCode.Accepted, text);
        Assert.DoesNotContain(BackupKey, text);
        var jobId = JsonNode.Parse(text)!["jobId"]!.GetValue<string>();
        var job = await rig.Laptop.GetAsync($"api/engines/{rig.EngineId}/api/v1/jobs/{jobId}");
        Assert.Equal("reinstall", job["kind"]!.GetValue<string>());
        Assert.DoesNotContain(BackupKey, job.ToJsonString());

        // It fails (this rig's payload opens with no key) before anything is deleted; its mode and backup are on record.
        await WaitAsync(rig.Laptop, rig.EngineId, jobId);
        var failed = await rig.Laptop.GetAsync($"api/engines/{rig.EngineId}/api/v1/jobs/{jobId}");
        Assert.Equal("failed", failed["state"]!.GetValue<string>());
        Assert.Equal(("existing", good), (failed["result"]!["backupMode"]!.GetValue<string>(), failed["result"]!["backupId"]!.GetValue<string>()));

        // The engine takes a retry of it only with the backup's key; the agent unwraps it again, so a plain retry starts.
        using (var direct = await rig.Laptop.Api.PostAsJsonAsync($"api/engines/{rig.EngineId}/api/v1/jobs/{jobId}/retry", new { }))
        {
            Assert.Equal(HttpStatusCode.BadRequest, direct.StatusCode);
            Assert.Contains("secrets.backupKey", await direct.Content.ReadAsStringAsync());
        }

        rig.Engine.WithSource();
        var retried = await rig.Laptop.PostAsync($"api/engines/{rig.EngineId}/jobs/{jobId}/retry", null, HttpStatusCode.Accepted);
        Assert.DoesNotContain(BackupKey, retried.ToJsonString());
        var retryId = retried["jobId"]!.GetValue<string>();
        await WaitAsync(rig.Laptop, rig.EngineId, retryId);
        var retry = await rig.Laptop.GetAsync($"api/engines/{rig.EngineId}/api/v1/jobs/{retryId}");
        Assert.Equal(("reinstall", "existing", good), (retry["kind"]!.GetValue<string>(), retry["result"]!["backupMode"]!.GetValue<string>(),
            retry["result"]!["backupId"]!.GetValue<string>()));
        Assert.DoesNotContain(BackupKey, retry.ToJsonString());
    }

    private static JsonObject Keys(string id, string publicPem)
    {
        using var recipient = RSA.Create();
        recipient.ImportFromPem(publicPem);
        return new JsonObject
        {
            ["format"] = "construct-backup-keys/1", ["backupId"] = id, ["createdAt"] = "2026-11-04T10:00:00Z",
            ["recipients"] = new JsonArray(new JsonObject
            {
                ["fingerprint"] = Convert.ToHexStringLower(SHA256.HashData(recipient.ExportSubjectPublicKeyInfo())), ["label"] = "Construct",
                ["wrapped"] = Convert.ToBase64String(recipient.Encrypt(Encoding.ASCII.GetBytes(BackupKey), RSAEncryptionPadding.OaepSHA256)),
            }),
        };
    }

    private static async Task<string> StoreBackupAsync(EngineHost engine, string publicPem, byte[] payload)
    {
        var id = Guid.NewGuid().ToString("n");
        var files = engine.Services.GetRequiredService<IBackupFiles>();
        await using (var partial = files.CreatePartial("alice", "dev", id)) await partial.WriteAsync(payload);
        files.Publish("alice", "dev", id);
        var now = DateTimeOffset.UtcNow;
        await engine.Services.GetRequiredService<IBackupStore>().InsertAsync(
            new ConfigBackup(id, "alice", "dev", "manual", BackupStates.Complete, now, now, payload.Length, Convert.ToHexStringLower(SHA256.HashData(payload)), null,
                Keys(id, publicPem).ToJsonString()), CancellationToken.None);
        return id;
    }

    private static async Task WaitAsync(TestAgent laptop, string engineId, string jobId)
    {
        var until = DateTime.UtcNow + TimeSpan.FromSeconds(60);
        while ((await laptop.GetAsync($"api/engines/{engineId}/api/v1/jobs/{jobId}"))["state"]!.GetValue<string>() is "queued" or "running")
        {
            Assert.True(DateTime.UtcNow < until, "The job did not end in time.");
            await Task.Delay(100);
        }
    }
}
