using System.Text;
using System.Text.Json.Nodes;
using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Api.Profiles;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Store.Records;
using Constructd.Sync.Replica;
using Microsoft.AspNetCore.Authorization;
using Microsoft.AspNetCore.Mvc;

namespace Constructd.Api.Endpoints;

/// <summary>
/// Project profiles through the engine (docs/plans/construct-platform-design.md 9.3, 9.6, 10.1). A
/// VM writes with its own token into its owner's profiles; a device submits its edit to an engine
/// (devices never merge, S9) and reads profiles and open conflicts here.
/// </summary>
public static class ProfileEndpoints
{
    public static RouteGroupBuilder MapProfileEndpoints(this RouteGroupBuilder api)
    {
        // ---- a VM, with its own token ----
        api.MapPut("/vms/{name}/profiles/{profile}", PutFromVmAsync)
            .RequireAuthorization(Policies.VmToken).Audited("vm.profile.write").WithName("PutVmProfile").Produces<ProfileWriteResponse>();
        api.MapDelete("/vms/{name}/profiles/{profile}", DeleteFromVmAsync)
            .RequireAuthorization(Policies.VmToken).Audited("vm.profile.delete").WithName("DeleteVmProfile").Produces<ProfileWriteResponse>();
        api.MapGet("/vms/{name}/profile-conflicts", VmConflictsAsync)
            .RequireAuthorization(Policies.VmToken).WithName("ListVmProfileConflicts").Produces<List<ProfileConflictResponse>>();
        api.MapPost("/vms/{name}/profile-conflicts/{id}/resolve", ResolveFromVmAsync)
            .RequireAuthorization(Policies.VmToken).Audited("vm.profile.resolve").WithName("ResolveVmProfileConflict").Produces<ProfileWriteResponse>();

        // ---- a device ----
        api.MapGet("/profiles", ListAsync)
            .RequireAuthorization(Policies.User).WithName("ListProfiles").Produces<List<ProfileSummary>>()
            .WithDescription("The account's profiles with their revisions. With includeDeleted=true the deleted ones too, as tombstones (deleted: true) at the revision of their deletion, so a client can tell a deletion from a profile it has not heard of.");
        api.MapGet("/profiles/{profile}", GetAsync)
            .RequireAuthorization(Policies.User).WithName("GetProfile").Produces<ProfileResponse>();
        api.MapPut("/profiles/{profile}", PutFromDeviceAsync)
            .RequireAuthorization(Policies.User).Audited("profile.write", "profile").WithName("PutProfile").Produces<ProfileWriteResponse>();
        api.MapDelete("/profiles/{profile}", DeleteFromDeviceAsync)
            .RequireAuthorization(Policies.User).Audited("profile.delete", "profile").WithName("DeleteProfile").Produces<ProfileWriteResponse>();
        api.MapPost("/profiles/{profile}/upstream", UpstreamFromDeviceAsync)
            .RequireAuthorization(Policies.User).Audited("profile.upstream", "profile").WithName("ApplyUpstreamProfile").Produces<UpstreamApplyResponse>()
            .WithDescription("A device's new version of the file an upstream config repo tracks for this profile (design 9.7): merged with the stored base, written with the new base in one batch, or held as a conflict. A retry of the same operation or commit changes nothing.");
        api.MapPost("/profiles/sync", SyncFromDeviceAsync)
            .RequireAuthorization(Policies.User).Audited("profile.sync").WithName("SyncProfiles").Produces<ProfileSyncResponse>()
            .WithDescription("Syncs the calling device's account at once, and no other account: reads the projects folders of its running primary VMs on this engine, pushes and pulls the store, writes changed profiles back, and counts the profiles and open conflicts. 409 not-participating when this engine holds no replica of the account; 503 store-unavailable when the account's store could not be reached (the edits read stay queued).");
        api.MapGet("/profile-conflicts", DeviceConflictsAsync)
            .RequireAuthorization(Policies.User).WithName("ListProfileConflicts").Produces<List<ProfileConflictResponse>>();
        api.MapPost("/profile-conflicts/{id}/resolve", ResolveFromDeviceAsync)
            .RequireAuthorization(Policies.User).Audited("profile.resolve", "id").WithName("ResolveProfileConflict").Produces<ProfileWriteResponse>()
            .WithDescription("Resolves an open conflict with the resolved profile, or with delete: true in favour of the deletion (the profile's tombstone and the closing of the conflict in one batch). Exactly one of profile and delete.");
        return api;
    }

    // ---- VM routes ------------------------------------------------------------------------------

    /// <summary>The VM of the route, when the caller is that VM's own token.</summary>
    private static async Task<(Vm? Vm, IResult? Failure)> OwnVmAsync(HttpContext http, string name, IVmRepository vms, IAuthorizationService authorization, CancellationToken ct)
    {
        var lookup = await ApiHelpers.ResolveVmAsync(http, vms, authorization, name, Policies.VmSelfOrOwnerOrAdmin, ct);
        if (!lookup.Ok) return (null, lookup.Failure);
        if (!string.Equals(http.User.VmTokenName(), lookup.Vm!.Name, StringComparison.Ordinal))
            return (null, Problems.Forbidden($"Only VM '{name}' writes its profiles here."));
        return ApiHelpers.FenceDeleting(lookup.Vm) is { } fenced ? (null, fenced) : (lookup.Vm, null);
    }

    private static async Task<IResult> PutFromVmAsync(string name, string profile, [FromBody] ProfileWriteRequest? request, HttpContext http,
        IVmRepository vms, IAuthorizationService authorization, ProfileSync sync, CancellationToken ct)
    {
        var (vm, failure) = await OwnVmAsync(http, name, vms, authorization, ct);
        if (vm is null) return failure!;
        if (request?.Profile is null) return CodedProblems.Validation("profile", "A body with the profile is required.");
        return Answer(await sync.SubmitAsync(vm.Owner, profile, request.Profile, request.BaseRevision, sync.VmOrigin(vm.Name), vm, ct));
    }

    private static async Task<IResult> DeleteFromVmAsync(string name, string profile, long? baseRevision, HttpContext http,
        IVmRepository vms, IAuthorizationService authorization, ProfileSync sync, CancellationToken ct)
    {
        var (vm, failure) = await OwnVmAsync(http, name, vms, authorization, ct);
        if (vm is null) return failure!;
        return Answer(await sync.SubmitAsync(vm.Owner, profile, null, baseRevision, sync.VmOrigin(vm.Name), vm, ct));
    }

    private static async Task<IResult> VmConflictsAsync(string name, HttpContext http, IVmRepository vms, IAuthorizationService authorization, ProfileSync sync, CancellationToken ct)
    {
        var (vm, failure) = await OwnVmAsync(http, name, vms, authorization, ct);
        if (vm is null) return failure!;
        if (sync.Replica(vm.Owner) is not { } replica) return TypedResults.Ok(new List<ProfileConflictResponse>());
        return TypedResults.Ok((await sync.ConflictsForAsync(replica, vm, ct)).Select(ToResponse).ToList());
    }

    private static async Task<IResult> ResolveFromVmAsync(string name, string id, [FromBody] ProfileResolveRequest? request, HttpContext http,
        IVmRepository vms, IAuthorizationService authorization, ProfileSync sync, CancellationToken ct)
    {
        var (vm, failure) = await OwnVmAsync(http, name, vms, authorization, ct);
        if (vm is null) return failure!;
        if (ResolveBodyProblem(request) is { } problem) return problem;
        return Answer(await sync.ResolveAsync(vm.Owner, id, request!.Profile, sync.VmOrigin(vm.Name), vm, ct));
    }

    // ---- device routes --------------------------------------------------------------------------

    /// <summary>Profiles are contents: only a device reads or writes them (as <c>GET /sync/records</c>).</summary>
    private static (string Account, string DeviceId)? Device(HttpContext http) =>
        http.User.FindFirst(DeviceAuthenticationHandler.DeviceClaim)?.Value is { Length: > 0 } device ? (http.User.NameOrEmpty(), device) : null;

    private static IResult DevicesOnly() => CodedProblems.Create(403, "devices-only", "Profiles are read and written by devices.");

    private static async Task<IResult> ListAsync(bool? includeDeleted, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (sync.Replica(device.Account) is not { } replica) return TypedResults.Ok(new List<ProfileSummary>());
        return TypedResults.Ok((await replica.RecordsAsync(RecordKinds.Profile, ct)).Where(r => includeDeleted == true || !r.Deleted)
            .Select(r => new ProfileSummary(r.Id["profile:".Length..], r.Revision, r.Deleted)).ToList());
    }

    private static async Task<IResult> GetAsync(string profile, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (sync.Replica(device.Account) is not { } replica || await replica.GetAsync(EngineReplica.ProfileId(profile), ct) is not { Deleted: false, Value: JsonObject value } record)
            return Problems.NotFound($"No profile named '{profile}'.");
        return TypedResults.Ok(new ProfileResponse(profile, record.Revision, (JsonObject)value.DeepClone()));
    }

    private static async Task<IResult> PutFromDeviceAsync(string profile, [FromBody] ProfileWriteRequest? request, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (request?.Profile is null) return CodedProblems.Validation("profile", "A body with the profile is required.");
        return Answer(await sync.SubmitAsync(device.Account, profile, request.Profile, request.BaseRevision, ProfileSync.DeviceOrigin(device.DeviceId), null, ct));
    }

    private static async Task<IResult> DeleteFromDeviceAsync(string profile, long? baseRevision, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        return Answer(await sync.SubmitAsync(device.Account, profile, null, baseRevision, ProfileSync.DeviceOrigin(device.DeviceId), null, ct));
    }

    private static async Task<IResult> SyncFromDeviceAsync(HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        (int Vms, int Profiles, int Conflicts)? done;
        try
        {
            done = await sync.SyncNowAsync(device.Account, ct);
        }
        catch (Constructd.Store.Client.StoreUnavailableException)
        {
            return CodedProblems.Create(503, "store-unavailable", "The account's store is not reachable; the edits read stay queued. Sync again later.");
        }

        if (done is not { } result)
            return CodedProblems.Create(409, "not-participating", "No device has granted this engine the record key of this account, or its store is elsewhere.");
        return TypedResults.Ok(new ProfileSyncResponse(result.Vms, result.Profiles, result.Conflicts));
    }

    private static async Task<IResult> DeviceConflictsAsync(HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (sync.Replica(device.Account) is not { } replica) return TypedResults.Ok(new List<ProfileConflictResponse>());
        return TypedResults.Ok((await replica.ConflictsAsync(ct)).Select(ToResponse).ToList());
    }

    private static async Task<IResult> ResolveFromDeviceAsync(string id, [FromBody] ProfileResolveRequest? request, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (ResolveBodyProblem(request) is { } problem) return problem;
        return Answer(await sync.ResolveAsync(device.Account, id, request!.Profile, ProfileSync.DeviceOrigin(device.DeviceId), null, ct));
    }

    /// <summary>A resolve names exactly one of the resolved profile and <c>delete: true</c>.</summary>
    private static IResult? ResolveBodyProblem(ProfileResolveRequest? request)
    {
        var delete = request?.Delete == true;
        if (request?.Profile is null && !delete) return CodedProblems.Validation("profile", "A body with the resolved profile, or delete: true, is required.");
        if (request!.Profile is not null && delete) return CodedProblems.Validation("delete", "Send either the resolved profile or delete: true, not both.");
        return null;
    }

    private static async Task<IResult> UpstreamFromDeviceAsync(string profile, [FromBody] UpstreamApplyRequest? request, HttpContext http, ProfileSync sync, CancellationToken ct)
    {
        if (Device(http) is not { } device) return DevicesOnly();
        if (request?.Content is null) return CodedProblems.Validation("content", "The upstream file's content is required.");
        if (request.OperationId is not { Length: > 0 and <= 128 } operation) return CodedProblems.Validation("operationId", "An operation id of 1 to 128 characters is required.");
        if (Constructd.Sync.Profiles.UpstreamUrls.Refused(request.Url))
            return CodedProblems.Validation("url", "A git URL is required, without a password (the credential helper supplies it).");
        if (request.Path is not { Length: > 0 and <= 512 } path || path.StartsWith('/') || path.Contains("..", StringComparison.Ordinal))
            return CodedProblems.Validation("path", "The file's path in the repository is required.");
        if (request.Commit is not { Length: <= 64 } commit || !commit.All(Uri.IsHexDigit))
            return CodedProblems.Validation("commit", "The upstream commit is a hex object id (empty when not known).");
        if (request.Ref is { Length: > 255 }) return CodedProblems.Validation("ref", "The ref is at most 255 characters.");
        if (request.Base is { Content: null }) return CodedProblems.Validation("base", "A base carries its content.");

        var version = new UpstreamVersion(operation, request.Url!.Trim(), path, request.Ref, commit.ToLowerInvariant(), request.Content, request.Import == true);
        var known = request.Base is { Content: { } content } b ? new UpstreamBase(b.Commit, content) : null;
        return await sync.ApplyUpstreamAsync(device.Account, profile, version, known, ProfileSync.DeviceOrigin(device.DeviceId), ct) switch
        {
            UpstreamOutcome.Unchanged => TypedResults.Ok(new UpstreamApplyResponse("unchanged", null, null, null)),
            UpstreamOutcome.Applied a => TypedResults.Ok(new UpstreamApplyResponse("merged", a.ProfileRevision, null, null)),
            UpstreamOutcome.Conflict c => TypedResults.Ok(new UpstreamApplyResponse("conflict", null, c.ConflictId, c.Fields)),
            UpstreamOutcome.Waiting w => TypedResults.Ok(new UpstreamApplyResponse("waiting", null, w.ConflictId, null)),
            UpstreamOutcome.Dropped => TypedResults.Ok(new UpstreamApplyResponse("dropped", null, null, null)),
            UpstreamOutcome.Refused r => CodedProblems.Create(r.Code switch
            {
                "invalid-name" or "invalid-profile" => 400,
                "store-unavailable" => 503,
                _ => 409,
            }, r.Code, r.Message),
            _ => throw new InvalidOperationException(),
        };
    }

    // ---- answers --------------------------------------------------------------------------------

    public static ProfileConflictResponse ToResponse(ConflictView conflict) => new(
        conflict.Id, conflict.ProfileId["profile:".Length..], conflict.ProfileRevision, conflict.Fields,
        conflict.Value["base"]?.DeepClone(), conflict.Value["ours"]?.DeepClone(), conflict.Value["theirs"]?.DeepClone(), conflict.Value["merged"]?.DeepClone());

    public static ProfileConflictNotice ToNotice(ConflictView conflict) => new(conflict.Id, conflict.ProfileId["profile:".Length..], conflict.Fields);

    private static IResult Answer(ProfileWriteOutcome outcome) => outcome switch
    {
        ProfileWriteOutcome.Written w => TypedResults.Ok(new ProfileWriteResponse(w.Queued ? "queued" : "written", w.Revision,
            w.File is null ? null : Encoding.UTF8.GetString(w.File), null, null)),
        ProfileWriteOutcome.Conflict c => TypedResults.Ok(new ProfileWriteResponse("conflict", null, null, c.ConflictId, c.Fields)),
        ProfileWriteOutcome.Refused r => CodedProblems.Create(r.Status, r.Code, r.Message),
        _ => throw new InvalidOperationException(),
    };

    private static IResult Answer(ProfileResolveOutcome outcome) => outcome switch
    {
        ProfileResolveOutcome.Resolved r => TypedResults.Ok(new ProfileWriteResponse("written", r.Revision, r.File is null ? null : Encoding.UTF8.GetString(r.File), null, null)),
        ProfileResolveOutcome.AlreadyClosed => TypedResults.Ok(new ProfileWriteResponse("closed", null, null, null, null)),
        ProfileResolveOutcome.Recomputed c => TypedResults.Ok(new ProfileWriteResponse("recomputed", null, null, c.ConflictId, null)),
        ProfileResolveOutcome.Refused r => CodedProblems.Create(r.Status, r.Code, r.Message),
        _ => throw new InvalidOperationException(),
    };
}
