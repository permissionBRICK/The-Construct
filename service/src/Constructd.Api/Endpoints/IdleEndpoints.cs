using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Microsoft.AspNetCore.Authorization;

namespace Constructd.Api.Endpoints;

/// <summary>
/// Idle policy and the in-guest activity heartbeat (plan §4.7). The policy is the user's to set
/// (within the admin cap); the heartbeat is posted by the guest with its scoped token.
/// </summary>
public static class IdleEndpoints
{
    public static RouteGroupBuilder MapIdleEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/vms/{name}/idle-policy", GetPolicyAsync)
            .RequireAuthorization(Policies.User)
            .WithName("GetIdlePolicy").Produces<IdlePolicyResponse>();

        api.MapPut("/vms/{name}/idle-policy", PutPolicyAsync)
            .RequireAuthorization(Policies.User)
            .Audited("vm.idle-policy")
            .WithName("PutIdlePolicy").Produces<IdlePolicyResponse>();

        // Guest telemetry accepts the VM's scoped token, as does usage intake.
        api.MapPost("/vms/{name}/activity", PostActivityAsync)
            .RequireAuthorization(Policies.VmScoped)
            .Audited("vm.activity", auditSuccess: false)
            .WithName("PostActivity");

        return api;
    }

    private static async Task<IResult> GetPolicyAsync(
        string name,
        HttpContext http,
        IVmRepository repository,
        IAuthorizationService authorization,
        IIdlePolicyResolver idleResolver,
        CancellationToken cancellationToken)
    {
        var lookup = await ApiHelpers.ResolveVmAsync(http, repository, authorization, name,
            Policies.VmOwnerOrAdmin, cancellationToken).ConfigureAwait(false);

        if (!lookup.Ok)
        {
            return lookup.Failure!;
        }

        // Report the effective policy: the host or user cap may have been lowered after it was stored.
        var idle = await idleResolver.ResolveForOwnerAsync(lookup.Vm!.Owner, cancellationToken).ConfigureAwait(false);
        var stored = lookup.Vm!.IdlePolicy;
        var effective = IdlePolicyRules.Clamp(stored, idle);
        return TypedResults.Ok(ApiHelpers.ToResponse(effective, idle, clamped: effective != stored));
    }

    private static async Task<IResult> PutPolicyAsync(
        string name,
        IdlePolicyRequest? request,
        HttpContext http,
        IVmRepository repository,
        IAuthorizationService authorization,
        IIdlePolicyResolver idleResolver,
        CancellationToken cancellationToken)
    {
        var lookup = await ApiHelpers.ResolveVmAsync(http, repository, authorization, name,
            Policies.VmOwnerOrAdmin, cancellationToken).ConfigureAwait(false);

        if (!lookup.Ok)
        {
            return lookup.Failure!;
        }

        if (ApiHelpers.FenceDeleting(lookup.Vm!) is { } fenced)
        {
            http.SetAuditDetail("vm is being deleted");
            return fenced;
        }

        if (request is null)
        {
            return Problems.BadRequest("A body with 'timeoutMinutes' and 'action' is required.");
        }

        var idle = await idleResolver.ResolveForOwnerAsync(lookup.Vm!.Owner, cancellationToken).ConfigureAwait(false);
        if (!VmEndpoints.TryReadPolicy(request, idle, out var policy, out var error))
        {
            return error;
        }

        var clamped = policy.TimeoutMinutes != request.TimeoutMinutes ||
                      !string.Equals(policy.Action.ToString(), request.Action, StringComparison.OrdinalIgnoreCase);

        var vm = lookup.Vm!;
        var result = await http.RequestServices.GetRequiredService<IAdmissionStore>().MutateAsync(null,
            scope => scope.UpdateIdlePolicyAsync(vm.Name, policy, vm.PowerGeneration), cancellationToken);
        if (result.Outcome != AdmissionOutcome.Accepted) return LifecycleEndpoints.Problem("power-state-changed");

        http.SetAuditDetail($"timeoutMinutes={policy.TimeoutMinutes}, action={policy.Action}, clamped={clamped}");
        // Whether the host brings the VM back at its boot follows the policy (HostStartRules), under the VM's gate: a
        // create or reinstall that runs sets it from an older reading, and this one follows when it ends.
        await http.RequestServices.GetRequiredService<Constructd.Api.Jobs.HostStartSettings>()
            .RefreshAsync(vm.Name, cancellationToken).ConfigureAwait(false);

        return TypedResults.Ok(ApiHelpers.ToResponse(policy, idle, clamped));
    }

    /// <remarks>
    /// <c>busy</c> keeps the VM alive even with zero connections — a long unattended agent job is
    /// exactly the case the idle engine must not kill. Successful heartbeats are telemetry, not administrative
    /// events. Failures and authorization refusals still enter the audit trail.
    /// </remarks>
    private static async Task<IResult> PostActivityAsync(
        string name,
        ActivityRequest? request,
        HttpContext http,
        IVmRepository repository,
        IAuthorizationService authorization,
        IClock clock,
        CancellationToken cancellationToken)
    {
        var lookup = await ApiHelpers.ResolveVmAsync(http, repository, authorization, name,
            Policies.VmSelfOrOwnerOrAdmin, cancellationToken).ConfigureAwait(false);

        if (!lookup.Ok)
        {
            return lookup.Failure!;
        }

        if (ApiHelpers.FenceDeleting(lookup.Vm!) is { } fenced)
        {
            http.SetAuditDetail("vm is being deleted");
            return fenced;
        }

        if (request?.Busy is not bool busy)
        {
            return Problems.BadRequest("'busy' is required.");
        }

        var reasons = (request.Reasons ?? [])
            .Where(r => !string.IsNullOrWhiteSpace(r))
            .Select(r => r.Trim())
            .Take(20)
            .ToList();

        await repository.SaveActivityAsync(
            new ActivityReport(lookup.Vm!.Name, busy, reasons, clock.UtcNow),
            cancellationToken).ConfigureAwait(false);

        http.SetAuditDetail($"busy={busy}, reasons={reasons.Count}");

        // The reply carries only what is due, or nothing (204). The guest runs `construct secret _scrub`
        // once when a key-vault scrub is due for it, and `construct backup create` when the host wants
        // a config backup (docs/plans/host-config-backups.md §3.4).
        var due = new Dictionary<string, object>(StringComparer.Ordinal);
        if (await http.RequestServices.GetRequiredService<Constructd.Core.Services.VaultHostService>()
                .ScrubDueAsync(lookup.Vm!, cancellationToken).ConfigureAwait(false))
        {
            due["vaultScrub"] = true;
        }

        var backup = await http.RequestServices.GetRequiredService<Constructd.Api.Backups.BackupCoordinator>()
            .HeartbeatAsync(lookup.Vm!, Constructd.Core.Logic.BackupSchedule.BusyForBackup(busy, reasons), cancellationToken).ConfigureAwait(false);
        if (backup.Due)
        {
            due["backupDue"] = true;
            due["backupTrigger"] = backup.Trigger!;
        }

        // Profile sync (design 9.3, 9.6): a changed projects digest has the engine read the folder;
        // open conflicts this VM's edits are part of go to its agent.
        var conflicts = await http.RequestServices.GetRequiredService<Constructd.Api.Profiles.ProfileSync>()
            .HeartbeatAsync(lookup.Vm!, request.ProjectsDigest, cancellationToken).ConfigureAwait(false);
        if (conflicts.Count > 0)
        {
            due["conflicts"] = conflicts.Select(ProfileEndpoints.ToNotice).ToList();
        }

        // The SSH keys of the owner's devices, when this VM missed a change.
        await http.RequestServices.GetRequiredService<Constructd.Api.Devices.DeviceSshKeys>()
            .HeartbeatAsync(lookup.Vm!, cancellationToken).ConfigureAwait(false);

        return due.Count == 0 ? Results.NoContent() : Results.Ok(due);
    }
}
