using System.Text.Json;
using Constructd.Core.Abstractions;
using Constructd.Core.Configuration;
using Constructd.Core.Domain;
using Constructd.Fakes;
using Constructd.Proxmox;
using Microsoft.Extensions.Logging.Abstractions;

namespace Constructd.Tests.Proxmox;

/// <summary>
/// What the Proxmox driver actually runs: every operation is asserted as the exact <c>qm</c> /
/// <c>pvesh</c> argument vector, on a machine that has neither program. The state mapping pins the
/// one rule that matters most: <c>absent</c> comes from a successfully read resource list and
/// nothing else.
/// </summary>
public sealed class ProxmoxDriverTests
{
    private sealed class Collect(List<string> lines) : IProgress<string>
    {
        public void Report(string value) => lines.Add(value);
    }

    private const string Resources =
        """[{"type":"qemu","vmid":104,"name":"work-vm","node":"pve1","status":"running"},{"type":"qemu","vmid":105,"name":"other","node":"pve1"},{"type":"lxc","vmid":200,"name":"ct","node":"pve1"}]""";

    private static readonly VmDescriptor Descriptor =
        new("work-vm", Cpu: 4, RamGb: 8, DiskGb: 60, IsoPath: "local:snippets/construct-work-vm-user.yaml",
            Nested: true, AutomaticCheckpoints: false);

    [Theory]
    [InlineData(true, "host")]
    [InlineData(false, "x86-64-v2-AES")]
    public async Task Nested_selects_cpu_for_create_and_pending_setting(bool nested, string model)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout("[]").RespondStdout("104")
            .RespondStdout("").RespondStdout("").RespondStdout("").RespondStdout(Resources).RespondStdout(""));
        await driver.CreateVmAsync(Descriptor with { Nested = nested }, null, default);
        var argv = runner[2].Arguments.ToArray();
        Assert.Equal(model, argv[Array.IndexOf(argv, "--cpu") + 1]);
        await driver.SetNestedAsync("work-vm", nested, default);
        Assert.Equal(["set", "104", "--cpu", model], runner[6].Arguments);
    }

    [Theory]
    [InlineData("x86-64-v2-AES", "flags\t\t: fpu sse4_2 popcnt aes avx", "x86-64-v2-AES")]
    [InlineData("x86-64-v2-AES", "flags\t\t: fpu sse4_2 popcnt", "x86-64-v2")]
    [InlineData("host", "flags\t\t: fpu sse4_2 popcnt", "host")]
    [InlineData("x86-64-v3", "flags\t\t: fpu", "x86-64-v3")]
    public void Cpu_model_drops_the_AES_suffix_only_on_hosts_without_AES(string configured, string cpuInfo, string expected)
    {
        var path = Path.Combine(Path.GetTempPath(), "construct-cpuinfo-" + Guid.NewGuid().ToString("N"));
        try
        {
            File.WriteAllText(path, "processor\t: 0\n" + cpuInfo + "\nbugs\t\t: none\n");
            Assert.Equal(expected, ProxmoxCpuModel.Resolve(configured, path));
        }
        finally { File.Delete(path); }
    }
    [Fact]
    public void Cpu_model_keeps_the_configured_model_when_cpuinfo_is_unreadable() =>
        Assert.Equal("x86-64-v2-AES", ProxmoxCpuModel.Resolve("x86-64-v2-AES", Path.Combine(Path.GetTempPath(), "missing-" + Guid.NewGuid().ToString("N"))));
    [Theory]
    [InlineData("kvm_intel", "Y", true)]
    [InlineData("kvm_amd", "1", true)]
    [InlineData("kvm_intel", "N", false)]
    [InlineData("kvm_amd", "0", false)]
    public void Nested_probe_reads_loaded_module_parameter(string module, string value, bool expected)
    {
        var root = Path.Combine(Path.GetTempPath(), "construct-kvm-" + Guid.NewGuid().ToString("N"));
        try
        {
            Assert.False(ProxmoxNestedCapability.IsAvailable(root));
            var path = Path.Combine(root, module, "parameters");
            Directory.CreateDirectory(path);
            File.WriteAllText(Path.Combine(path, "nested"), value + "\n");
            Assert.Equal(expected, ProxmoxNestedCapability.IsAvailable(root));
        }
        finally { if (Directory.Exists(root)) Directory.Delete(root, true); }
    }

    [Theory]
    [InlineData(true)]
    [InlineData(false)]
    public async Task Network_configuration_updates_cloud_init_only_while_off(bool fixedAddress)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout(Resources)
            .RespondStdout("""{"status":"stopped"}""").RespondStdout("").RespondStdout(""));
        await driver.ConfigureNetworkAsync("work-vm", fixedAddress ? "203.0.113.50/24" : null,
            fixedAddress ? "203.0.113.1" : null, fixedAddress ? ["203.0.113.2", "203.0.113.3"] : null, default);
        Assert.Equal(fixedAddress
            ? new[] { "set", "104", "--ipconfig0", "ip=203.0.113.50/24,gw=203.0.113.1", "--nameserver", "203.0.113.2 203.0.113.3" }
            : new[] { "set", "104", "--ipconfig0", "ip=dhcp", "--delete", "nameserver" }, runner[2].Arguments);
        Assert.Equal(["cloudinit", "update", "104"], runner[3].Arguments);
    }

    [Theory]
    [InlineData("""{"status":"running"}""")]
    [InlineData("""{"status":"stopped","lock":"suspended"}""")]
    public async Task Network_configuration_refuses_running_and_saved_guests(string state)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout(Resources).RespondStdout(state));
        await Assert.ThrowsAsync<ProxmoxOperationException>(() => driver.ConfigureNetworkAsync("work-vm", null, null, null, default));
        Assert.All(runner.Calls, call => Assert.Equal("pvesh", call.FileName));
    }

    [Fact]
    public async Task Create_clones_the_image_seeds_cloud_init_resizes_and_starts()
    {
        var (driver, runner, seeds) = Driver(new RecordingProcessRunner()
            .RespondStdout("[]")            // resolve: no VM of that name yet
            .RespondStdout("\"104\"")       // nextid
            .RespondStdout("")              // qm create
            .RespondStdout("")              // qm disk resize
            .RespondStdout(""));            // qm start
        var progress = new List<string>();

        await driver.CreateVmAsync(Descriptor with { StartWithHost = true }, new Collect(progress), CancellationToken.None);

        Assert.Equal("pvesh", runner[0].FileName);
        Assert.Equal(["get", "/cluster/resources", "--type", "vm", "--output-format", "json"], runner[0].Arguments);
        Assert.Equal(["get", "/cluster/nextid", "--output-format", "json"], runner[1].Arguments);

        var create = runner[2];
        Assert.Equal("qm", create.FileName);
        Assert.Equal(
        [
            "create", "104", "--name", "work-vm", "--cores", "4", "--sockets", "1", "--cpu", "host",
            "--memory", "8192", "--ostype", "l26", "--scsihw", "virtio-scsi-single",
            "--scsi0", "local-lvm:0,import-from=local:import/construct-ubuntu-noble-xfs-amd64.qcow2,discard=on",
            "--ide2", "local-lvm:cloudinit", "--net0", "virtio,bridge=vmbr0", "--boot", "order=scsi0",
            "--onboot", "1", "--agent", "enabled=1", "--serial0", "socket", "--ipconfig0", "ip=dhcp",
            "--cicustom", "user=local:snippets/construct-work-vm-user.yaml", "--tags", "construct",
        ], create.Arguments);
        Assert.Equal(["disk", "resize", "104", "scsi0", "60G"], runner[3].Arguments);
        Assert.Equal(["start", "104"], runner[4].Arguments);
        Assert.Equal(5, runner.Calls.Count);
        Assert.Empty(seeds.Removed);
        Assert.Contains(progress, line => line.Contains("creating VM 104", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Create_of_a_vm_that_does_not_start_with_the_host_leaves_onboot_cleared()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout("[]").RespondStdout("\"104\"").RespondStdout("").RespondStdout("").RespondStdout(""));

        await driver.CreateVmAsync(Descriptor, null, CancellationToken.None);

        var argv = runner[2].Arguments.ToArray();
        Assert.Equal("0", argv[Array.IndexOf(argv, "--onboot") + 1]);
    }

    [Fact]
    public async Task Create_refuses_a_name_that_already_exists_before_touching_qm()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout(Resources));

        var ex = await Assert.ThrowsAsync<ProxmoxOperationException>(
            () => driver.CreateVmAsync(Descriptor, null, CancellationToken.None));

        Assert.Equal("create-vm", ex.Operation);
        Assert.Single(runner.Calls);
        Assert.DoesNotContain("qm", ex.Message, StringComparison.Ordinal);
    }

    [Fact]
    public async Task Create_needs_a_snippet_seed_not_an_iso_path()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner());

        await Assert.ThrowsAsync<ProxmoxOperationException>(() => driver.CreateVmAsync(
            Descriptor with { IsoPath = @"C:\isos\work-vm.iso" }, null, CancellationToken.None));
        await Assert.ThrowsAsync<ProxmoxOperationException>(() => driver.CreateVmAsync(
            Descriptor with { IsoPath = null }, null, CancellationToken.None));

        Assert.Empty(runner.Calls);
    }

    [Fact]
    public async Task A_failed_qm_call_reports_its_stderr_as_progress_but_not_in_the_error()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout("[]")
            .RespondStdout("104")
            .Respond(new ProcessResult(255, string.Empty, "storage 'local-lvm' does not exist\nsecond line", TimedOut: false)));
        var progress = new List<string>();

        var ex = await Assert.ThrowsAsync<ProxmoxOperationException>(
            () => driver.CreateVmAsync(Descriptor, new Collect(progress), CancellationToken.None));

        Assert.Equal("qm exited with 255", ex.Detail);
        Assert.DoesNotContain("local-lvm", ex.Message, StringComparison.Ordinal);
        Assert.Contains("qm: storage 'local-lvm' does not exist", progress);
        Assert.Equal(3, runner.Calls.Count);
    }

    [Fact]
    public async Task Remove_stops_a_running_vm_destroys_it_with_its_disks_and_drops_the_seed()
    {
        var (driver, runner, seeds) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources)
            .RespondStdout("""{"status":"running","qmpstatus":"running"}""")
            .RespondStdout("")
            .RespondStdout("""{"status":"running","qmpstatus":"running"}""")
            .RespondStdout("""{"status":"stopped"}""")
            .RespondStdout(""));

        await driver.RemoveVmAsync("work-vm", null, CancellationToken.None);

        Assert.Equal(["get", "/nodes/pve1/qemu/104/status/current", "--output-format", "json"], runner[1].Arguments);
        Assert.Equal(["stop", "104"], runner[2].Arguments);
        // The destroy waits until the node reports the VM off; qm stop returns before the process is gone.
        Assert.Equal(["get", "/nodes/pve1/qemu/104/status/current", "--output-format", "json"], runner[3].Arguments);
        Assert.Equal(["get", "/nodes/pve1/qemu/104/status/current", "--output-format", "json"], runner[4].Arguments);
        Assert.Equal(["destroy", "104", "--purge", "1", "--destroy-unreferenced-disks", "1", "--skiplock", "1"], runner[5].Arguments);
        Assert.Equal(["work-vm"], seeds.Removed);
    }

    [Fact]
    public async Task Remove_of_a_missing_vm_is_not_an_error()
    {
        var (driver, runner, seeds) = Driver(new RecordingProcessRunner().RespondStdout("[]"));
        var progress = new List<string>();

        await driver.RemoveVmAsync("gone", new Collect(progress), CancellationToken.None);

        Assert.Single(runner.Calls);
        Assert.Equal(["gone"], seeds.Removed);
        Assert.Contains(progress, line => line.Contains("nothing to remove", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Power_operations_map_onto_qm_and_mirror_intent_into_onboot()
    {
        // work-vm is a primary that never idles out: onboot follows its starts and stops.
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}""")
            .RespondStdout("").RespondStdout("")                                                         // start
            .RespondStdout(Resources).RespondStdout("""{"status":"running"}""")
            .RespondStdout("").RespondStdout("")                                                         // stop
            .RespondStdout(Resources).RespondStdout("")                                                  // save
            .RespondStdout(Resources).RespondStdout("")                                                  // cpu
            .RespondStdout(Resources).RespondStdout("""{"memory":"8192"}""").RespondStdout(""));      // memory

        await driver.StartAsync("work-vm", CancellationToken.None);
        await driver.StopAsync("work-vm", CancellationToken.None);
        await driver.SaveAsync("work-vm", CancellationToken.None);
        await driver.SetCpuCountAsync("work-vm", 6, CancellationToken.None);
        await driver.SetMemoryAsync("work-vm", 12, CancellationToken.None);

        Assert.Equal(["start", "104"], runner[2].Arguments);
        // Hyper-V's StartIfRunning equivalent: a started VM comes back after a node reboot...
        Assert.Equal(["set", "104", "--onboot", "1"], runner[3].Arguments);
        // ...and a stopped VM stays down, so the flag is cleared before the shutdown.
        Assert.Equal(["set", "104", "--onboot", "0"], runner[6].Arguments);
        Assert.Equal(["shutdown", "104", "--timeout", "120", "--forceStop", "1"], runner[7].Arguments);
        // A save keeps onboot set: the parked session resumes after a node reboot.
        Assert.Equal(["suspend", "104", "--todisk", "1"], runner[9].Arguments);
        Assert.Equal(["set", "104", "--cores", "6"], runner[11].Arguments);
        Assert.Equal(["set", "104", "--memory", "12288"], runner[14].Arguments);
        Assert.Equal(15, runner.Calls.Count);
        Assert.All(runner.Calls.Where(c => c.FileName == "qm"), c => Assert.DoesNotContain("--output-format", c.Arguments));
    }

    public static TheoryData<VmKind, int, IdleAction> NotStartingWithTheHost => new()
    {
        { VmKind.Child, 0, IdleAction.Off },
        { VmKind.Primary, 120, IdleAction.Save },
        { VmKind.Primary, 30, IdleAction.Shutdown },
    };

    [Theory]
    [MemberData(nameof(NotStartingWithTheHost))]
    public async Task A_child_or_a_primary_that_idles_out_keeps_onboot_cleared_through_start_and_save(VmKind kind, int timeout, IdleAction action)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}""").RespondStdout("").RespondStdout("")   // start
            .RespondStdout(Resources).RespondStdout("").RespondStdout(""),                                           // save
            kind, new IdlePolicy(timeout, action));

        await driver.StartAsync("work-vm", CancellationToken.None);
        await driver.SaveAsync("work-vm", CancellationToken.None);

        Assert.Equal(["start", "104"], runner[2].Arguments);
        // The start clears whatever an earlier start had set...
        Assert.Equal(["set", "104", "--onboot", "0"], runner[3].Arguments);
        // ...and the save clears it while the VM still runs: once saved, its configuration is locked.
        Assert.Equal(["set", "104", "--onboot", "0"], runner[5].Arguments);
        Assert.Equal(["suspend", "104", "--todisk", "1"], runner[6].Arguments);
        Assert.Equal(7, runner.Calls.Count);
    }

    [Theory]
    // Enabled mirrors the power state: up (running or saved) sets it, off clears it.
    [InlineData(true, """{"status":"running"}""", "{}", new[] { "set", "104", "--onboot", "1" })]
    [InlineData(true, """{"status":"stopped"}""", """{"onboot":1}""", new[] { "set", "104", "--onboot", "0" })]
    // A saved VM is locked; the onboot write alone skips the lock.
    [InlineData(true, """{"status":"stopped","lock":"suspended"}""", "{}", new[] { "set", "104", "--onboot", "1", "--skiplock", "1" })]
    [InlineData(false, """{"status":"stopped","lock":"suspended"}""", """{"onboot":1}""", new[] { "set", "104", "--onboot", "0", "--skiplock", "1" })]
    [InlineData(false, """{"status":"running"}""", """{"onboot":1}""", new[] { "set", "104", "--onboot", "0" })]
    // Already in place: no write.
    [InlineData(false, """{"status":"running"}""", "{}", null)]
    [InlineData(true, """{"status":"running"}""", """{"onboot":1}""", null)]
    [InlineData(false, """{"status":"stopped"}""", """{"onboot":0}""", null)]
    public async Task Start_with_host_sets_onboot_from_the_power_state(bool enabled, string status, string config, string[]? expected)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout(status).RespondStdout(config).RespondStdout(""));

        await driver.SetStartWithHostAsync("work-vm", enabled, CancellationToken.None);

        Assert.Equal(["get", "/nodes/pve1/qemu/104/config", "--output-format", "json"], runner[2].Arguments);
        var writes = runner.Calls.Where(c => c.FileName == "qm").ToList();
        if (expected is null) Assert.Empty(writes);
        else Assert.Equal(expected, Assert.Single(writes).Arguments);
    }

    [Theory]
    [InlineData("""{"memory":"16384"}""", 8192, new[] { "set", "104", "--balloon", "8192" })]
    [InlineData("""{"memory":"current=16384","balloon":6144}""", 8192, new[] { "set", "104", "--balloon", "8192" })]
    [InlineData("""{"memory":"16384","balloon":6144}""", null, new[] { "set", "104", "--delete", "balloon" })]
    [InlineData("""{"memory":8192,"balloon":"6144"}""", 8192, new[] { "set", "104", "--delete", "balloon" })]
    public async Task Memory_floor_sets_or_removes_the_balloon_minimum(string config, int? floor, string[] expected)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout(Resources).RespondStdout(config).RespondStdout(""));
        await driver.SetMemoryFloorAsync("work-vm", floor, CancellationToken.None);
        Assert.Equal(["get", "/nodes/pve1/qemu/104/config", "--output-format", "json"], runner[1].Arguments);
        Assert.Equal(expected, runner[2].Arguments);
        Assert.Equal(3, runner.Calls.Count);
    }

    [Theory]
    [InlineData("""{"memory":"16384","balloon":"6144"}""", 6144)]
    [InlineData("""{"memory":"16384"}""", null)]
    [InlineData("""{"memory":"8192"}""", 8192)]
    [InlineData("""{"memory":"16384","balloon":0}""", 6144)]
    [InlineData("""{"memory":"16384","balloon":"0"}""", null)]
    public async Task Memory_floor_already_in_place_runs_no_qm(string config, int? floor)
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner().RespondStdout(Resources).RespondStdout(config));
        await driver.SetMemoryFloorAsync("work-vm", floor, CancellationToken.None);
        Assert.Equal(2, runner.Calls.Count);
    }

    [Fact]
    public async Task Memory_resize_drops_a_balloon_minimum_that_no_longer_fits()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"memory":"16384","balloon":8192}""").RespondStdout("")
            .RespondStdout(Resources).RespondStdout("""{"memory":"16384","balloon":4096}""").RespondStdout(""));
        await driver.SetMemoryAsync("work-vm", 8, CancellationToken.None);
        await driver.SetMemoryAsync("work-vm", 8, CancellationToken.None);
        Assert.Equal(["set", "104", "--memory", "8192", "--delete", "balloon"], runner[2].Arguments);
        Assert.Equal(["set", "104", "--memory", "8192"], runner[5].Arguments);
    }

    [Fact]
    public async Task Start_of_a_saved_vm_syncs_the_guest_clock_through_qm_guest_exec()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""")
            .RespondStdout("").RespondStdout("")
            // Agent not up yet once, then the ping answers; exec reports the guest's exit code.
            .Respond(new ProcessResult(255, string.Empty, "QEMU guest agent is not running", TimedOut: false))
            .RespondStdout("")
            .RespondStdout("""{"exitcode":0,"exited":1}"""));

        var before = DateTimeOffset.UtcNow.ToUnixTimeSeconds();
        await driver.StartAsync("work-vm", CancellationToken.None);
        var after = DateTimeOffset.UtcNow.ToUnixTimeSeconds();

        Assert.Equal(["start", "104"], runner[2].Arguments);
        Assert.Equal(["guest", "cmd", "104", "ping"], runner[4].Arguments);
        Assert.Equal(runner[4].Arguments, runner[5].Arguments);
        var exec = runner[6].Arguments.ToArray();
        Assert.Equal(["guest", "exec", "104", "--timeout", "30", "--", "date", "-u", "-s"], exec[..9]);
        // The epoch is the node's clock at exec time, so pin its window rather than its value.
        Assert.Equal(10, exec.Length);
        Assert.StartsWith("@", exec[9], StringComparison.Ordinal);
        Assert.InRange(long.Parse(exec[9][1..], System.Globalization.CultureInfo.InvariantCulture), before, after);
        Assert.Equal(7, runner.Calls.Count);
        Assert.All(runner.Calls.Skip(4), c => Assert.Equal("qm", c.FileName));
    }

    [Fact]
    public async Task A_failed_clock_sync_does_not_fail_the_start()
    {
        // The agent answers, but exec is refused (a Windows guest, exec disabled, ...).
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""")
            .RespondStdout("").RespondStdout("")
            .RespondStdout("")
            .Respond(new ProcessResult(255, string.Empty, "guest-exec is disabled", TimedOut: false)));

        await driver.StartAsync("work-vm", CancellationToken.None);

        Assert.Equal(6, runner.Calls.Count);
    }

    [Fact]
    public async Task A_date_command_that_fails_in_the_guest_is_non_fatal_too()
    {
        // qm exits 0 even when the guest command fails; the JSON carries the real outcome.
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""")
            .RespondStdout("").RespondStdout("")
            .RespondStdout("")
            .RespondStdout("""{"exitcode":1,"exited":1}"""));

        await driver.StartAsync("work-vm", CancellationToken.None);

        Assert.Equal(6, runner.Calls.Count);
    }

    [Fact]
    public async Task Start_of_a_vm_that_was_off_does_not_touch_the_agent()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}""")
            .RespondStdout("").RespondStdout(""));

        await driver.StartAsync("work-vm", CancellationToken.None);

        Assert.Equal(4, runner.Calls.Count);
        Assert.DoesNotContain(runner.Calls, c => c.Arguments.Count > 0 && c.Arguments[0] == "guest");
    }

    [Fact]
    public async Task Stop_of_a_vm_that_is_off_or_saved_clears_onboot_but_issues_no_shutdown()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}""").RespondStdout("")
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""").RespondStdout(""));

        await driver.StopAsync("work-vm", CancellationToken.None);
        await driver.StopAsync("work-vm", CancellationToken.None);

        Assert.Equal(6, runner.Calls.Count);
        // A stop of a saved VM still means "stay down" across node reboots; Proxmox's suspend lock on the saved VM
        // would refuse the write, so that one write skips it.
        var writes = runner.Calls.Where(c => c.FileName == "qm").ToList();
        Assert.Equal(2, writes.Count);
        Assert.Equal(["set", "104", "--onboot", "0"], writes[0].Arguments);
        Assert.Equal(["set", "104", "--onboot", "0", "--skiplock", "1"], writes[1].Arguments);
    }

    [Fact]
    public async Task State_is_absent_only_from_a_read_list_and_unknown_when_pvesh_fails()
    {
        var (driver, _, _) = Driver(new RecordingProcessRunner()
            .RespondStdout("[]")
            .Respond(new ProcessResult(2, string.Empty, "connection refused", TimedOut: false))
            .RespondStdout(Resources).RespondStdout("""{"status":"running","qmpstatus":"paused"}""")
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""")
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}"""));

        Assert.Equal(VmState.Absent, await driver.GetStateAsync("work-vm", CancellationToken.None));
        Assert.Equal(VmState.Unknown, await driver.GetStateAsync("work-vm", CancellationToken.None));
        Assert.Equal(VmState.Paused, await driver.GetStateAsync("work-vm", CancellationToken.None));
        Assert.Equal(VmState.Saved, await driver.GetStateAsync("work-vm", CancellationToken.None));
        Assert.Equal(VmState.Off, await driver.GetStateAsync("work-vm", CancellationToken.None));
    }

    [Theory]
    [InlineData("""{"status":"running","lock":"suspending","qmpstatus":"finish-migrate"}""", VmState.Unknown)]
    [InlineData("""{"status":"running","lock":"suspending"}""", VmState.Unknown)]
    [InlineData("""{"status":"stopped","lock":"suspending"}""", VmState.Unknown)]
    [InlineData("""{"status":"stopped","lock":"suspended"}""", VmState.Saved)]
    public void Suspending_lock_maps_to_unknown_not_saved(string json, VmState expected)
    {
        using var document = JsonDocument.Parse(json);
        Assert.Equal(expected, ProxmoxDriver.MapState(document.RootElement));
    }

    [Fact]
    public async Task Save_and_resume_use_the_long_save_timeout_while_cold_start_keeps_the_short_one()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout("")                                                      // save
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped","lock":"suspended"}""")           // resume state
            .RespondStdout("").RespondStdout("").RespondStdout("").RespondStdout("""{"exitcode":0,"exited":1}""") // resume start + onboot + clock sync
            .RespondStdout(Resources).RespondStdout("""{"status":"stopped"}""")                              // cold start state
            .RespondStdout("").RespondStdout(""));                                                           // cold start + onboot

        await driver.SaveAsync("work-vm", CancellationToken.None);
        await driver.StartAsync("work-vm", CancellationToken.None);
        await driver.StartAsync("work-vm", CancellationToken.None);

        var suspend = Assert.Single(runner.Calls, c => c.FileName == "qm" && c.Arguments[0] == "suspend");
        var starts = runner.Calls.Where(c => c.FileName == "qm" && c.Arguments[0] == "start").ToArray();
        Assert.Equal(TimeSpan.FromMinutes(30), suspend.Timeout);
        Assert.Equal(2, starts.Length);
        Assert.Equal(TimeSpan.FromMinutes(30), starts[0].Timeout); // resume from saved state
        Assert.Equal(TimeSpan.FromMinutes(5), starts[1].Timeout);  // cold start
    }

    [Fact]
    public async Task A_vm_of_the_same_name_on_another_node_is_not_ours()
    {
        var elsewhere = """[{"type":"qemu","vmid":104,"name":"work-vm","node":"pve2"}]""";
        var (driver, _, _) = Driver(new RecordingProcessRunner().RespondStdout(elsewhere));

        Assert.Equal(VmState.Absent, await driver.GetStateAsync("work-vm", CancellationToken.None));
    }

    [Fact]
    public async Task Endpoint_is_the_guest_agents_first_real_ipv4_or_null_while_the_agent_is_silent()
    {
        var interfaces = """
            {"result":[
              {"name":"lo","ip-addresses":[{"ip-address":"127.0.0.1","ip-address-type":"ipv4"}]},
              {"name":"docker0","ip-addresses":[{"ip-address":"172.17.0.1","ip-address-type":"ipv4"}]},
              {"name":"eth0","ip-addresses":[{"ip-address":"fe80::1","ip-address-type":"ipv6"},{"ip-address":"203.0.113.201","ip-address-type":"ipv4"}]}
            ]}
            """;
        var (driver, runner, _) = Driver(new RecordingProcessRunner()
            .RespondStdout(Resources).RespondStdout(interfaces)
            .RespondStdout(Resources).Respond(new ProcessResult(2, string.Empty, "QEMU guest agent is not running", TimedOut: false))
            .RespondStdout("[]"));

        var endpoint = await driver.GetEndpointAsync("work-vm", CancellationToken.None);
        Assert.Equal(new Endpoint("203.0.113.201", 22), endpoint);
        Assert.Equal(["get", "/nodes/pve1/qemu/104/agent/network-get-interfaces", "--output-format", "json"], runner[1].Arguments);

        Assert.Null(await driver.GetEndpointAsync("work-vm", CancellationToken.None));
        Assert.Null(await driver.GetEndpointAsync("work-vm", CancellationToken.None));
    }

    [Fact]
    public void Guest_address_parsing_accepts_the_bare_array_too()
    {
        using var document = JsonDocument.Parse("""[{"name":"ens18","ip-addresses":[{"ip-address":"192.168.1.5","ip-address-type":"ipv4"}]}]""");
        Assert.Equal("192.168.1.5", ProxmoxDriver.ParseGuestAddress(document.RootElement));

        using var none = JsonDocument.Parse("""{"result":[{"name":"ens18","ip-addresses":[{"ip-address":"169.254.9.9","ip-address-type":"ipv4"}]}]}""");
        Assert.Null(ProxmoxDriver.ParseGuestAddress(none.RootElement));
    }

    [Fact]
    public void Capabilities_are_static_no_checkpoints_suspend_no_console()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner());

        var caps = driver.Capabilities;

        Assert.False(caps.Checkpoints);
        Assert.True(caps.Suspend);
        Assert.Equal(ConsoleKind.None, caps.Console.Kind);
        Assert.Empty(runner.Calls);
    }

    [Fact]
    public async Task Detach_media_is_a_no_op()
    {
        var (driver, runner, _) = Driver(new RecordingProcessRunner());
        await driver.DetachInstallMediaAsync("work-vm", CancellationToken.None);
        Assert.Empty(runner.Calls);
    }

    /// <summary>The driver, with the engine's record of <c>work-vm</c>: by default a primary that never idles
    /// out, which the host starts at its boot.</summary>
    private static (ProxmoxDriver Driver, RecordingProcessRunner Runner, RecordingSeeds Seeds) Driver(RecordingProcessRunner runner,
        VmKind kind = VmKind.Primary, IdlePolicy? idle = null)
    {
        var options = new ConstructdOptions
        {
            Backend = "proxmox",
            Proxmox = new ProxmoxOptions { Node = "pve1" },
        };
        var seeds = new RecordingSeeds();
        var vms = new InMemoryVmRepository();
        Assert.Equal(VmAddOutcome.Added, vms.AddAsync(new Vm("work-vm", "alice", 4, 8, 60, DateTimeOffset.UnixEpoch, VmState.Running,
            null, null, idle ?? IdlePolicy.Disabled, Vm.NoForwards, Kind: kind), 10, default).GetAwaiter().GetResult());
        return (new ProxmoxDriver(runner, options, seeds, vms, NullLogger<ProxmoxDriver>.Instance), runner, seeds);
    }

    private sealed class RecordingSeeds : IProxmoxSeedFiles
    {
        public List<string> Removed { get; } = [];

        public void Remove(string vmName) => Removed.Add(vmName);
    }
}
