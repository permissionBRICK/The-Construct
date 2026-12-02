using Construct.Agent.Profiles;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Http;
using Microsoft.AspNetCore.Mvc;
using Microsoft.AspNetCore.Mvc.ModelBinding;
using Microsoft.AspNetCore.Routing;

namespace Construct.Agent.Http;

/// <summary>
/// Project profile sync driven by this device under <c>/api/profiles</c>: a sync at once (the Sync button) and agents in
/// the user's VMs resolving profile conflicts. Changes arrive as <c>profiles</c> events.
/// </summary>
public static class ProfileRoutes
{
    public static void Map(RouteGroupBuilder api, AgentProfileSync profiles)
    {
        api.MapPost("/profiles/sync", async (CancellationToken ct) => TypedResults.Ok(await profiles.SyncAsync(full: true, ct))).WithName("SyncProfiles")
            .WithDescription("Syncs project profiles now: every engine that takes part in the account's store reads its running primary VMs' folders and runs a pass, " +
                "the linked upstream config repos are refreshed, and the folders of running primary VMs on engines outside the store (E12) are synced with the store " +
                "by this device over SSH. New open conflicts are then handed to an agent in a running primary VM. 409 no-store without the store's engine.");

        api.MapGet("/profiles/conflicts/status", () => TypedResults.Ok(profiles.Dispatch.Statuses())).WithName("GetProfileConflictDispatches")
            .WithDescription("The agents this device started on profile conflicts since it started: per conflict the VM, running, resolved, failed (with why) or skipped.");

        api.MapPost("/profiles/conflicts/{id}/dispatch", async (string id,
                [FromBody(EmptyBodyBehavior = EmptyBodyBehavior.Allow)] DispatchConflictRequest? request, CancellationToken ct) =>
            TypedResults.Accepted("/api/profiles/conflicts/status", await profiles.Dispatch.DispatchAsync(id, request?.EngineId, request?.VmName, automatic: false, ct)))
            .WithName("DispatchProfileConflict")
            .WithDescription("Starts the agent installed in a running primary VM (the one named, else one holding the profile, else any) on an open profile conflict: " +
                "it writes a merged profile, which this device checks and resolves the conflict with at the store's engine. Answers at once; progress as profiles " +
                "events and in /api/profiles/conflicts/status. 404 no-conflict, 409 no-running-vm.");
    }
}
