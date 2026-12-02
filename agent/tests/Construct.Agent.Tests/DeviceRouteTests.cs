using System.Net;
using System.Net.Http.Json;
using Construct.Agent.Tests.Support;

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
}
