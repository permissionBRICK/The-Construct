using System.Net;
using System.Net.Http.Headers;
using System.Net.Http.Json;
using System.Text.Json.Nodes;

namespace Constructd.Tests.Backups;

/// <summary><c>/vms/{name}/backups/import</c>: a backup saved on a device comes back to the host under its own id.</summary>
public sealed class BackupImportTests
{
    private static async Task<(HttpStatusCode, JsonObject?)> SendAsync(HttpClient client, HttpMethod method, string url, HttpContent? content)
    {
        using var request = new HttpRequestMessage(method, url) { Content = content };
        using var response = await client.SendAsync(request);
        var text = await response.Content.ReadAsStringAsync();
        return (response.StatusCode, text.Length > 0 && text.TrimStart().StartsWith('{') ? JsonNode.Parse(text) as JsonObject : null);
    }

    private static ByteArrayContent Payload(byte[] bytes)
    {
        var content = new ByteArrayContent(bytes);
        content.Headers.ContentType = new MediaTypeHeaderValue("application/octet-stream");
        return content;
    }

    [Fact]
    public async Task The_owner_brings_a_saved_backup_back_under_its_own_id()
    {
        using var h = await BackupHarness.CreateAsync();
        var id = Guid.NewGuid().ToString("n");
        var payload = new byte[4096];
        Random.Shared.NextBytes(payload);

        using var opened = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = payload.Length });
        Assert.Equal(HttpStatusCode.Created, opened.StatusCode);
        Assert.Equal("imported", (await opened.Content.ReadFromJsonAsync<JsonObject>())!["kind"]!.GetValue<string>());

        // The guest's routes do not feed an import, nor does the import route feed the guest's sessions.
        Assert.Equal(HttpStatusCode.Conflict, await h.PutKeysAsync(id));
        var (keys, _) = await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/keys", BackupHarness.Json(BackupHarness.Keys(id)));
        Assert.Equal(HttpStatusCode.NoContent, keys);
        var (uploaded, _) = await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/content", Payload(payload));
        Assert.Equal(HttpStatusCode.OK, uploaded);

        var backup = await h.Store.GetAsync(id, default);
        Assert.NotNull(backup);
        Assert.True(backup!.IsComplete);
        Assert.Equal(payload.Length, backup.SizeBytes);
        using var download = await h.Alice.GetAsync($"/api/v1/vms/dev/backups/{id}/content");
        Assert.Equal(payload, await download.Content.ReadAsByteArrayAsync());

        // Brought back again while the host still has it: restore that one instead.
        using var again = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = payload.Length });
        Assert.Equal(HttpStatusCode.Conflict, again.StatusCode);
        Assert.Contains("backup-exists", await again.Content.ReadAsStringAsync(), StringComparison.Ordinal);
    }

    [Fact]
    public async Task An_import_whose_payload_does_not_match_its_digest_is_refused_before_it_completes_or_rotates()
    {
        using var h = await BackupHarness.CreateAsync();
        var kept = await h.BackupAsync();
        var stateBefore = await h.Store.GetVmAsync("alice", "dev", default);
        var id = Guid.NewGuid().ToString("n");
        var payload = new byte[4096];
        Random.Shared.NextBytes(payload);
        var other = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(new byte[] { 1, 2, 3 }));

        using var badDigest = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = payload.Length, sha256 = "xyz" });
        Assert.Equal(HttpStatusCode.BadRequest, badDigest.StatusCode);
        using var opened = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = payload.Length, sha256 = other });
        Assert.Equal(HttpStatusCode.Created, opened.StatusCode);
        var (keys, _) = await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/keys", BackupHarness.Json(BackupHarness.Keys(id)));
        Assert.Equal(HttpStatusCode.NoContent, keys);
        var (uploaded, body) = await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/content", Payload(payload));

        Assert.Equal(HttpStatusCode.Conflict, uploaded);
        Assert.Equal("backup-corrupt", body!["code"]!.GetValue<string>());
        // Nothing completed, nothing of the schedule moved, and the backup already there is still there.
        Assert.Null(await h.Store.GetAsync(id, default));
        Assert.Empty(h.Files("*" + id + "*"));
        Assert.NotNull(await h.Store.GetAsync(kept, default));
        Assert.Equal(stateBefore?.LastSuccessAt, (await h.Store.GetVmAsync("alice", "dev", default))?.LastSuccessAt);
        Assert.Equal(stateBefore?.LastFailure, (await h.Store.GetVmAsync("alice", "dev", default))?.LastFailure);

        // The same file with its own digest comes back.
        var digest = Convert.ToHexStringLower(System.Security.Cryptography.SHA256.HashData(payload));
        using var again = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = payload.Length, sha256 = digest });
        Assert.Equal(HttpStatusCode.Created, again.StatusCode);
        Assert.Equal(HttpStatusCode.NoContent, (await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/keys", BackupHarness.Json(BackupHarness.Keys(id)))).Item1);
        Assert.Equal(HttpStatusCode.OK, (await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{id}/import/content", Payload(payload))).Item1);
        Assert.True((await h.Store.GetAsync(id, default))!.IsComplete);
    }

    [Fact]
    public async Task The_guest_cannot_abandon_an_import_its_owner_opened()
    {
        using var h = await BackupHarness.CreateAsync();
        var id = Guid.NewGuid().ToString("n");
        using var opened = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = 10 });
        Assert.Equal(HttpStatusCode.Created, opened.StatusCode);

        using var byGuest = await h.Guest.DeleteAsync($"/api/v1/vms/dev/backups/{id}");
        Assert.Equal(HttpStatusCode.NotFound, byGuest.StatusCode);
        Assert.NotNull(await h.Store.GetAsync(id, default));
        using var byOwner = await h.Alice.DeleteAsync($"/api/v1/vms/dev/backups/{id}");
        Assert.Equal(HttpStatusCode.NoContent, byOwner.StatusCode);
        Assert.Null(await h.Store.GetAsync(id, default));
    }

    [Fact]
    public async Task An_import_is_refused_to_others_and_for_bad_requests()
    {
        using var h = await BackupHarness.CreateAsync();
        var id = Guid.NewGuid().ToString("n");
        using var bob = await h.Bob.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = 10 });
        Assert.True(bob.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.NotFound, bob.StatusCode.ToString());
        using var guest = await h.Guest.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id, estimatedBytes = 10 });
        Assert.True(guest.StatusCode is HttpStatusCode.Forbidden or HttpStatusCode.Unauthorized, guest.StatusCode.ToString());
        using var badId = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = "../x", estimatedBytes = 10 });
        Assert.Equal(HttpStatusCode.BadRequest, badId.StatusCode);
        using var noSize = await h.Alice.PostAsJsonAsync("/api/v1/vms/dev/backups/import", new { backupId = id });
        Assert.Equal(HttpStatusCode.BadRequest, noSize.StatusCode);

        // A guest session is not fed through the import routes.
        var session = await h.OpenIdAsync();
        var (keys, _) = await SendAsync(h.Alice, HttpMethod.Put, $"/api/v1/vms/dev/backups/{session}/import/keys", BackupHarness.Json(BackupHarness.Keys(session)));
        Assert.Equal(HttpStatusCode.Conflict, keys);
    }
}
