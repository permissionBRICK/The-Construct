using System.Net;
using System.Net.Http.Json;
using System.Runtime.CompilerServices;
using Construct.Agent.Tests.Support;
using Construct.Companion.Core.Abstractions;
using Construct.Companion.Core.Audio;
using Construct.Companion.Fakes;

namespace Construct.Agent.Tests;

/// <summary>The device routes over the local API: the token, what a platform lacks, the settings.</summary>
public sealed class DeviceRouteTests
{
    [Fact]
    public async Task Device_routes_need_the_token_and_answer_not_available_for_what_the_platform_lacks()
    {
        await using var agent = await TestAgent.StartAsync();
        using var anonymous = new HttpClient { BaseAddress = agent.Api.BaseAddress };
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.GetAsync("api/connections")).StatusCode);
        Assert.Equal(HttpStatusCode.Unauthorized, (await anonymous.PostAsync("api/update/everything", null)).StatusCode);

        var features = await agent.GetAsync("api/device/features");
        Assert.Equal("fake", features["platform"]!.GetValue<string>());
        Assert.False(features["microphone"]!.GetValue<bool>());
        Assert.False(features["shell"]!.GetValue<bool>());
        Assert.Empty((await agent.GetAsync("api/connections")).AsArray());
        var shell = await agent.PostAsync("api/shell/open", new { surface = "win" }, HttpStatusCode.NotImplemented);
        Assert.Equal("not-available", shell["code"]!.GetValue<string>());
        await agent.PostAsync("api/connections/e1/work/open", new { what = "vscode" }, HttpStatusCode.NotFound);
    }

    [Fact]
    public async Task Settings_take_a_channel_automatic_updates_and_start_with_the_os()
    {
        await using var agent = await TestAgent.StartAsync();

        using var bad = await agent.Api.PutAsJsonAsync("api/device/settings", new { channel = "http://plain.example/manifest.json" });
        Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        using var good = await agent.Api.PutAsJsonAsync("api/device/settings", new { channel = "nightly", autoUpdate = true, startWithOs = true });
        Assert.Equal(HttpStatusCode.OK, good.StatusCode);

        var settings = await agent.GetAsync("api/device/settings");
        Assert.Equal(("nightly", true, true), (settings["channel"]!.GetValue<string>(), settings["autoUpdate"]!.GetValue<bool>(), settings["startWithOs"]!.GetValue<bool>()));
        var update = await agent.GetAsync("api/update");
        Assert.Equal("nightly", update["channel"]!.GetValue<string>());
        Assert.False(update["installed"]!.GetValue<bool>());
    }

    [Fact]
    public async Task Notifications_are_on_by_default_and_the_switch_is_kept()
    {
        await using var agent = await TestAgent.StartAsync();
        Assert.True((await agent.GetAsync("api/device/settings"))["notifications"]!.GetValue<bool>());

        using var off = await agent.Api.PutAsJsonAsync("api/device/settings", new { notifications = false });
        Assert.Equal(HttpStatusCode.OK, off.StatusCode);
        var settings = await agent.GetAsync("api/device/settings");
        Assert.False(settings["notifications"]!.GetValue<bool>());
        Assert.Equal("stable", settings["channel"]!.GetValue<string>());

        // Another change leaves the switch as it is; an old device.json without it reads as on.
        using var other = await agent.Api.PutAsJsonAsync("api/device/settings", new { autoUpdate = true });
        Assert.False((await agent.GetAsync("api/device/settings"))["notifications"]!.GetValue<bool>());
        var file = Path.Combine(agent.Directory, "old-device.json");
        File.WriteAllText(file, """{"channel":"nightly","autoUpdate":false}""");
        Assert.True(new Device.DeviceSettings(file).Read().Notifications);
    }

    [Fact]
    public async Task Open_log_shows_the_agents_log_in_the_file_manager_or_answers_not_available()
    {
        await using var agent = await TestAgent.StartAsync();
        var missing = await agent.PostAsync("api/device/log", null, HttpStatusCode.NotImplemented);
        Assert.Equal("not-available", missing["code"]!.GetValue<string>());
        Assert.Empty(agent.Platform.Opened);

        agent.Platform.FileManager = true;
        await agent.PostAsync("api/device/log", null, HttpStatusCode.NoContent);
        Assert.Equal(["folder:" + Path.Combine(agent.Directory, "shell.log")], agent.Platform.Opened);
    }

    [Fact]
    public async Task Save_file_saves_through_the_device_dialog_says_cancelled_or_answers_not_available()
    {
        await using var agent = await TestAgent.StartAsync();
        var body = new { fileName = "work-token-usage.json", content = "{\"vm\":\"work\"}", filterLabel = "JSON file", extension = "json" };

        // No dialog on this device: 501, and the UI downloads it in its browser.
        var missing = await agent.PostAsync("api/device/save-file", body, HttpStatusCode.NotImplemented);
        Assert.Equal("not-available", missing["code"]!.GetValue<string>());

        var target = Path.Combine(agent.Directory, "chosen.json");
        agent.Platform.SaveDialog = _ => target;
        var saved = await agent.PostAsync("api/device/save-file", body, HttpStatusCode.OK);
        Assert.True(saved["saved"]!.GetValue<bool>());
        Assert.False(saved["cancelled"]!.GetValue<bool>());
        Assert.Equal(target, saved["path"]!.GetValue<string>());
        Assert.Equal(("work-token-usage.json", "{\"vm\":\"work\"}", "JSON file", "json"), Assert.Single(agent.Platform.Saved) is var f ? (f.Name, f.Content, f.FilterLabel, f.Extension) : default);

        agent.Platform.SaveDialog = _ => null;
        var cancelled = await agent.PostAsync("api/device/save-file", body, HttpStatusCode.OK);
        Assert.False(cancelled["saved"]!.GetValue<bool>());
        Assert.True(cancelled["cancelled"]!.GetValue<bool>());
        Assert.Single(agent.Platform.Saved);
    }

    [Theory]
    [InlineData("../evil.json")]
    [InlineData("C:\\evil.json")]
    [InlineData("")]
    [InlineData("a|b.json")]
    public async Task Save_file_refuses_a_name_with_a_folder(string name)
    {
        await using var agent = await TestAgent.StartAsync();
        agent.Platform.SaveDialog = _ => Path.Combine(agent.Directory, "x");
        var refused = await agent.PostAsync("api/device/save-file", new { fileName = name, content = "x" }, HttpStatusCode.BadRequest);
        Assert.Equal("invalid-request", refused["code"]!.GetValue<string>());
        Assert.Empty(agent.Platform.Saved);
        Assert.Equal("Not a file extension.", Http.SaveFileRules.Problem(new Http.SaveFileRequest("a.json", "x", null, "j/s")) ?? "");
    }

    /// <summary>A microphone with two capture devices that records which device each capture opened.</summary>
    private sealed class TwoMicrophones : IAudioCapture
    {
        public System.Collections.Concurrent.ConcurrentQueue<string?> Opened { get; } = new();

        public Task<IReadOnlyList<AudioDevice>> EnumerateDevicesAsync(CancellationToken cancellationToken = default) =>
            Task.FromResult<IReadOnlyList<AudioDevice>>([new("{0.0.1.00000000}.{built-in}", "Built-in microphone", true), new("{0.0.1.00000000}.{headset}", "Headset")]);

        public async IAsyncEnumerable<ReadOnlyMemory<byte>> CaptureAsync(string? deviceId, [EnumeratorCancellation] CancellationToken cancellationToken = default)
        {
            Opened.Enqueue(deviceId);
            yield return new byte[] { 1, 2 };
            await Task.Delay(Timeout.Infinite, cancellationToken).ContinueWith(_ => { }, TaskScheduler.Default);
        }
    }

    [Fact]
    public async Task Microphones_are_listed_and_the_chosen_device_is_kept_with_empty_meaning_the_system_default()
    {
        await using var agent = await TestAgent.StartAsync();

        // No microphone support on this device (Linux): an empty list, the system default.
        var none = await agent.GetAsync("api/device/microphones");
        Assert.Empty(none["devices"]!.AsArray());
        Assert.Null(none["selected"]);
        Assert.Null((await agent.GetAsync("api/device/settings"))["micDevice"]);

        agent.Platform.Microphone = new TwoMicrophones();
        var listed = await agent.GetAsync("api/device/microphones");
        Assert.Equal(["Built-in microphone", "Headset"], listed["devices"]!.AsArray().Select(d => d!["name"]!.GetValue<string>()).ToArray());
        Assert.True(listed["devices"]![0]!["isDefault"]!.GetValue<bool>());

        using (var chosen = await agent.Api.PutAsJsonAsync("api/device/settings", new { micDevice = "{0.0.1.00000000}.{headset}" }))
            Assert.Equal(HttpStatusCode.OK, chosen.StatusCode);
        Assert.Equal("{0.0.1.00000000}.{headset}", (await agent.GetAsync("api/device/microphones"))["selected"]!.GetValue<string>());
        // Another change leaves the choice as it is.
        using (var other = await agent.Api.PutAsJsonAsync("api/device/settings", new { autoUpdate = true }))
            Assert.Equal("{0.0.1.00000000}.{headset}", (await agent.GetAsync("api/device/settings"))["micDevice"]!.GetValue<string>());

        using (var bad = await agent.Api.PutAsJsonAsync("api/device/settings", new { micDevice = "a\u0001b" }))
            Assert.Equal(HttpStatusCode.BadRequest, bad.StatusCode);
        using (var reset = await agent.Api.PutAsJsonAsync("api/device/settings", new { micDevice = "" }))
            Assert.Equal(HttpStatusCode.OK, reset.StatusCode);
        Assert.Null((await agent.GetAsync("api/device/microphones"))["selected"]);
    }

    [Fact]
    public async Task The_shared_capture_opens_the_device_chosen_when_it_starts()
    {
        var microphone = new TwoMicrophones();
        string? choice = null;
        await using var capture = new SharedAudioCapture(microphone, selectDevice: () => choice);

        var first = new FakeAudioConnection();
        await (await capture.AttachAsync(first, CancellationToken.None)).DisposeAsync();
        choice = "{0.0.1.00000000}.{headset}";
        var second = new FakeAudioConnection();
        var held = await capture.AttachAsync(second, CancellationToken.None);
        var until = DateTime.UtcNow.AddSeconds(10);
        while (microphone.Opened.Count < 2 && DateTime.UtcNow < until) await Task.Delay(20);
        await held.DisposeAsync();
        Assert.Equal([null, "{0.0.1.00000000}.{headset}"], microphone.Opened.ToArray());
    }
}
