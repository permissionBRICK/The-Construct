using System.Text.Json;
using System.Text.RegularExpressions;
using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Api.Jobs;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Core.Services;

namespace Constructd.Api.Endpoints;

/// <summary>
/// Provisioning from the engine (design 7.3, 7.5): <c>POST /vms/{name}/jobs</c> starts a
/// <c>provision</c>, <c>reinstall</c> or <c>restore</c> job, <c>GET /vms/{name}/provision-status</c> answers what waits for the next one.
/// Owner or admin, user credentials, primaries only.
/// </summary>
public static partial class ProvisionEndpoints
{
    public static RouteGroupBuilder MapProvisionEndpoints(this RouteGroupBuilder api)
    {
        api.MapPost("/vms/{name}/jobs", SubmitAsync).RequireAuthorization(Policies.User).Audited("vm.provision")
            .Accepts<VmJobRequest>("application/json").Produces<VmJobAcceptedResponse>(StatusCodes.Status202Accepted).WithName("StartVmJob");
        api.MapGet("/vms/{name}/provision-status", StatusAsync).RequireAuthorization(Policies.User)
            .Produces<ProvisionStatusResponse>().WithName("GetVmProvisionStatus");
        api.MapPost("/jobs/{id}/retry", RetryAsync).RequireAuthorization(Policies.User).Audited("job.retry")
            .Accepts<JobRetryRequest>("application/json").Produces<VmJobAcceptedResponse>(StatusCodes.Status202Accepted).WithName("RetryJob");
        api.MapGet("/vms/{name}/desired", GetDesiredAsync).RequireAuthorization(Policies.User)
            .Produces<VmDesiredStateResponse>().WithName("GetVmDesiredState");
        api.MapPut("/vms/{name}/desired", SetDesiredAsync).RequireAuthorization(Policies.User).Audited("vm.desired")
            .Accepts<VmDesiredState>("application/json").Produces<VmDesiredStateResponse>().WithName("SetVmDesiredState");
        return api;
    }

    [GeneratedRegex(@"^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$")]
    private static partial Regex RequestIdPattern();

    [GeneratedRegex(@"^[A-Za-z0-9._-]{1,128}$")]
    private static partial Regex ProjectPattern();

    [GeneratedRegex(@"^[a-z_][a-z0-9_-]{0,31}$")]
    private static partial Regex UserPattern();

    [GeneratedRegex(@"^[A-Za-z0-9+/]*={0,2}$")]
    private static partial Regex Base64Pattern();

    private static async Task<IResult> SubmitAsync(string name, VmJobRequest request, HttpContext http, IVmRepository vms,
        ProvisionJobs provisioning, CancellationToken ct)
    {
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        if (request.Kind is not (JobKinds.Provision or JobKinds.Reinstall or JobKinds.Restore))
            return CodedProblems.Validation("kind", "Expected 'provision', 'reinstall' or 'restore'.");
        if (request.BackupMode is not null && (request.Kind != JobKinds.Reinstall || !ReinstallBackupModes.Valid(request.BackupMode)))
            return CodedProblems.Validation("backupMode", "Expected 'save', 'existing' or 'wipe', on a reinstall only.");
        // A restore, and a reinstall onto an existing backup, name the backup and bring its key.
        var withBackup = request.Kind == JobKinds.Restore || request.BackupMode == ReinstallBackupModes.Existing;
        if (withBackup && !BackupScript.IsBackupId(request.BackupId)) return CodedProblems.Validation("backupId", "Expected 32 lowercase hex digits.");
        if (withBackup && !BackupJobKey.IsIdentity(request.Secrets?.BackupKey))
            return CodedProblems.Validation("secrets.backupKey", "A restore needs the backup's key (AGE-SECRET-KEY-1...).");
        if (request.RequestId is null || !RequestIdPattern().IsMatch(request.RequestId)) return CodedProblems.Validation("requestId", "Expected 1-128 letters, digits, '.', '_', ':' or '-'.");
        if (request.Commit is not null && !SourceZipRules.ValidCommit(request.Commit)) return CodedProblems.Validation("commit", "Expected 40 lowercase hex digits.");
        if (Validate(request.Desired) is { } field) return CodedProblems.Validation(field, "Invalid value.");
        if (SecretBag(request.Secrets, withBackup, out var bag) is { } invalid) return invalid;
        return await StartAsync(vm, http, provisioning, new ProvisionSubmission(request.RequestId, request.Commit, Normalized(request.Desired),
            request.DeferProjectCommands == true, bag, request.Kind, withBackup ? request.BackupId : null, request.FreshImage == true,
            StartStopped: true, BackupMode: request.Kind == JobKinds.Reinstall ? request.BackupMode ?? ReinstallBackupModes.Save : null), ct);
    }

    /// <summary>The validated secrets of a request in a new RAM bag; a problem when one is malformed.</summary>
    internal static IResult? SecretBag(ProvisionSecretsRequest? secrets, bool restore, out JobSecretBag bag)
    {
        bag = new JobSecretBag();
        secrets ??= new ProvisionSecretsRequest();
        foreach (var (field, value) in new[] { ("secrets.vmTokenB64", secrets.VmTokenB64), ("secrets.gitCloneCredentialsB64", secrets.GitCloneCredentialsB64), ("secrets.serveWebTokenB64", secrets.ServeWebTokenB64) })
            if (value is not null && !Base64Pattern().IsMatch(value)) return CodedProblems.Validation(field, "Expected base64.");
        if (secrets.SudoPassword is { } pw && pw.Any(c => c is '\n' or '\r' or '\0')) return CodedProblems.Validation("secrets.sudoPassword", "Expected one line.");
        bag.Set(ProvisionScript.VmTokenVariable, secrets.VmTokenB64);
        bag.Set(ProvisionScript.CloneCredentialsVariable, secrets.GitCloneCredentialsB64);
        bag.Set(ProvisionScript.ServeWebTokenVariable, secrets.ServeWebTokenB64);
        bag.Set(ProvisionJob.SudoPasswordSecret, secrets.SudoPassword, base64: false);
        if (restore) bag.Set(ProvisionJob.BackupKeySecret, secrets.BackupKey, base64: false);
        return null;
    }

    /// <summary>A job a user asked for: a provision of a VM that is off starts it first (<see cref="ProvisionStart"/>).</summary>
    private static async Task<IResult> StartAsync(Vm vm, HttpContext http, ProvisionJobs provisioning, ProvisionSubmission submission, CancellationToken ct)
    {
        try
        {
            // The device that asked opens the job's repair, if it gets one (design 11.5).
            var (job, replayed) = await provisioning.SubmitAsync(vm, http.User.Actor(), submission with { Device = http.User.DeviceId() }, ct);
            CodedProblems.Audit(http, "vm.provision", vm.Owner, target: vm.Name, extra: $"kind={job.Kind}; job={job.Id}; replayed={replayed}");
            return Results.Accepted("/api/v1/jobs/" + job.Id, new VmJobAcceptedResponse(job.Id, job.Kind, replayed));
        }
        catch (ProvisionRequestException ex)
        {
            return await RefusedAsync(http, ex);
        }
    }

    /// <summary>What a provision request that was refused before a job existed answers.</summary>
    internal static async Task<IResult> RefusedAsync(HttpContext http, ProvisionRequestException ex)
    {
        if (ex.Code == "maintenance") return await MaintenanceFilter.RefusedAsync(http);
        return CodedProblems.Create(ex.Status, ex.Code, ex.Message, extra: ex.JobId is null ? null : new() { ["jobId"] = ex.JobId });
    }

    /// <summary>A job request id as <c>POST /vms/{name}/jobs</c> takes it.</summary>
    internal static bool ValidRequestId(string? id) => id is not null && RequestIdPattern().IsMatch(id);

    /// <summary>
    /// <c>POST /jobs/{id}/retry</c> (design 7.1): the same kind of job again for the same VM with its stored settings,
    /// for a failed <c>provision</c>, <c>reinstall</c> or <c>restore</c>. The job's own steps keep the reinstall and
    /// restore rules (the original backup, no restore run twice over the VM). Only the VM's latest such job can be
    /// retried, and once: a repeat answers the retry it started (<c>replayed</c>). A restore is sent its backup's key again; a reinstall
    /// keeps the backup mode and backup recorded with the failed job, and one from a stored backup is sent that backup's key again.
    /// </summary>
    private static async Task<IResult> RetryAsync(string id, JobRetryRequest? request, HttpContext http, IJobQueryStore history,
        IVmRepository vms, ProvisionJobs provisioning, CancellationToken ct)
    {
        var all = await history.ListAsync(ct);
        var failed = all.FirstOrDefault(j => j.Id == id);
        if (failed is null) return Problems.NotFound("Unknown job.");
        if (!http.User.IsAdmin() && !Ownership.SameName(http.User.NameOrEmpty(), failed.Owner)) return Problems.Forbidden("Job access refused.");
        if (!JobRetryRules.IsLifecycleKind(failed.Kind) || failed.VmName is null)
            return CodedProblems.Create(409, "not-retryable", $"A {failed.Kind} job cannot be retried.");
        if (failed.State != JobState.Failed) return CodedProblems.Create(409, "job-not-failed", "Only a failed job can be retried.");
        var vm = await vms.GetAsync(failed.VmName, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (JobRetryRules.Refusal(failed, vm, []) is { Code: "vm-changed" } changed) return CodedProblems.Create(changed.Status, changed.Code, changed.Message);
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;

        var requestId = JobRetryRules.RequestId(failed);
        if (JobRetryRules.Refusal(failed, vm, all) is { } refused) return CodedProblems.Create(refused.Status, refused.Code, refused.Message);
        string? backupId = null;
        string? backupMode = null;
        var stored = failed.Result is null ? (JsonElement?)null : JsonSerializer.SerializeToElement(failed.Result, ApiJson.Options) is { ValueKind: JsonValueKind.Object } r ? r : null;
        string? Field(string field) => stored is { } result && result.TryGetProperty(field, out var value) && value.ValueKind == JsonValueKind.String ? value.GetString() : null;
        if (failed.Kind == JobKinds.Reinstall)
        {
            // The same reinstall again: the mode and the backup recorded with the job from its start, never a fresh default.
            backupMode = Field("backupMode") ?? ReinstallBackupModes.Save;
            if (!ReinstallBackupModes.Valid(backupMode)) backupMode = ReinstallBackupModes.Save;
            if (backupMode == ReinstallBackupModes.Existing)
            {
                backupId = Field("backupId") ?? request?.BackupId;
                if (!BackupScript.IsBackupId(backupId)) return CodedProblems.Validation("backupId", "The failed reinstall does not name its backup; send it in 'backupId'.");
                if (!BackupJobKey.IsIdentity(request?.Secrets?.BackupKey))
                    return CodedProblems.Validation("secrets.backupKey", "A reinstall from a stored backup needs that backup's key (AGE-SECRET-KEY-1...).");
            }
        }
        if (failed.Kind == JobKinds.Restore)
        {
            backupId = Field("backupId");
            // A restore cut off before it ran (an engine restart) has no result; the caller names the backup again.
            backupId ??= request?.BackupId;
            if (!BackupScript.IsBackupId(backupId)) return CodedProblems.Validation("backupId", "The failed restore does not name its backup; send it in 'backupId'.");
            if (!BackupJobKey.IsIdentity(request?.Secrets?.BackupKey))
                return CodedProblems.Validation("secrets.backupKey", "A restore needs the backup's key (AGE-SECRET-KEY-1...).");
        }
        var withKey = failed.Kind == JobKinds.Restore || backupMode == ReinstallBackupModes.Existing;
        if (SecretBag(request?.Secrets, withKey, out var bag) is { } invalid) return invalid;
        return await StartAsync(vm, http, provisioning, new ProvisionSubmission(requestId, null, null, false, bag, failed.Kind, backupId, StartStopped: true,
            BackupMode: backupMode), ct);
    }

    private static async Task<(Vm? Vm, IResult? Denied)> PrimaryAsync(string name, HttpContext http, IVmRepository vms, CancellationToken ct)
    {
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return (null, Problems.NotFound("Unknown VM."));
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return (null, denied);
        if (vm.Kind != VmKind.Primary) return (null, LifecycleEndpoints.Problem("not-a-primary"));
        return (vm, null);
    }

    /// <summary><c>GET /vms/{name}/desired</c>: the settings the next provision uses; all null before any are stored.</summary>
    private static async Task<IResult> GetDesiredAsync(string name, HttpContext http, IVmRepository vms, IVmDesiredStateSource desired, CancellationToken ct)
    {
        var (vm, denied) = await PrimaryAsync(name, http, vms, ct);
        if (vm is null) return denied!;
        return Results.Ok(VmDesiredStateResponse.From(await desired.GetDesiredForAsync(vm, ct)));
    }

    /// <summary>
    /// <c>PUT /vms/{name}/desired</c>: stores the settings for the next provision and changes nothing in the VM;
    /// <c>provision-status</c> then reports that a change waits (design 7.5). A changed T3 Code proxy address is written into the running VM at once (<see cref="T3ProxyUrlLive"/>). With
    /// <paramref name="applyT3CodeProxyUrl"/> the client says the user submitted the address now (set, the same one
    /// again, or cleared): it is written into the VM even when the stored one is the same, so clearing an address the
    /// guest holds on its own and retrying a write that failed both reach the VM. An omitted address is then a clear.
    /// </summary>
    private static async Task<IResult> SetDesiredAsync(string name, VmDesiredState body, HttpContext http, IVmRepository vms,
        IVmDesiredStateSource desired, IClock clock, T3ProxyUrlLive t3Proxy,
        bool? applyT3CodeProxyUrl, CancellationToken ct)
    {
        var (vm, denied) = await PrimaryAsync(name, http, vms, ct);
        if (vm is null) return denied!;
        if (vm.Deleting) return LifecycleEndpoints.Problem("vm-deleting");
        if (Validate(body) is { } field) return CodedProblems.Validation(field["desired.".Length..], "Invalid value.");
        var explicitProxy = applyT3CodeProxyUrl == true;
        if (explicitProxy && body.Settings.T3CodeProxyUrl is null) body = body with { Settings = body.Settings with { T3CodeProxyUrl = "" } };
        body = Normalized(body)!;
        var before = (await desired.GetDesiredForAsync(vm, ct))?.Desired.Settings.T3CodeProxyUrl;
        var state = new StoredDesiredState(body, ProvisionScript.DesiredHash(body), clock.UtcNow, http.User.Actor(), vm.Created);
        await desired.SetDesiredAsync(vm.Name, state, ct);
        http.SetAuditDetail("hash=" + state.Hash[..12] + (explicitProxy ? " t3-proxy=apply" : ""));
        bool? applied = body.Settings.T3CodeProxyUrl is { } proxy && (explicitProxy || proxy != (before ?? ""))
            ? await t3Proxy.ApplyAsync(vm, proxy, ct)
            : null;
        return Results.Ok(VmDesiredStateResponse.From(state) with { T3CodeProxyUrlApplied = applied });
    }

    /// <summary>The desired state with its T3 Code proxy address in normal form; call after <see cref="Validate"/>.</summary>
    internal static VmDesiredState? Normalized(VmDesiredState? desired) =>
        desired?.Settings.T3CodeProxyUrl is { } proxy
            ? desired with { Settings = desired.Settings with { T3CodeProxyUrl = T3ProxyUrl.Normalize(proxy) } }
            : desired;

    /// <summary>Only what reaches a shell needs a pattern; every other value is single-quoted there.</summary>
    internal static string? Validate(VmDesiredState? desired)
    {
        if (desired is null) return null;
        if (desired.Settings is null) return "desired.settings";
        if (desired.Projects is null || desired.Projects.Any(p => p is null || !ProjectPattern().IsMatch(p))) return "desired.projects";
        if (desired.Settings.SeedUser is { } user && !UserPattern().IsMatch(user)) return "desired.settings.seedUser";
        if (desired.Settings.ExternalSshPort is < 1 or > 65535) return "desired.settings.externalSshPort";
        if (desired.Settings.GitCloneSkipHostsB64 is { } skip && !Base64Pattern().IsMatch(skip)) return "desired.settings.gitCloneSkipHostsB64";
        if (desired.CodingAgents is { } agents && !CodingAgents.Valid(agents)) return "desired.codingAgents";
        if (desired.Settings.SwapSizeGb is { } swap && !ProvisionScript.IsSwapSize(swap)) return "desired.settings.swapSizeGb";
        if (desired.Settings.HistoryRetentionDays is { } days && !ProvisionScript.IsHistoryRetention(days)) return "desired.settings.historyRetentionDays";
        if (desired.Settings.T3CodeProxyUrl is { } proxy && T3ProxyUrl.Normalize(proxy) is null) return "desired.settings.t3CodeProxyUrl";
        return null;
    }

    private static async Task<IResult> StatusAsync(string name, HttpContext http, IVmRepository vms, IVmDesiredStateSource desired,
        IVmAppliedStateStore applied, IReleaseInfo release, PrimaryCpuSettings cpu, PrimaryMemorySettings memory, CancellationToken ct)
    {
        var vm = await vms.GetAsync(name, ct);
        if (vm is null) return Problems.NotFound("Unknown VM.");
        if (await LifecycleEndpoints.AuthorizeAsync(vm, http, true, ct) is { } denied) return denied;
        if (vm.Kind != VmKind.Primary) return LifecycleEndpoints.Problem("not-a-primary");
        var want = await desired.GetDesiredForAsync(vm, ct);
        var have = await applied.GetAppliedAsync(vm.Name, ct);
        var available = SourceZipRules.ValidCommit(release.Installed.Commit) ? release.Installed.Commit : null;
        var cpuSetting = await cpu.GetAsync(vm, ct);
        var memorySetting = await memory.GetAsync(vm, ct);
        int? pendingCpu = cpuSetting is not null && cpuSetting.Cpus != vm.Cpu ? cpuSetting.Cpus : null;
        int? pendingRam = memorySetting is not null && memorySetting.RamGb != vm.RamGb ? memorySetting.RamGb : null;
        return Results.Ok(new ProvisionStatusResponse(
            // Stored settings the guest has not been provisioned with yet wait too, also before the first run.
            SettingsChanged: want is not null && want.Hash != have?.DesiredHash,
            NewerPayload: available is not null && have?.Commit is { } commit && !string.Equals(commit, available, StringComparison.OrdinalIgnoreCase),
            HardwareChanged: pendingCpu is not null || pendingRam is not null,
            want?.Hash, available, have, pendingCpu, pendingRam));
    }
}
