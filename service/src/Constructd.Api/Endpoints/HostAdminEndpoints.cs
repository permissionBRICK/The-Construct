using System.Text.Json;
using Constructd.Api.Auth;
using Constructd.Api.Contracts;
using Constructd.Api.Infrastructure;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Core.Services;
namespace Constructd.Api.Endpoints;

public static class HostAdminEndpoints
{
    public static RouteGroupBuilder MapHostAdminEndpoints(this RouteGroupBuilder api)
    {
        api.MapGet("/host/status", StatusAsync).RequireAuthorization(Policies.Admin).WithName("HostStatus").Produces<HostStatusResponse>();
        api.MapGet("/host/capabilities", CapabilitiesAsync).RequireAuthorization(Policies.UserOrPrimaryToken).WithName("HostCapabilities").Produces<HostCapabilitiesResponse>();
        api.MapGet("/host/config", ConfigAsync).RequireAuthorization(Policies.Admin).WithName("HostConfig").Produces<HostConfigResponse>();
        api.MapPut("/host/config", UpdateConfigAsync).RequireAuthorization(Policies.Admin).Audited("host.config").WithName("UpdateHostConfig");
        api.MapGet("/users", UsersAsync).RequireAuthorization(Policies.Admin).WithName("ListUsers").Produces<IReadOnlyList<UserDetailResponse>>();
        api.MapGet("/users/{name}", UserAsync).RequireAuthorization(Policies.Admin).WithName("GetUser").Produces<UserDetailResponse>();
        api.MapPut("/users/{name}", UpdateUserAsync).RequireAuthorization(Policies.Admin).Audited("user.update").WithName("UpdateUser").Produces<UserDetailResponse>();
        api.MapGet("/users/{name}/allowance", AllowanceAsync).RequireAuthorization(Policies.Admin).WithName("GetUserAllowance").Produces<UserAllowanceResponse>();
        api.MapPut("/users/{name}/allowance", UpdateAllowanceAsync).RequireAuthorization(Policies.Admin).Audited("user.allowance").WithName("UpdateUserAllowance").Produces<UserAllowanceResponse>();
        api.MapGet("/users/{name}/tokens", TokensAsync).RequireAuthorization(Policies.Admin).WithName("ListUserTokens").Produces<IReadOnlyList<UserTokenSummaryResponse>>();
        api.MapDelete("/users/{name}/tokens/{id}", RevokeTokenAsync).RequireAuthorization(Policies.Admin).Audited("token.revoke").WithName("RevokeUserToken").Produces(StatusCodes.Status204NoContent);
        return api;
    }
    internal static async Task<EffectiveAllowanceResponse> EffectiveAsync(string owner, string? parent, IDelegationPolicy policy, CancellationToken ct) =>
        EffectiveAllowanceResponse.From(await policy.ResolveAsync(owner, parent, ct), await policy.UsageAsync(owner, ct));
    internal static async Task<UserDetailResponse> DetailAsync(User user, IDelegationPolicy policy, ITokenService tokens, Constructd.Api.Hosting.TokenUsageReader usage, CancellationToken ct)
    {
        var effective = await EffectiveAsync(user.Name, null, policy, ct);
        return new(user.Name, user.Role, user.Enabled, user.MaxVms, user.AllowHostForwards, user.Created, user.Allowance ?? UserAllowance.Unset,
            effective, new(effective.Usage.Primaries, effective.Usage.Children), (await tokens.ListAsync(user.Name, ct)).Count, user.AllowNested, await usage.UserMonthAsync(user.Name, ct),
            user.AllowHttpsForwards);
    }
    private static async Task<IResult> UsersAsync(IUserStore users, IDelegationPolicy policy, ITokenService tokens, Constructd.Api.Hosting.TokenUsageReader usage, CancellationToken ct)
    {
        var result = new List<UserDetailResponse>(); foreach (var user in await users.ListAsync(ct)) result.Add(await DetailAsync(user, policy, tokens, usage, ct));
        return Results.Ok(result);
    }
    private static async Task<IResult> UserAsync(string name, IUserStore users, IDelegationPolicy policy, ITokenService tokens, Constructd.Api.Hosting.TokenUsageReader usage, CancellationToken ct) =>
        await users.GetAsync(name, ct) is { } user ? Results.Ok(await DetailAsync(user, policy, tokens, usage, ct)) : Problems.NotFound("Unknown user.");
    private static async Task<IResult> UpdateUserAsync(string name, UserUpdateRequest request, HttpContext http, IUserStore users,
        IDelegationPolicy policy, ITokenService tokens, IConsoleSessionStore sessions, IVmRepository vms, IVmOperationGate gate, Constructd.Api.Hosting.TokenUsageReader usage, CancellationToken ct)
    {
        await using var handle = await gate.AcquireAsync("$users", http.TraceIdentifier, ct);
        var user = await users.GetAsync(name, ct); if (user is null) return Problems.NotFound("Unknown user.");
        var role = user.Role;
        if (request.Role is not null && !ApiHelpers.TryParseEnum(request.Role, out role)) return CodedProblems.Validation("role", "Expected admin or user.");
        if (request.MaxVms < 0) return CodedProblems.Validation("maxVms", "Must be non-negative.");
        var enabled = request.Enabled ?? user.Enabled;
        if (Ownership.SameName(name, http.User.NameOrEmpty()) && (!enabled || role != Role.Admin)) return CodedProblems.Create(409, "self-demotion", "An admin cannot demote or disable their own account.");
        if (user is { Enabled: true, Role: Role.Admin } && (!enabled || role != Role.Admin) &&
            !(await users.ListAsync(ct)).Any(u => u.Enabled && u.Role == Role.Admin && !Ownership.SameName(u.Name, name)))
            return CodedProblems.Create(409, "last-admin", "The last enabled admin cannot be removed.");
        if (request.AllowNested.ValueKind is not (JsonValueKind.Undefined or JsonValueKind.Null or JsonValueKind.True or JsonValueKind.False))
            return CodedProblems.Validation("allowNested", "Expected true, false or null to inherit.");
        var allowNested = request.AllowNested.ValueKind switch
        {
            JsonValueKind.Undefined => user.AllowNested,
            JsonValueKind.Null => null,
            _ => (bool?)request.AllowNested.GetBoolean()
        };
        user = user with { Role = role, Enabled = enabled, MaxVms = request.MaxVms ?? user.MaxVms, AllowHostForwards = request.AllowHostForwards ?? user.AllowHostForwards, AllowNested = allowNested,
            AllowHttpsForwards = request.AllowHttpsForwards ?? user.AllowHttpsForwards };
        if (!await users.UpdateAsync(user, ct)) return Problems.NotFound("Unknown user.");
        if (!enabled) { sessions.RemoveForPrincipal(user.Name); foreach (var vm in await vms.ListAsync(user.Name, ct)) sessions.RemoveForPrincipal("vm:" + vm.Name); }
        CodedProblems.Audit(http, "user.update", user.Name, target: user.Name);
        return Results.Ok(await DetailAsync(user, policy, tokens, usage, ct));
    }
    private static async Task<IResult> AllowanceAsync(string name, IUserStore users, IDelegationPolicy policy, CancellationToken ct) =>
        await users.GetAsync(name, ct) is { } user ? Results.Ok(new UserAllowanceResponse(user.Allowance ?? UserAllowance.Unset, await EffectiveAsync(name, null, policy, ct))) : Problems.NotFound("Unknown user.");
    private static async Task<IResult> UpdateAllowanceAsync(string name, UserAllowance request, HttpContext http, IUserStore users, IUserAllowanceStore store, IDelegationPolicy policy, CancellationToken ct)
    {
        if (HostConfigValidation.Allowance(request) is { } error) return CodedProblems.Validation("allowance", error);
        if (!await store.SetAllowanceAsync(name, request, ct)) return Problems.NotFound("Unknown user.");
        CodedProblems.Audit(http, "user.allowance", name, target: name);
        // Changing a user's idle limit can change whether their primaries start with the host.
        await http.RequestServices.GetRequiredService<Constructd.Api.Jobs.HostStartSettings>()
            .ApplyForOwnerAsync(name, ct).ConfigureAwait(false);
        return await AllowanceAsync(name, users, policy, ct);
    }
    private static async Task<IResult> TokensAsync(string name, IUserStore users, ITokenService tokens, CancellationToken ct) =>
        await users.GetAsync(name, ct) is null ? Problems.NotFound("Unknown user.") : Results.Ok((await tokens.ListAsync(name, ct)).Select(t => new UserTokenSummaryResponse(t.Id, t.Label, t.Created, t.LastUsed)).ToList());
    private static async Task<IResult> RevokeTokenAsync(string name, string id, HttpContext http, IUserTokenRevoker tokens, CancellationToken ct)
    {
        CodedProblems.Audit(http, "token.revoke", name, target: id);
        return await tokens.RevokeAsync(name, id, ct) ? Results.NoContent() : Problems.NotFound("Unknown token.");
    }
    private static async Task<IResult> CapabilitiesAsync(HttpContext http, ICapabilityAggregator aggregator, IHostConfigStore config, ConstructdOptions options, IHypervisorDriver driver, CancellationToken ct)
    {
        var caps = await aggregator.GetAsync(ct); var network = await config.GetAsync<NetworkConfig>("network", ct) ?? HostAdminDefaults.Network;
        var defaults = await config.GetAsync<UserDefaultsConfig>("userDefaults", ct) ?? HostAdminDefaults.UserDefaults;
        var virtualization = await config.GetAsync<VirtualizationConfig>("virtualization", ct) ?? HostAdminDefaults.Virtualization;
        var https = await config.GetAsync<HttpsConfig>("https", ct) ?? HostAdminDefaults.Https;
        var certificate = http.RequestServices.GetService<Constructd.Api.Https.HttpsCertificateStore>()?.Current;
        return Results.Ok(new HostCapabilitiesResponse(
            Backend: caps.Backend,
            Kind: options.IsProxmox ? HostKind.Proxmox : options.IsExternal ? HostKind.External : HostKind.Hyperv,
            Capabilities: caps,
            Nested: new HostNestedCapabilities(driver.NestedAvailable, virtualization.NestedDefault, virtualization.NestedSelectable),
            Policy: new HostPolicyResponse(
                network.HostForwardsEnabled,
                network.DirectAddressReporting,
                network.DefaultMode,
                network.OwnerMaySwitchMode,
                defaults.AllowNeverLifetime,
                defaults.MaxChildLifetimeSeconds,
                CapacityMode: (await CapacityConfigAsync(config, options, ct)).Mode,
                MemoryPressure: await config.GetAsync<MemoryPressureConfig>("memoryPressure", ct) ?? HostAdminDefaults.MemoryPressure,
                // docs/https-forwards.md: whether `construct expose --https` can work here, and whether a main
                // forward gets a port-less address under the VM's own name.
                Https: new HostHttpsPolicy(
                    Available: certificate is not null,
                    SharedPort: https.SharedPort,
                    MainAddress: https.SharedPort is not null && !string.IsNullOrWhiteSpace(options.PublicHostPattern)),
                StorageMove: http.RequestServices.GetService<IVmStorageDriver>() is not null)));
    }
    internal static async Task<CapacityConfig> CapacityConfigAsync(IHostConfigStore config, ConstructdOptions options, CancellationToken ct) =>
        await config.GetAsync<CapacityConfig>("capacity", ct) ?? HostAdminDefaults.Capacity with { Mode = options.HostAdmin.Capacity.Mode };
    internal static HostCapacitySummary CapacitySummary(HostCapacitySnapshot c, CapacityMode mode) => new(
        c.Epoch,
        c.ObservedAt,
        c.Complete,
        new HostRamSummary(c.RamTotalBytes, c.RamHeadroomBytes, c.RamReservedBytes, c.RamUnmanagedBytes, c.RamPhysicalFreeBytes, c.RamAvailableBytes,
            c.RamUsedBytes, c.VmResidentRamBytes,
            c.RamUsedBytes is long used && c.VmResidentRamBytes is long resident ? Math.Max(0, used - resident) : null,
            c.RamReservedBytes + c.RamUnmanagedBytes,
            new HostRamAdmission(mode == CapacityMode.Enforce, Math.Max(0, c.RamTotalBytes - c.RamHeadroomBytes), c.RamAvailableBytes),
            c.SwapTotalBytes is long total && c.SwapUsedBytes is long swapUsed ? new HostSwapSummary(total, swapUsed) : null),
        new HostCpuSummary(c.CpuLogical, c.CpuBudget, c.CpuActive, c.CpuAvailable),
        c.Volumes);
    /// <summary>
    /// The media folder the host actually uses (<see cref="IMediaFiles.Root"/>, with its default when
    /// HostAdmin:Media:RootDir is not set), not the raw setting: that is null on a default install.
    /// </summary>
    public static string MediaHealth(IMediaFiles media) => media.RootHealth();
    private static async Task<IResult> StatusAsync(IReleaseInfo release, ICapacityLedger capacity, IHostConfigStore config, IMaintenanceGate maintenance,
        IJobQueryStore jobs, IVmRepository vms, ConstructdOptions options, MemoryPressureState pressure, IMediaFiles media, CancellationToken ct)
    {
        var snapshot = await capacity.SnapshotAsync(false, ct); var all = await vms.ListAsync(null, ct);
        var mode = (await CapacityConfigAsync(config, options, ct)).Mode;
        var marker = await config.GetAsync<MaintenanceMarker>("maintenance", ct);
        var hypervisor = snapshot.Complete ? "ok" : "unreachable";
        var pressureConfig = await config.GetAsync<MemoryPressureConfig>("memoryPressure", ct) ?? HostAdminDefaults.MemoryPressure;
        var pressureEnabled = pressureConfig.Enabled && options.Idle.SchedulerEnabled;
        var pressureStatus = pressure.Status;
        return Results.Ok(new HostStatusResponse(
            release.Installed,
            new HostHealthResponse(hypervisor, "ok", MediaHealth(media), snapshot.Complete ? "complete" : "incomplete"),
            CapacitySummary(snapshot, mode),
            mode,
            pressureStatus with { Enabled = pressureEnabled,
                State = !pressureEnabled ? "off" : pressureStatus.State == "off" ? "idle" : pressureStatus.State },
            new HostMaintenanceResponse(maintenance.State, marker?.Since, marker?.UpdateId),
            [.. (await jobs.ListAsync(ct)).Where(j => j.State is JobState.Queued or JobState.Running).Select(j => new HostActiveJobResponse(j.Id, j.Kind, j.VmName, j.Owner, j.Initiator, j.Phase, j.Created))],
            all.Count(v => v.Lease is { State: LeaseState.Overdue }),
            snapshot.Unmanaged.Count));
    }
    private static async Task<IResult> ConfigAsync(IHostConfigMetadata metadata, ConstructdOptions options, CancellationToken ct)
    {
        var rows = (await metadata.ListSectionsAsync(ct)).ToDictionary(s => s.Section, StringComparer.Ordinal);
        var result = new Dictionary<string, object>();
        foreach (var (key, fallback) in HostConfigValidation.Defaults)
        {
            rows.TryGetValue(key, out var row);
            object value = row is null ? fallback : JsonSerializer.Deserialize(row.ValueJson, fallback.GetType(), ApiJson.Options)!;
            if (row is null && key == "capacity") value = HostAdminDefaults.Capacity with { Mode = options.HostAdmin.Capacity.Mode };
            if (row is null && key == "updates") value = HostUpdateTrust.Defaults(options);
            if (row is null && key == "storage") value = new StorageConfig(StoragePathRules.NormalizeOptional(options.VmStorageRoot));
            if (row is null && key == "idle") value = HostAdminDefaults.IdleFrom(options.Idle);
            if (value is UpdatesConfig updates) value = HostUpdateTrust.Apply(updates, options);
            // Fields stay at section level; source and updatedAt describe the whole section.
            var fields = JsonSerializer.SerializeToNode(value, ApiJson.Options)!.AsObject();
            fields["source"] = row is null ? "default" : "stored"; fields["updatedAt"] = row?.UpdatedAt;
            result[key] = fields;
        }
        return Results.Ok(result);
    }
    // Turning the default on needs a host able to nest. A default already on, the built-in
    // one included, stays saveable so the section's other fields can still change there;
    // create never enables nesting on such a host.
    private static async Task<bool> NestedDefaultOnAsync(IHostConfigMetadata metadata, CancellationToken ct) =>
        (await metadata.ListSectionsAsync(ct)).FirstOrDefault(s => s.Section == "virtualization") is { } row
            ? JsonSerializer.Deserialize<VirtualizationConfig>(row.ValueJson, ApiJson.Options)!.NestedDefault
            : HostAdminDefaults.Virtualization.NestedDefault;
    private static async Task<IResult> UpdateConfigAsync(JsonElement request, HttpContext http, IHostConfigMetadata metadata, IClock clock, ConstructdOptions options, IHypervisorDriver driver, CancellationToken ct)
    {
        if (request.ValueKind != JsonValueKind.Object) return CodedProblems.Validation("config", "Expected an object of sections.");
        var sections = new List<HostConfigSection>(); var expected = new Dictionary<string, DateTimeOffset?>(); var seen = new HashSet<string>();
        foreach (var property in request.EnumerateObject())
        {
            if (!seen.Add(property.Name) || !HostConfigValidation.Defaults.TryGetValue(property.Name, out var fallback) || property.Value.ValueKind != JsonValueKind.Object)
                return CodedProblems.Validation(property.Name, "Unknown, duplicate or invalid configuration section.");
            var allowed = JsonSerializer.SerializeToElement(fallback, ApiJson.Options).EnumerateObject().Select(p => p.Name).ToHashSet();
            var supplied = new HashSet<string>(StringComparer.Ordinal);
            foreach (var field in property.Value.EnumerateObject())
                if (!supplied.Add(field.Name) || field.Name != "expectedUpdatedAt" && !allowed.Contains(field.Name)) return CodedProblems.Validation(property.Name + "." + field.Name, "Unknown field.");
            // A replacement must specify every required (non-nullable) property; omitted optional fields become null.
            foreach (var field in fallback.GetType().GetProperties())
                if (!(fallback is NetworkConfig && field.Name == nameof(NetworkConfig.OwnerMaySwitchMode)) &&
                    // Old clients' forms do not know updates.auto (12.1): omitted, it is false.
                    !(fallback is UpdatesConfig && field.Name == nameof(UpdatesConfig.Auto)) &&
                    // Nor repair.chat: omitted, it is false.
                    !(fallback is RepairConfig && field.Name == nameof(RepairConfig.Chat)) &&
                    field.PropertyType.IsValueType && Nullable.GetUnderlyingType(field.PropertyType) is null &&
                    !property.Value.TryGetProperty(JsonNamingPolicy.CamelCase.ConvertName(field.Name), out _))
                    return CodedProblems.Validation(property.Name + "." + JsonNamingPolicy.CamelCase.ConvertName(field.Name), "Required in a section replacement.");
            object value;
            try
            {
                value = JsonSerializer.Deserialize(property.Value.GetRawText(), fallback.GetType(), ApiJson.Options)!;
                if (property.Value.TryGetProperty("expectedUpdatedAt", out var at)) expected[property.Name] = at.ValueKind == JsonValueKind.Null ? null : at.GetDateTimeOffset();
            }
            catch (Exception ex) when (ex is JsonException or FormatException or InvalidOperationException) { return CodedProblems.Validation(property.Name, "Invalid section value."); }
            if (HostConfigValidation.Validate(value) is { } error) return CodedProblems.Validation(property.Name, error);
            if (value is HttpsConfig https && HostConfigValidation.HttpsPortConflict(https, options) is { } portConflict)
                return CodedProblems.Validation("https.sharedPort", portConflict);
            if (HostConfigValidation.UnsupportedOnPlatformReason(value, options) is { } unsupportedReason)
                return CodedProblems.Create(400, "unsupported-on-platform", unsupportedReason);
            if (value is StorageConfig storage) value = new StorageConfig(StoragePathRules.NormalizeOptional(storage.VmStorageRoot));
            if (value is VirtualizationConfig { NestedDefault: true } && !driver.NestedAvailable && !await NestedDefaultOnAsync(metadata, ct))
                return CodedProblems.Create(409, "unsupported-on-host", "Nested virtualization is unavailable on this host.");
            if (value is UpdatesConfig updates && HostUpdateTrust.Apply(updates, options) != updates)
                return CodedProblems.Validation("updates", "The update repository is pinned by the host-local installation.");
            sections.Add(new(property.Name, JsonSerializer.Serialize(value, ApiJson.Options), clock.UtcNow, http.User.Actor()));
        }
        if (sections.Count == 0) return CodedProblems.Validation("config", "At least one section is required.");
        if (!await metadata.TrySetSectionsAsync(sections, expected, ct)) return CodedProblems.Create(409, "config-conflict", "A section changed; reload configuration.");
        CodedProblems.Audit(http, "host.config", http.User.Actor(), target: "host", extra: "sections=" + string.Join("/", sections.Select(s => s.Section)));
        // The host's minimum RAM takes effect on running VMs at once; applying it never shrinks them by itself.
        if (sections.Any(s => s.Section == "virtualization")) _ = http.RequestServices.GetRequiredService<Constructd.Api.Jobs.PrimaryMemoryFloor>().ScheduleApplyAll();
        // Host idle policy or user cap changes can change which primaries start with the host.
        if (sections.Any(s => s.Section is "idle" or "userCaps"))
            await http.RequestServices.GetRequiredService<Constructd.Api.Jobs.HostStartSettings>().ApplyAllAsync(ct).ConfigureAwait(false);
        // The shared HTTPS port follows its setting at once, not at the gateway's next pass.
        if (sections.Any(s => s.Section is "https" or "vault") && http.RequestServices.GetService<Constructd.Api.Https.HttpsGateway>() is { } gateway)
            await gateway.ReconcileSharedAsync(ct);
        return await ConfigAsync(metadata, options, ct);
    }
}
