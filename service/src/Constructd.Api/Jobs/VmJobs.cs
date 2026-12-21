using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Core.Services;

namespace Constructd.Api.Jobs;

/// <summary>
/// The VM lifecycle workflows the job engine runs. They resolve their services from a fresh scope
/// because they outlive the request that submitted them.
///
/// Creation is the hybrid split of plan §4.4: the service builds the ISO, creates the VM, waits for
/// SSH, allocates the forward and issues the VM-scoped token — the client then runs
/// <c>Provision-AgentVM.ps1</c> against the returned endpoint, so user secrets never transit here.
/// </summary>
public static class VmJobs
{
    /// <summary>The bar's sub-step from the new VM's start until it answers: the unattended Ubuntu install.</summary>
    public const string InstallStep = "vm:install";

    public static async Task<JobOutcome> CreateAsync(
        IServiceScopeFactory scopes,
        VmDescriptor descriptor,
        string actor,
        IProgress<string> progress,
        CancellationToken cancellationToken,
        bool redownload = false)
    {
        await using var scope = scopes.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var vms = services.GetRequiredService<IVmRepository>();
        var audit = services.GetRequiredService<IAuditLog>();
        var clock = services.GetRequiredService<IClock>();

        var name = descriptor.Name;

        // Set the moment the hypervisor has (or may have) a VM under this name, so that a failure
        // afterwards removes it instead of leaking a VM and its disk chain.
        var vmMayExist = false;

        try
        {
            var initial = await vms.GetAsync(name, cancellationToken) ?? throw new LifecycleException("vm-deleting");
            var (endpoint, vmToken) = await BuildMachineAsync(services, descriptor, initial, redownload, () => vmMayExist = true,
                progress, cancellationToken).ConfigureAwait(false);
            await AuditAsync(audit, clock, actor, "vm.create.completed", name, AuditOutcome.Success,
                $"endpoint={endpoint.SshHost}:{endpoint.SshPort}", cancellationToken).ConfigureAwait(false);

            progress.Report($"vm {name} ready — provision it with Provision-AgentVM.ps1 " +
                            $"-VmHost {endpoint.SshHost} -SshPort {endpoint.SshPort}");

            // The token travels in the one-time channel, never in the (durable) job result. The
            // endpoint carries the VM's PUBLIC host too (plan §4.12) — the name its web forwards are
            // advertised under — so the client records it with the instance instead of having to ask
            // again; without a PublicHostPattern it is the same string as the SSH host.
            return new JobOutcome(
                new VmCreateResult(name, endpoint),
                vmToken);
        }
        catch (Exception ex)
        {
            // Only a safe description reaches the progress log, the job error and the audit trail: a
            // driver or ISO builder can put a whole command line — seed password included — into an
            // exception message. The exception itself goes to the service log (see the job engine's
            // diagnostics hook).
            var safe = SafeError.Describe(ex);
            progress.Report($"creation failed: {safe}");
            await RollBackAsync(services, name, vmMayExist, progress).ConfigureAwait(false);

            await AuditAsync(audit, clock, actor, "vm.create.failed", name, AuditOutcome.Failure, safe,
                CancellationToken.None).ConfigureAwait(false);
            throw;
        }
    }

    /// <summary>
    /// The machine part of a creation, shared by <c>create-vm</c> and a <c>reinstall</c>: install media,
    /// the hypervisor VM, reachability, the memory floor, the SSH forward (an existing one is adopted)
    /// and a new VM-scoped token, written onto the registry record. <paramref name="mayExist"/> is
    /// called the moment the hypervisor may have a VM under the name. Returns the endpoint and the
    /// token's plaintext, which the caller hands on once and never stores.
    /// </summary>
    /// <param name="isoPath">Install media the caller built already (a reinstall does that before it deletes the VM); null builds it here.</param>
    public static async Task<(Constructd.Core.Domain.Endpoint Endpoint, string VmToken)> BuildMachineAsync(IServiceProvider services, VmDescriptor descriptor,
        Vm initial, bool redownload, Action mayExist, IProgress<string> progress, CancellationToken cancellationToken, string? isoPath = null)
    {
        var options = services.GetRequiredService<ConstructdOptions>();
        var driver = services.GetRequiredService<IHypervisorDriver>();
        var forwards = services.GetRequiredService<IPortForwardManager>();
        var vms = services.GetRequiredService<IVmRepository>();
        var network = services.GetRequiredService<VmNetworkSettings>();
        var name = descriptor.Name;

        await network.InitializeAsync(initial, cancellationToken);
        isoPath ??= await BuildMediaAsync(services, name, redownload, progress, cancellationToken).ConfigureAwait(false);

        mayExist();
        JobProgressTracker.Current?.Begin(InstallStep, "Installing Ubuntu");
        // From the record as it is now, so an idle policy changed while the media was built counts.
        var currentVm = await vms.GetAsync(name, cancellationToken).ConfigureAwait(false) ?? initial;
        var effectiveIdle = await services.GetRequiredService<IIdlePolicyResolver>()
            .ResolveForOwnerAsync(currentVm.Owner, cancellationToken).ConfigureAwait(false);
        var startWithHost = HostStartRules.StartsWithHost(currentVm, effectiveIdle);
        await driver.CreateVmAsync(descriptor with { IsoPath = isoPath, StartWithHost = startWithHost }, progress, cancellationToken)
            .ConfigureAwait(false);

        var timeout = TimeSpan.FromMinutes(Math.Max(1, options.VmReachableTimeoutMinutes));
        var reachable = await driver.WaitReachableAsync(name, timeout, progress, cancellationToken)
            .ConfigureAwait(false);

        if (!reachable)
        {
            throw new VmNotReachableException(name, timeout);
        }

        await driver.DetachInstallMediaAsync(name, cancellationToken).ConfigureAwait(false);
        progress.Report("install media detached");

        // Set on the running VM, so the first boot and provisioning keep all of its RAM.
        await services.GetRequiredService<PrimaryMemoryFloor>().TryApplyAsync(initial, cancellationToken).ConfigureAwait(false);

        int? port = null;
        if ((await network.CurrentAsync(initial, cancellationToken)).Mode != "direct")
        {
            port = await forwards.AllocateSshForwardAsync(name, cancellationToken).ConfigureAwait(false);
            progress.Report($"ssh forward allocated on {options.PublicHost}:{port}");
        }

        // Issued after the forward so a failure earlier never leaves a live token behind. This
        // also writes the hash onto the VM record, hence the re-read below.
        var vmToken = await services.GetRequiredService<IVmTokenIssuer>()
            .IssueVmTokenAsync(name, VmTokenKind.Primary, cancellationToken).ConfigureAwait(false);
        progress.Report("vm-scoped token issued (handed out once, to the first retrieval of this job)");

        var state = await driver.GetStateAsync(name, cancellationToken).ConfigureAwait(false);
        var vm = await vms.GetAsync(name, cancellationToken).ConfigureAwait(false);
        if (vm is not null)
        {
            await vms.UpdateAsync(vm with { SshForwardPort = port, State = state }, cancellationToken)
                .ConfigureAwait(false);
        }

        var endpoint = await network.EndpointAsync(vm! with { SshForwardPort = port }, cancellationToken)
            ?? throw new LifecycleException("no-address");
        return (endpoint, vmToken);
    }

    /// <summary>
    /// The install media for <paramref name="name"/>: built, or the published one when it still fits. Seed credentials
    /// exist only for the unattended install; provisioning replaces them. Generated per build, never persisted, never logged.
    /// </summary>
    public static Task<string> BuildMediaAsync(IServiceProvider services, string name, bool redownload, IProgress<string> progress,
        CancellationToken cancellationToken)
    {
        var options = services.GetRequiredService<ConstructdOptions>();
        return services.GetRequiredService<IIsoBuilder>().BuildAsync(name, options.Iso.SeedUser, TokenHasher.GenerateSecret(),
            options.Iso.BootstrapPublicKeyPath, progress, cancellationToken, redownload);
    }

    /// <summary>
    /// Undoes a partial creation: the hypervisor VM first (an orphan VM keeps consuming disk and
    /// blocks the name on the host), then the ports, then the registry record — which is what frees
    /// the name and the quota slot. Rollback failures are reported but never replace the original
    /// error, which is what the job is failing with.
    /// </summary>
    private static async Task RollBackAsync(
        IServiceProvider services,
        string name,
        bool vmMayExist,
        IProgress<string> progress)
    {
        var driver = services.GetRequiredService<IHypervisorDriver>();
        var forwards = services.GetRequiredService<IPortForwardManager>();
        var vms = services.GetRequiredService<IVmRepository>();

        if (vmMayExist)
        {
            await TryAsync(
                () => driver.RemoveVmAsync(name, progress, CancellationToken.None),
                $"remove the partially created vm {name}",
                progress).ConfigureAwait(false);
        }

        // Each step stands on its own: a forward manager that is unhappy must not stop the registry
        // record from being removed, or the name and the quota slot would stay reserved forever.
        await TryAsync(
            () => forwards.ReleaseSshForwardAsync(name, CancellationToken.None),
            $"release the ssh forward of {name}",
            progress).ConfigureAwait(false);

        await TryAsync(
            () => forwards.RemoveAllForwardsAsync(name, CancellationToken.None),
            $"remove the forwards of {name}",
            progress).ConfigureAwait(false);

        await TryAsync(
            () => vms.RemoveAsync(name, CancellationToken.None),
            $"remove the registry record of {name}",
            progress).ConfigureAwait(false);
    }

    /// <summary>Runs one cleanup step, reporting rather than propagating its failure.</summary>
    private static async Task TryAsync(Func<Task> step, string what, IProgress<string> progress)
    {
        try
        {
            await step().ConfigureAwait(false);
        }
        catch (Exception ex)
        {
            progress.Report($"WARNING: could not {what}: {SafeError.Describe(ex)}");
        }
    }

    public static async Task<JobOutcome> RemoveAsync(
        IServiceScopeFactory scopes,
        string name,
        string actor,
        IProgress<string> progress,
        CancellationToken cancellationToken,
        Func<CancellationToken, Task>? beforeRegistryRemoval = null)
    {
        await using var scope = scopes.CreateAsyncScope();
        var services = scope.ServiceProvider;
        var driver = services.GetRequiredService<IHypervisorDriver>();
        var forwards = services.GetRequiredService<IPortForwardManager>();
        var vms = services.GetRequiredService<IVmRepository>();
        var audit = services.GetRequiredService<IAuditLog>();
        var clock = services.GetRequiredService<IClock>();

        try
        {
            await driver.RemoveVmAsync(name, progress, cancellationToken).ConfigureAwait(false);
            services.GetService<IProvisionTargets>()?.ForgetAdoptedKey(name);

            var removed = await forwards.RemoveAllForwardsAsync(name, cancellationToken).ConfigureAwait(false);
            await forwards.ReleaseSshForwardAsync(name, cancellationToken).ConfigureAwait(false);
            progress.Report($"released {removed} forward(s) and the ssh forward");

            if (beforeRegistryRemoval is not null) await beforeRegistryRemoval(cancellationToken).ConfigureAwait(false);
            await vms.RemoveAsync(name, cancellationToken).ConfigureAwait(false);
            // Only now the VM is gone; a reinstall deletes the hypervisor VM only and keeps them.
            await services.GetRequiredService<IVmDesiredStateSource>().RemoveAsync(name, cancellationToken).ConfigureAwait(false);
            progress.Report($"vm {name} removed");

            await AuditAsync(audit, clock, actor, "vm.delete.completed", name, AuditOutcome.Success,
                $"forwards={removed}", cancellationToken).ConfigureAwait(false);

            return new JobOutcome(new VmRemoveResult(name, removed));
        }
        catch (Exception ex)
        {
            var safe = SafeError.Describe(ex);
            progress.Report($"removal failed: {safe}");
            await AuditAsync(audit, clock, actor, "vm.delete.failed", name, AuditOutcome.Failure, safe,
                CancellationToken.None).ConfigureAwait(false);
            throw;
        }
    }

    private static Task AuditAsync(
        IAuditLog audit,
        IClock clock,
        string actor,
        string action,
        string target,
        AuditOutcome outcome,
        string? detail,
        CancellationToken cancellationToken) =>
        audit.AppendAsync(new AuditEntry(clock.UtcNow, actor, action, target, outcome, detail), cancellationToken);
}
