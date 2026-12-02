using Constructd.Api.Source;
using Constructd.Core.Abstractions;
using Constructd.Core.Domain;
using Constructd.Core.Logic;
using Constructd.Core.Services;

namespace Constructd.Api.Jobs;

/// <summary>A provision step failed. The message is a code plus a safe explanation; never a value.</summary>
public sealed class ProvisionStepException(string step, string code, string message) : Exception($"{code}: {message}"), IConstructdError
{
    public string Step { get; } = step;
    public string Code { get; } = code;
}

/// <summary>
/// One run of the <c>provision</c> job: everything it needs, the secrets in their bag. <c>RestoreFollows</c>: a reinstall
/// whose restore waits for a device, so the rebuilt guest's signed-out agents are no lost sign-ins yet (F35).
/// </summary>
public sealed record ProvisionRun(
    string JobId,
    Vm Vm,
    SshTarget Target,
    string Commit,
    StoredDesiredState Desired,
    string? Channel,
    bool DeferProjectCommands,
    string DefaultSeedUser,
    string? BootstrapPublicKey,
    JobSecretBag Secrets,
    ProvisionRestore? Restore = null,
    bool RestoreFollows = false);

/// <summary>
/// A backup to restore after <c>provision.sh</c> and before the project commands (the PowerShell's
/// <c>-RestoreHostBackupId</c>). Its key is <see cref="ProvisionJob.BackupKeySecret"/> in the bag.
/// <paramref name="KnownHosts"/>: in a reinstall, the engine's own known_hosts file, which still holds
/// the VM's key from before; until the restore the run trusts the new VM's key from a file of the job.
/// </summary>
public sealed record ProvisionRestore(string BackupId, string? KnownHosts = null);

/// <summary>
/// The <c>provision</c> job (design 7.3): the guest steps of <c>Provision-AgentVM.ps1</c>, run by the
/// engine. Steps, in order: <c>source</c> (the cached release source as the PowerShell's archive),
/// <c>copy</c> (upload and unpack), <c>provision</c> (<c>bin/provision.sh</c> with the PowerShell's
/// environment), <c>project-commands</c> (the deferred phase, only when the run deferred it),
/// <c>restore</c> (only with a backup to restore: <c>construct backup restore</c>, the key on stdin),
/// <c>applied</c> (read <c>/etc/construct/provisioned.env</c>), <c>finish</c> (the PowerShell's reboot
/// rule). Each step is safe to run again, so a failed job is retried from the start.
///
/// Cancellation is honoured between steps. Secrets reach the guest only on stdin, into a 0600 file
/// the root shell sources and removes; every line is passed through the bag's filter before it is
/// reported, so nothing that is stored can hold one.
/// </summary>
public sealed class ProvisionJob(ISshRunner ssh, ISourceCache sources, IVmAppliedStateStore applied,
    IPersistedJobRunner phases, RecoveryMarks marks, IClock clock, Constructd.Api.Devices.DeviceSshKeys deviceKeys,
    Constructd.Api.Devices.AccountBackupKeys backupKeys, VmAgents agents, IVmDesiredStateSource desiredStates)
{
    public static readonly string[] Steps = ["source", "copy", "provision", "restore", "project-commands", "applied", "finish"];
    private static readonly TimeSpan ShortTimeout = TimeSpan.FromMinutes(5);
    private static readonly TimeSpan ProvisionTimeout = TimeSpan.FromHours(4);
    private static readonly string[] SecretVariables =
        [ProvisionScript.VmTokenVariable, ProvisionScript.CloneCredentialsVariable, ProvisionScript.ServeWebTokenVariable];
    public const string SudoPasswordSecret = "sudoPassword";
    /// <summary>The backup key <c>E</c> (<c>AGE-SECRET-KEY-1…</c>) of the backup a run restores.</summary>
    public const string BackupKeySecret = "backupKey";

    /// <summary>How many sections a first run expects of <c>provision.sh</c>, which names them only as they come.</summary>
    public const int ExpectedGuestSections = 40;

    /// <summary>The bar's words for an engine step (1-3 words); <c>provision.sh</c> names its own sections.</summary>
    public static string Label(string step) => step switch
    {
        ProvisionStart.Step => "Starting the VM",
        "source" => "Preparing source",
        "copy" => "Copying files",
        "provision" => "Provisioning",
        "restore" => "Restoring backup",
        "project-commands" => "Project commands",
        "applied" => "Checking",
        "finish" => "Finishing",
        "media" => "Preparing image",
        "backup" => "Backing up",
        "delete" => "Deleting VM",
        "create" => "Creating VM",
        _ => step,
    };

    /// <summary>The sub-steps a first provision expects, for the bar's weights (<see cref="JobProgressTracker.Expect"/>).</summary>
    public static IEnumerable<string> ExpectedSteps(bool restore) => Steps.Where(s => restore || s != "restore");

    public async Task<JobOutcome> RunAsync(ProvisionRun run, IProgress<string> progress, CancellationToken cancel)
    {
        JobProgressTracker.Current?.Expect(ExpectedSteps(run.Restore is not null), GuestStep, ExpectedGuestSections);
        var context = new Context(run, progress);
        var seedUser = run.Desired.Desired.Settings.SeedUser ?? run.DefaultSeedUser;
        // A provision (also of a reinstalled guest) may start from a fresh disk: device keys are written again.
        deviceKeys.Forget(run.Vm);
        var errors = new List<ProvisionStepError>();
        // A failure that is no optional guest step's (the deferred phase broke off): the job fails after the run.
        var phaseBroken = false;
        string? payloadHash = null;
        string? tarPath = null;
        try
        {
            // ── source ───────────────────────────────────────────────────────────────
            await BeginAsync(context, "source", cancel);
            var item = await sources.EnsureAsync(run.Commit, new LineProgress(line => context.Line(line)), CancellationToken.None, run.JobId);
            payloadHash = item.Sha256;
            tarPath = Path.Combine(Path.GetTempPath(), $"construct-provision-{run.JobId}.tar.gz");
            var open = await sources.OpenAsync(run.Commit, CancellationToken.None);
            await using (open.Stream) await ProvisionSourceArchive.WriteTarGzAsync(open.Stream, run.Commit, tarPath, CancellationToken.None);
            context.Done($"source {run.Commit[..12]} ({item.SizeBytes} bytes, sha256 {item.Sha256[..12]})");

            // ── copy ─────────────────────────────────────────────────────────────────
            await BeginAsync(context, "copy", cancel);
            // A VM adopted from the old client (reached as root, no seed user recorded) keeps the account the old
            // client made, as the old client asked the guest before each provision: SSH_USER, when it exists there.
            if (run.Target.IsRoot && run.Desired.Desired.Settings.SeedUser is null &&
                await GuestSeedUserAsync(context) is { } kept && kept != run.DefaultSeedUser)
            {
                run = run with { DefaultSeedUser = kept };
                context.Run = run;
                seedUser = kept;
            }

            await RootAsync(context, "copy", "rm -f " + ProvisionScript.RemoteArchive, required: true);
            try { await ssh.CopyAsync(run.Target, tarPath, ProvisionScript.RemoteArchive, CancellationToken.None); }
            catch (Exception ex) when (ex is not OperationCanceledException)
            { throw new ProvisionStepException("copy", "copy-failed", SafeError.Describe(ex)); }
            await RootAsync(context, "copy", ProvisionScript.UnpackCommand(seedUser), required: true);
            context.Done("repo in place at " + ProvisionScript.RepoDir);

            // ── provision ────────────────────────────────────────────────────────────
            await BeginAsync(context, "provision", cancel);
            var input = EnvInput(run, payloadHash);
            var main = await GuestScriptAsync(context, "provision", ProvisionScript.ProvisionCommand(ProvisionScript.MainEnvironment(input)),
                ProvisionScript.MainEnvironment(input), SecretVariables);
            var result = ProvisionScript.ParseResult(main.Lines);
            if (!result.IsValid)
                throw new ProvisionStepException("provision", "provision-result-missing", $"provision.sh did not report a valid result block (exit {main.ExitCode}).");
            errors.AddRange(result.Errors.Select(Redacted));
            if (main.ExitCode == 3 && result.ErrorCount == 0)
                throw new ProvisionStepException("provision", "provision-result-inconsistent", "provision.sh exited 3 but reported no failed step.");
            if (main.ExitCode is not (0 or 3))
                throw new ProvisionStepException("provision", "provision-critical-failure", $"provision.sh failed in a critical step (exit {main.ExitCode}).");
            if (main.ExitCode == 0 && result.ErrorCount != 0)
                throw new ProvisionStepException("provision", "provision-result-inconsistent", $"provision.sh exited 0 but reported {result.ErrorCount} failure(s).");
            context.Done(errors.Count == 0 ? "provisioning finished cleanly" : $"provisioning reached the end with {errors.Count} error(s)");

            // ── restore ──────────────────────────────────────────────────────────────
            if (run.Restore is { } restore)
            {
                await BeginAsync(context, "restore", cancel);
                await RestoreStepAsync(context, restore);
            }

            // ── project-commands ─────────────────────────────────────────────────────
            await BeginAsync(context, "project-commands", cancel);
            if (run.DeferProjectCommands)
            {
                var phaseVars = ProvisionScript.ProjectPhaseEnvironment(input);
                var phase = await GuestScriptAsync(context, "project-commands", ProvisionScript.ProvisionCommand(phaseVars), phaseVars,
                    [ProvisionScript.CloneCredentialsVariable]);
                var phaseResult = ProvisionScript.ParseResult(phase.Lines);
                // Invoke-DeferredProjectCommands: an unreadable result or a hard exit counts as one failure, and it is
                // no optional step's: the run goes on (applied state, keys, reboot) and the job fails at its end.
                phaseBroken = !phaseResult.IsValid || phase.ExitCode is not (0 or 3);
                errors.AddRange(phaseBroken
                    ? [new ProvisionStepError(ProvisionScript.ProjectCommandsTitle, phase.ExitCode, "")]
                    : phaseResult.Errors.Select(Redacted));
                if (phaseBroken) context.Report("project-commands", "failed", $"the project commands phase broke off (exit {phase.ExitCode})");
                else context.Done("project provisioning commands finished");
            }
            else
            {
                context.Report("project-commands", "skipped", "project commands ran inside the provision step");
            }

            // ── applied ──────────────────────────────────────────────────────────────
            await BeginAsync(context, "applied", cancel);
            var appliedState = await ReadAppliedAsync(context, run);
            context.Done(appliedState is null ? "the guest's provisioned.env could not be read" : "applied state recorded");

            // ── finish ───────────────────────────────────────────────────────────────
            await BeginAsync(context, "finish", cancel);
            await WriteDeviceKeysAsync(context, run);
            await EnrolBackupKeyAsync(context, run);
            await ReportAgentsAsync(context, run, run.RestoreFollows);
            var rebooted = await FinishAsync(context, run, seedUser);
            context.Done(rebooted ? "the VM reboots in a few seconds" : "the VM keeps running");

            // Optional guest steps that failed are warnings: the job is done (F41). A broken phase is a failure.
            var outcome = Result(run, payloadHash, errors, phaseBroken ? "project-commands" : null, phaseBroken ? "project-commands-failed" : null,
                rebooted, appliedState);
            if (phaseBroken)
                throw new JobFailureException("project-commands-failed: the project commands phase broke off.", outcome);
            return new JobOutcome(outcome);
        }
        catch (ProvisionStepException ex)
        {
            context.Report(ex.Step, "failed", context.Secrets.Redact(ex.Message));
            throw new JobFailureException(context.Secrets.Redact(ex.Message),
                Result(run, payloadHash, errors, ex.Step, ex.Code, false, null));
        }
        catch (SourceException ex)
        {
            context.Report("source", "failed", ex.Code);
            throw new JobFailureException("source-unavailable: " + ex.Code, Result(run, payloadHash, errors, "source", "source-unavailable", false, null));
        }
        catch (Exception ex) when (ex is not OperationCanceledException and not JobFailureException)
        {
            // An SSH timeout, a store failure: the step and what the guest reported so far stay in the result.
            var safe = context.Secrets.Redact(SafeError.Describe(ex));
            context.Report(context.Step, "failed", safe);
            throw new JobFailureException($"{context.Step}-failed: {safe}", Result(run, payloadHash, errors, context.Step, context.Step + "-failed", false, null));
        }
        finally
        {
            if (tarPath is not null) try { File.Delete(tarPath); } catch (IOException) { } catch (UnauthorizedAccessException) { }
            run.Secrets.Clear();
        }

        ProvisionStepError Redacted(ProvisionStepError e) =>
            e with { Title = run.Secrets.Redact(e.Title), LogPath = run.Secrets.Redact(e.LogPath) };
    }

    /// <summary>
    /// The <c>restore</c> job (design 7.1): one chosen stored backup into the running VM, as the
    /// client's <c>backup-restore</c> action does. The key came from a device, in the bag.
    /// </summary>
    /// <remarks>
    /// With <see cref="ProvisionRun.DeferProjectCommands"/> (a pre-reinstall backup), the project commands run again after
    /// the restore; their failures are the job's warnings, since the restore itself is done and is never run twice.
    /// </remarks>
    public async Task<JobOutcome> RestoreOnlyAsync(ProvisionRun run, IProgress<string> progress, CancellationToken cancel)
    {
        JobProgressTracker.Current?.Expect(run.DeferProjectCommands ? ["restore", "project-commands"] : ["restore"], GuestStep, run.DeferProjectCommands ? 2 : 0);
        var context = new Context(run, progress) { Step = "restore" };
        var restore = run.Restore ?? throw new InvalidOperationException("A restore run names its backup.");
        try
        {
            await BeginAsync(context, "restore", cancel);
            await RestoreStepAsync(context, restore);
            var warnings = run.DeferProjectCommands ? await ProjectCommandsAfterRestoreAsync(context, cancel) : [];
            await ReportAgentsAsync(context, run, false);
            return new JobOutcome(new RestoreJobResult(restore.BackupId, true, null, null, null, warnings.Count == 0 ? null : warnings));
        }
        catch (ProvisionStepException ex)
        {
            var safe = context.Secrets.Redact(ex.Message);
            context.Report(ex.Step, "failed", safe);
            throw new JobFailureException(safe, new RestoreJobResult(restore.BackupId, false, ex.Step, ex.Code, safe));
        }
        catch (Exception ex) when (ex is not OperationCanceledException and not JobFailureException)
        {
            var safe = context.Secrets.Redact(SafeError.Describe(ex));
            context.Report(context.Step, "failed", safe);
            throw new JobFailureException($"restore-failed: {safe}", new RestoreJobResult(restore.BackupId, false, context.Step, "restore-failed", safe));
        }
        finally { run.Secrets.Clear(); }
    }

    /// <summary>The project phase of <c>provision.sh</c> after a restore job's restore; the VM keeps running.</summary>
    private async Task<IReadOnlyList<ProvisionStepError>> ProjectCommandsAfterRestoreAsync(Context context, CancellationToken cancel)
    {
        var run = context.Run;
        await BeginAsync(context, "project-commands", cancel);
        var input = new ProvisionEnvInput(run.Vm.Name, run.Desired.Desired, run.DefaultSeedUser, run.Commit, run.Target.IsRoot, true,
            new HashSet<string>(StringComparer.Ordinal), null, run.Desired.Hash, run.Channel);
        var vars = ProvisionScript.ProjectPhaseEnvironment(input, rebootFollows: false);
        var phase = await GuestScriptAsync(context, "project-commands", ProvisionScript.ProvisionCommand(vars), vars, []);
        var result = ProvisionScript.ParseResult(phase.Lines);
        if (!result.IsValid || phase.ExitCode is not (0 or 3))
        {
            context.Report("project-commands", "failed", $"the project commands phase broke off (exit {phase.ExitCode})");
            return [new ProvisionStepError(ProvisionScript.ProjectCommandsTitle, phase.ExitCode, "")];
        }

        context.Done(result.ErrorCount == 0 ? "project provisioning commands finished" : $"project provisioning commands finished with {result.ErrorCount} error(s)");
        return [.. result.Errors.Select(e => e with { Title = run.Secrets.Redact(e.Title), LogPath = run.Secrets.Redact(e.LogPath) })];
    }

    /// <summary>
    /// <c>construct backup restore --from-host ID</c> with the key as the first line of stdin: the guest
    /// downloads, decrypts and restores the backup, brings back its profiles, serve-web token and
    /// recipients, and tells the host. Run at most once over a VM (design 7.1): the start is recorded
    /// before the guest begins, and while a restore that started has not finished (its job recipient
    /// removed included), no restore runs over the VM, because it may hold data written since. Only an exit that says the restore
    /// never touched the VM (a key, transfer or lock failure) clears the record.
    /// </summary>
    private async Task RestoreStepAsync(Context context, ProvisionRestore restore)
    {
        var run = context.Run;
        var key = run.Secrets.Get(BackupKeySecret);
        if (!BackupJobKey.IsIdentity(key))
            throw new ProvisionStepException("restore", "secret-missing", $"{BackupKeySecret}: the key of backup {restore.BackupId} is needed to restore it; a device that can open the backup supplies it.");
        var earlier = await marks.GetRestoreAsync(run.Vm, CancellationToken.None);
        if (earlier is { CompletedAt: null })
            throw new ProvisionStepException("restore", "restore-already-ran", ManualRestore(earlier.BackupId, earlier.StartedAt));

        var started = clock.UtcNow;
        await marks.SetRestoreAsync(run.Vm, new RecoveryMarks.Restore(run.Vm.Created, restore.BackupId, run.JobId, started, null), CancellationToken.None);
        GuestRun result;
        try
        {
            result = await RootCommandAsync(context, "restore", BackupScript.RestoreReportingHostKeys(restore.BackupId), ProvisionTimeout, key + "\n");
        }
        catch (ProvisionStepException ex) when (ex.Code == "secret-missing")
        {
            // sudo refused before anything ran.
            await marks.SetRestoreAsync(run.Vm, null, CancellationToken.None);
            throw;
        }

        if (result.ExitCode != 0)
        {
            var untouched = BackupScript.RestoreLeftVmUntouched(result.ExitCode);
            if (untouched) await marks.SetRestoreAsync(run.Vm, null, CancellationToken.None);
            throw new ProvisionStepException("restore", "restore-failed", untouched
                ? $"restoring backup {restore.BackupId} failed before it changed the VM: {BackupScript.ExitMessage(result.ExitCode)}. The backup stays on the host; the restore can be run again."
                : $"restoring backup {restore.BackupId} failed: {BackupScript.ExitMessage(result.ExitCode)}; the guest's log is /var/log/construct/restore-config.log. "
                  + "The VM may be partly restored, so the engine does not run this restore again by itself.");
        }

        context.Report("restore", "running", $"backup {restore.BackupId} restored");

        // The backup's SSH host keys came back (S29): in a reinstall the stored key from before is right
        // again and the job's own file goes out of use. A backup without host keys (an older one) leaves the
        // new VM's key, which then replaces the stored one. A restore into the running VM that changed its
        // keys makes the stored one wrong: the next connection learns the restored one.
        // The keys the VM holds now were read in the restore's own session, which the engine had authenticated: they are
        // pinned as they are. A backup older than a host-key rotation brings back keys the stored pin no longer matches,
        // so the stored pin is never trusted blindly after a restore. Without that list (an older guest) the rules above apply.
        var hostKeys = BackupScript.HostKeys(result.Lines);
        var presented = BackupScript.PrintedHostKeys(result.Lines);
        if (restore.KnownHosts is { } stored)
        {
            var back = context.Run.Target with { KnownHostsFile = stored };
            if (presented.Count > 0) await ProvisionTargets.PinAsync(back, presented, CancellationToken.None);
            else if (!hostKeys.Replaced && !hostKeys.Kept) await ProvisionTargets.ForgetAsync(back, CancellationToken.None);
            context.Run = context.Run with { Target = back };
        }
        else if (hostKeys.Replaced)
        {
            if (presented.Count > 0) await ProvisionTargets.PinAsync(context.Run.Target, presented, CancellationToken.None);
            else await ProvisionTargets.ForgetAsync(context.Run.Target, CancellationToken.None);
        }

        // A backup made for a reinstall carries that job's recipient in its recipient list, and the
        // restore brings it back: it comes off again, whichever job restores the backup.
        var listed = await RootCommandAsync(context with { Quiet = true }, "restore", BackupScript.RecipientsList, ShortTimeout);
        var jobKeys = listed.ExitCode == 0 ? BackupScript.JobRecipients(listed.Lines) : null;
        if (jobKeys is null)
            throw new ProvisionStepException("restore", "recipient-remove-failed",
                $"the backup is restored, but the VM's backup recipients could not be read (exit {listed.ExitCode}); remove any recipient labelled "
                + $"'{BackupJobKey.Label}' with: sudo construct backup recipients remove FINGERPRINT.");
        foreach (var fingerprint in jobKeys)
        {
            var removed = await RootCommandAsync(context, "restore", BackupScript.RecipientsRemove(fingerprint), ShortTimeout);
            if (removed.ExitCode != 0)
                throw new ProvisionStepException("restore", "recipient-remove-failed",
                    $"the backup is restored, but a reinstall job's backup key {fingerprint} could not be removed from the VM (exit {removed.ExitCode}); "
                    + $"remove it with: sudo construct backup recipients remove {fingerprint}.");
            context.Report("restore", "running", $"removed the reinstall job's backup key {fingerprint[..16]}... from the VM");
        }

        // Finished only now: a run that stopped before this point is never restored over again.
        await marks.SetRestoreAsync(run.Vm, new RecoveryMarks.Restore(run.Vm.Created, restore.BackupId, run.JobId, started, clock.UtcNow), CancellationToken.None);
        context.Done($"backup {restore.BackupId} restored");
    }

    /// <summary>What a person does when a restore started before and may have changed the VM.</summary>
    public static string ManualRestore(string backupId, DateTimeOffset startedAt) =>
        $"backup {backupId} was already being restored into this VM ({startedAt:u}) and that run did not finish. "
        + "It is not restored again automatically: the VM may hold data written since. Save what is needed from the VM, "
        + $"then restore it by hand on the VM (sudo construct backup restore --from-host {backupId}, with the key a device unwraps: "
        + $"Provision-AgentVM.ps1 -Action backup-restore -BackupId {backupId}).";

    /// <summary>One root command on the guest for another job's step (a reinstall's backup steps), with this job's redaction.</summary>
    public async Task<(int ExitCode, IReadOnlyList<string> Lines)> RunGuestAsync(ProvisionRun run, IProgress<string> progress, string step,
        string command, string? input = null)
    {
        var result = await RootCommandAsync(new Context(run, progress) { Step = step }, step, command, ProvisionTimeout, input);
        return (result.ExitCode, result.Lines);
    }

    /// <summary>Reports a step state for another job, through this job's redaction.</summary>
    public static void Report(ProvisionRun run, IProgress<string> progress, string step, string state, string? line) =>
        new Context(run, progress).Report(step, state, line);

    private static ProvisionEnvInput EnvInput(ProvisionRun run, string payloadHash) => new(
        run.Vm.Name, run.Desired.Desired, run.DefaultSeedUser, run.Commit, run.Target.IsRoot, run.DeferProjectCommands,
        SecretVariables.Where(run.Secrets.Has).ToHashSet(StringComparer.Ordinal), payloadHash, run.Desired.Hash, run.Channel);

    private static ProvisionJobResult Result(ProvisionRun run, string? payloadHash, List<ProvisionStepError> errors,
        string? failedStep, string? code, bool rebooted, VmAppliedState? appliedState)
    {
        var failed = errors.ToArray();
        // Failed optional steps alone leave it succeeded: they are the job's warnings (JobWarnings).
        return new(run.Commit, payloadHash ?? "", run.Desired.Hash, run.Channel, failedStep is null,
            failedStep, code, failed, ProvisionScript.FixPrompt(failed), rebooted, appliedState);
    }

    private async Task BeginAsync(Context context, string step, CancellationToken cancel)
    {
        cancel.ThrowIfCancellationRequested();
        context.Step = step;
        JobProgressTracker.Current?.Begin(step, Label(step));
        await phases.SetPhaseAsync(context.Run.JobId, step, CancellationToken.None);
        context.Report(step, "running", null);
    }

    /// <summary>The key prefix of the guest's own sections on the bar (<c>provision.sh</c>'s step markers).</summary>
    public const string GuestStep = "guest:";

    /// <summary>
    /// A progress marker of the guest (<c>::construct-step LABEL|TITLE</c> before each <c>provision.sh</c> section,
    /// <c>::construct-progress PERCENT</c> from a section that measures itself) goes to the bar, never to the log.
    /// </summary>
    private static bool Marker(string line)
    {
        if (line.StartsWith(ProvisionScript.StepMarker, StringComparison.Ordinal))
        {
            if (ProvisionScript.ParseStepMarker(line) is { } section) JobProgressTracker.Current?.Begin(GuestStep + section.Title, section.Label);
            return true;
        }

        if (line.StartsWith(ProvisionScript.ProgressMarker, StringComparison.Ordinal))
        {
            if (int.TryParse(line.AsSpan(ProvisionScript.ProgressMarker.Length).Trim(), System.Globalization.NumberStyles.None,
                    System.Globalization.CultureInfo.InvariantCulture, out var percent))
                JobProgressTracker.Current?.Fraction(percent / 100d);
            return true;
        }

        return false;
    }

    private sealed record GuestRun(int ExitCode, IReadOnlyList<string> Lines);

    /// <summary>
    /// Runs a <c>provision.sh</c> call as root with its secrets staged first: written over stdin into a
    /// 0600 file in the guest's <c>/tmp</c> by the connecting user, sourced and removed by the root
    /// shell. The sudo password, when there is one, is the only stdin of the root command.
    /// </summary>
    private async Task<GuestRun> GuestScriptAsync(Context context, string step, string command,
        IReadOnlyList<KeyValuePair<string, string>> vars, IReadOnlyList<string> secretNames)
    {
        if (ProvisionScript.Invalid(vars) is { } bad)
            throw new ProvisionStepException(step, "settings-invalid", $"the setting {bad} holds a line break.");
        var secrets = context.Run.Secrets.Entries(secretNames);
        string? secretFile = null;
        if (secrets.Count > 0)
        {
            secretFile = "/tmp/.construct-provision-secrets." + Guid.NewGuid().ToString("n");
            var staged = await ssh.RunAsync(context.Run.Target, ProvisionScript.StageFileCommand(secretFile),
                ProvisionScript.SecretFile(secrets), context.LineSink(), ShortTimeout, CancellationToken.None);
            if (staged != 0) throw new ProvisionStepException(step, "secret-stage-failed", $"the secrets could not be staged on the guest (exit {staged}).");
        }

        return await RootCommandAsync(context, step, ProvisionScript.WithSecrets(secretFile, command), ProvisionTimeout);
    }

    /// <param name="input">More stdin for the command itself, after the sudo password (a key, one line).</param>
    private async Task<GuestRun> RootCommandAsync(Context context, string step, string command, TimeSpan timeout, string? input = null)
    {
        var sudoPassword = context.Run.Target.IsRoot ? null : context.Run.Secrets.Get(SudoPasswordSecret);
        var lines = new List<string>();
        var sink = context.LineSink(lines);
        var stdin = (sudoPassword is null ? "" : sudoPassword + "\n") + input;
        var exit = await ssh.RunAsync(context.Run.Target, ProvisionScript.AsRoot(command, context.Run.Target.IsRoot, sudoPassword is not null),
            stdin.Length == 0 ? null : stdin, sink, timeout, CancellationToken.None);
        if (exit != 0 && sudoPassword is null && !context.Run.Target.IsRoot && lines.Any(l => l.Contains("sudo: a password is required", StringComparison.Ordinal)))
            throw new ProvisionStepException(step, "secret-missing", $"{SudoPasswordSecret}: {context.Run.Target.User} needs a password for sudo on this guest.");
        if (exit == 255 && !lines.Any(l => l == ProvisionScript.ResultStart))
            throw new ProvisionStepException(step, "ssh-failed", $"the guest could not be reached over SSH as {context.Run.Target.User}@{context.Run.Target.Host}:{context.Run.Target.Port}.");
        return new(exit, lines);
    }

    /// <summary>The account the guest names as its seed user (<c>SSH_USER</c>), when that account exists there.</summary>
    private async Task<string?> GuestSeedUserAsync(Context context)
    {
        var read = await RootCommandAsync(context with { Quiet = true }, "copy", ProvisionScript.GuestSeedUserCommand, ShortTimeout);
        var user = read.ExitCode == 0 ? read.Lines.Select(l => l.Trim()).FirstOrDefault(l => l.Length > 0) : null;
        return user is not null && ProvisionScript.IsSafeUserName(user) ? user : null;
    }

    private async Task<GuestRun> RootAsync(Context context, string step, string command, bool required, string? input = null)
    {
        var run = await RootCommandAsync(context, step, command, ShortTimeout, input);
        if (required && run.ExitCode != 0)
            throw new ProvisionStepException(step, step + "-failed", $"a guest command of this step failed (exit {run.ExitCode}).");
        return run;
    }

    private async Task<VmAppliedState?> ReadAppliedAsync(Context context, ProvisionRun run)
    {
        var read = await RootCommandAsync(context with { Quiet = true }, "applied", ProvisionScript.ReadMarkerCommand, ShortTimeout);
        if (read.ExitCode != 0) return null;
        var marker = ProvisionScript.ParseMarker(string.Join('\n', read.Lines));
        string? Key(string name) => marker.TryGetValue(name, out var value) && value.Length > 0 ? value : null;
        var state = new VmAppliedState(Key("CONSTRUCT_COMMIT"), Key("CONSTRUCT_PAYLOAD_HASH"), Key("CONSTRUCT_DESIRED_HASH"),
            Key("CONSTRUCT_CHANNEL"), Key("INSTALLED_AT"), Key("REPROVISIONED_AT"), clock.UtcNow, run.JobId);
        await applied.SetAppliedAsync(run.Vm.Name, state, CancellationToken.None);
        return state;
    }

    /// <summary>
    /// The SSH keys of the owner's devices into root's <c>authorized_keys</c> (<see cref="Constructd.Api.Devices.DeviceSshKeys"/>).
    /// Not required: a VM that is not written now is written at its next heartbeat.
    /// </summary>
    private async Task WriteDeviceKeysAsync(Context context, ProvisionRun run)
    {
        if (!deviceKeys.Manages(run.Vm.Owner)) return;
        // Under the same lock as every other write of device keys, so a revocation in between is not overwritten.
        await deviceKeys.WriteWithAsync(run.Vm, async (script, _) =>
        {
            try
            {
                var written = await RootCommandAsync(context with { Quiet = true }, "finish", script, ShortTimeout);
                return written.ExitCode == 0 && written.Lines.Any(l => l.Trim() == Constructd.Api.Devices.DeviceSshKeys.Done);
            }
            catch (ProvisionStepException)
            {
                return false; // Unreachable or no sudo: the heartbeat writes them.
            }
        }, CancellationToken.None);
    }

    /// <summary>
    /// The account's backup key <c>B.pub</c> as a backup recipient, so a new or reinstalled VM encrypts its backups to
    /// the account from the start. Not required: a VM without it is enrolled by a device later.
    /// </summary>
    private async Task EnrolBackupKeyAsync(Context context, ProvisionRun run)
    {
        if (backupKeys.Of(run.Vm.Owner) is not { } key) return;
        try
        {
            var added = await RootCommandAsync(context with { Quiet = true }, "finish",
                BackupScript.RecipientsAdd(Constructd.Api.Devices.AccountBackupKeys.Label), ShortTimeout, key.Pem);
            context.Line(added.ExitCode == 0 ? "the account's backup key is enrolled" : $"the account's backup key was not enrolled (exit {added.ExitCode})");
        }
        catch (ProvisionStepException)
        {
            context.Line("the account's backup key was not enrolled (no SSH or sudo)");
        }
    }

    /// <summary>
    /// The guest's agent report, read as the job's last word (R10): the coding agents and whether each is signed in now
    /// that the run (and its restore) is done, so the pages are right the moment the job ends. Recorded as a report from
    /// outside a job: a sign-in the run lost is a lost sign-in, unless <paramref name="restoreFollows"/>. Not required: the
    /// guest's timer reports later.
    /// </summary>
    private async Task ReportAgentsAsync(Context context, ProvisionRun run, bool restoreFollows)
    {
        IReadOnlyList<VmAgentVersion>? reported = null;
        try
        {
            var read = await RootCommandAsync(context with { Quiet = true }, context.Step, ProvisionScript.AgentReportCommand, ShortTimeout);
            if (read.ExitCode == 0) reported = VmAgents.Parse(string.Join('\n', read.Lines));
        }
        catch (Exception ex) when (ex is ProvisionStepException or SshRunnerException)
        {
            // Unreachable, timed out or no sudo: the guest's timer reports.
        }

        if (reported is null)
        {
            context.Line("the coding agents are reported by the VM's next usage report");
            return;
        }

        var desired = await desiredStates.GetDesiredForAsync(run.Vm, CancellationToken.None);
        await agents.SaveAsync(run.Vm, reported, clock.UtcNow, CancellationToken.None, VmAgents.Chosen(desired?.Desired), busy: restoreFollows);
        context.Line("coding agents reported");
    }

    /// <summary>
    /// The PowerShell's last step. The bootstrap path (not root) always reboots. The root path reboots
    /// only when the guest asks for it (<c>/var/run/reboot-required</c>) and strips a leftover bootstrap
    /// key either way. On the bootstrap path the key stays: removing it would lock the engine out until
    /// it has the VM's own key.
    /// </summary>
    private async Task<bool> FinishAsync(Context context, ProvisionRun run, string seedUser)
    {
        var reboot = !run.Target.IsRoot;
        if (!reboot)
        {
            var probe = await RootCommandAsync(context with { Quiet = true }, "finish", ProvisionScript.RebootRequiredCommand, ShortTimeout);
            reboot = probe.ExitCode == 0 && probe.Lines.Any(l => l.Trim() == "yes");
        }

        var key = run.Target.IsRoot ? run.BootstrapPublicKey : null;
        if (reboot)
        {
            await RootAsync(context, "finish", ProvisionScript.RebootCommand(key, seedUser), required: false);
        }
        else if (key is not null)
        {
            await RootAsync(context, "finish", ProvisionScript.StripBootstrapCommand(key, seedUser), required: false);
        }

        return reboot;
    }

    private sealed record Context(ProvisionRun Run, IProgress<string> Progress)
    {
        /// <summary>The run; its target changes when a restore brought the VM's host keys back.</summary>
        public ProvisionRun Run { get; set; } = Run;

        public string Step { get; set; } = "source";
        public bool Quiet { get; init; }
        public JobSecretBag Secrets => Run.Secrets;

        public void Report(string step, string state, string? line)
        {
            var text = line is null ? null : Secrets.Redact(line);
            if (Progress is IJobStepProgress steps) steps.Report(new JobStepProgress(step, state, text));
            else Progress.Report(text ?? $"{step}: {state}");
        }

        public void Line(string line) => Report(Step, "running", ProvisionScript.CleanLine(line));

        public void Done(string line) => Report(Step, "succeeded", line);

        /// <summary>Collects every guest line (cleaned) and reports it unless the call is quiet.</summary>
        public IProgress<string> LineSink(List<string>? collect = null)
        {
            // Secrets the guest makes itself and prints are not in the bag; this call's filter drops them.
            var filter = new GuestOutputFilter();
            return new LineProgress(raw =>
            {
                var line = ProvisionScript.CleanLine(raw);
                if (Marker(line)) return;
                collect?.Add(line);
                if (!Quiet && filter.Pass(line) is { } shown) Report(Step, "running", shown);
            });
        }
    }

    /// <summary>A synchronous sink: <see cref="Progress{T}"/> would post to the pool and reorder lines.</summary>
    private sealed class LineProgress(Action<string> report) : IProgress<string>
    {
        public void Report(string value) => report(value);
    }
}
