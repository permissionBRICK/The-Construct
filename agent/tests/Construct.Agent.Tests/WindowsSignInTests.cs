using System.Net;
using System.Text;
using System.Text.Json.Nodes;
using Construct.Agent.Engines;
using Construct.Agent.Tests.Support;
using Microsoft.AspNetCore.Builder;
using Microsoft.AspNetCore.Hosting;
using Microsoft.AspNetCore.Http;
using Microsoft.Extensions.DependencyInjection;

namespace Construct.Agent.Tests;

/// <summary>
/// Adding an engine with the Windows sign-in instead of a token. Negotiate cannot run here: the fake signs in
/// with the engine's fake-mode stand-in (<c>X-Constructd-Test-Identity</c>), which the engine challenges with
/// <c>TestIdentity</c>; the flow around it (challenge read without a credential, pinned connection, the sign-in
/// dropped at enrolment) is the real one.
/// </summary>
public sealed class WindowsSignInTests
{
    private sealed class FakeSignIn(string scheme, string user) : IWindowsSignIn
    {
        public int Sent;

        public string Scheme => scheme;

        public HttpMessageHandler Apply(SocketsHttpHandler pinned) => new Stamp(this, user) { InnerHandler = pinned };

        private sealed class Stamp(FakeSignIn owner, string user) : DelegatingHandler
        {
            protected override Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
            {
                Interlocked.Increment(ref owner.Sent);
                request.Headers.Add("X-Constructd-Test-Identity", user);
                return base.SendAsync(request, ct);
            }
        }
    }

    [Fact]
    public async Task Without_a_Windows_sign_in_the_route_says_it_is_not_available()
    {
        using var engine = new EngineHost();
        await using var laptop = await TestAgent.StartAsync();
        var added = await laptop.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true }, HttpStatusCode.NotImplemented);
        Assert.Equal("not-available", added["code"]!.GetValue<string>());
    }

    [Fact]
    public async Task The_first_device_adds_an_engine_and_sets_up_with_the_Windows_user_and_then_uses_its_device_token()
    {
        using var engine = new EngineHost();
        await engine.AddUserAsync("alice");
        var signIn = new FakeSignIn("TestIdentity", "alice");
        await using var laptop = await TestAgent.StartAsync(windowsSignIn: signIn);

        var added = await laptop.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true });
        Assert.True(added["signedIn"]!.GetValue<bool>());
        var id = added["id"]!.GetValue<string>();

        await laptop.PostAsync("api/device/setup", new { engine = id, deviceName = "laptop" });
        var state = await laptop.GetAsync("api/state");
        Assert.True(state["device"]!["registered"]!.GetValue<bool>());
        var listed = state["engines"]![0]!;
        Assert.True(listed["enrolled"]!.GetValue<bool>());
        Assert.False(listed["signedIn"]!.GetValue<bool>());

        // From now on the device token alone: the Windows sign-in is not used again.
        var sent = signIn.Sent;
        await laptop.GetAsync($"api/engines/{id}/api/v1/vms");
        Assert.Equal(sent, signIn.Sent);
        Assert.Contains("\"WindowsSignIn\": false", laptop.StateFileText().Replace("\"windowsSignIn\"", "\"WindowsSignIn\""));
    }

    [Fact]
    public async Task An_engine_that_does_not_offer_it_or_a_wrong_pin_gets_no_sign_in()
    {
        using var engine = new EngineHost();
        await engine.AddUserAsync("alice");
        var negotiate = new FakeSignIn("Negotiate", "alice");
        await using var laptop = await TestAgent.StartAsync(windowsSignIn: negotiate);

        // The fake engine challenges with its stand-in, not Negotiate: refused before any sign-in is sent.
        var refused = await laptop.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true }, HttpStatusCode.Conflict);
        Assert.Equal("no-windows-sign-in", refused["code"]!.GetValue<string>());
        Assert.Equal(0, negotiate.Sent);

        // Another certificate than the one confirmed: nothing answers, nothing is added.
        await using var other = await TestAgent.StartAsync(windowsSignIn: new FakeSignIn("TestIdentity", "alice"));
        var wrong = await other.PostAsync("api/engines", new { address = engine.Url, pin = new string('A', 64), windowsSignIn = true }, HttpStatusCode.BadGateway);
        Assert.Equal("engine-unreachable", wrong["code"]!.GetValue<string>());
        Assert.Empty((await other.GetAsync("api/state"))["engines"]!.AsArray());

        // A user the engine does not know.
        var stranger = await other.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true, userToken = "x" }, HttpStatusCode.BadRequest);
        Assert.Equal("invalid-request", stranger["code"]!.GetValue<string>());
        await using var mallory = await TestAgent.StartAsync(windowsSignIn: new FakeSignIn("TestIdentity", "mallory"));
        var unknown = await mallory.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true }, HttpStatusCode.Forbidden);
        Assert.Equal("not-enrolled", unknown["code"]!.GetValue<string>());
    }

    /// <summary>
    /// Simulates SocketsHttpHandler's Negotiate round trip: sends the request without credentials first, and when the
    /// engine answers 401 with the advertised scheme resends the same HttpRequestMessage (and its body) with credentials.
    /// </summary>
    private sealed class ChallengeRetrySignIn(string scheme, string user) : IWindowsSignIn
    {
        public int Retries;

        public string Scheme => scheme;

        public HttpMessageHandler Apply(SocketsHttpHandler pinned) => new RetryHandler(this, scheme, user) { InnerHandler = pinned };

        private sealed class RetryHandler(ChallengeRetrySignIn owner, string scheme, string user) : DelegatingHandler
        {
            protected override async Task<HttpResponseMessage> SendAsync(HttpRequestMessage request, CancellationToken ct)
            {
                var first = await base.SendAsync(request, ct).ConfigureAwait(false);
                if (first.StatusCode != HttpStatusCode.Unauthorized ||
                    !first.Headers.WwwAuthenticate.Any(h => string.Equals(h.Scheme, scheme, StringComparison.OrdinalIgnoreCase)))
                    return first;
                first.Dispose();
                Interlocked.Increment(ref owner.Retries);
                request.Headers.Remove("X-Constructd-Test-Identity");
                request.Headers.Add("X-Constructd-Test-Identity", user);
                return await base.SendAsync(request, ct).ConfigureAwait(false);
            }
        }
    }

    private sealed class NegotiateEchoFilter : IStartupFilter
    {
        public List<(bool Authenticated, string Body)> Received { get; } = [];

        public Action<IApplicationBuilder> Configure(Action<IApplicationBuilder> next) => app =>
        {
            app.Use(call => async context =>
            {
                if (context.Request.Path == "/api/v1/test-echo")
                {
                    using var reader = new StreamReader(context.Request.Body, Encoding.UTF8);
                    var body = await reader.ReadToEndAsync();
                    var authed = context.Request.Headers.ContainsKey("X-Constructd-Test-Identity");
                    lock (Received) Received.Add((authed, body));
                    if (!authed)
                    {
                        context.Response.StatusCode = StatusCodes.Status401Unauthorized;
                        context.Response.Headers.WWWAuthenticate = "TestIdentity";
                        return;
                    }

                    context.Response.ContentType = "application/json";
                    await context.Response.WriteAsync(new JsonObject { ["length"] = body.Length, ["body"] = body }.ToJsonString());
                    return;
                }

                await call(context);
            });
            next(app);
        };
    }

    [Fact]
    public async Task Proxied_requests_with_a_body_survive_the_Windows_sign_in_401_challenge()
    {
        var echo = new NegotiateEchoFilter();
        using var engine = new EngineHost(services => services.AddSingleton<IStartupFilter>(echo));
        await engine.AddUserAsync("alice");
        var signIn = new ChallengeRetrySignIn("TestIdentity", "alice");
        await using var laptop = await TestAgent.StartAsync(windowsSignIn: signIn);

        var added = await laptop.PostAsync("api/engines", new { address = engine.Url, pin = engine.Pin, windowsSignIn = true });
        var id = added["id"]!.GetValue<string>();

        // Small JSON body (typical lifecycle/idle-policy write).
        var smallPayload = """{"action":"start"}""";
        using (var smallReq = new HttpRequestMessage(HttpMethod.Post, $"api/engines/{id}/api/v1/test-echo")
        {
            Content = new StringContent(smallPayload, Encoding.UTF8, "application/json"),
        })
        {
            using var smallResp = await laptop.Api.SendAsync(smallReq);
            Assert.Equal(HttpStatusCode.OK, smallResp.StatusCode);
            var json = JsonNode.Parse(await smallResp.Content.ReadAsStringAsync())!;
            Assert.Equal(smallPayload, json["body"]!.GetValue<string>());
        }

        // Larger body past EnableBuffering's 30 KB memory threshold (file-backed path).
        var largePayload = new string('x', 40 * 1024);
        using (var largeReq = new HttpRequestMessage(HttpMethod.Put, $"api/engines/{id}/api/v1/test-echo")
        {
            Content = new StringContent(largePayload, Encoding.UTF8, "text/plain"),
        })
        {
            using var largeResp = await laptop.Api.SendAsync(largeReq);
            Assert.Equal(HttpStatusCode.OK, largeResp.StatusCode);
            var json = JsonNode.Parse(await largeResp.Content.ReadAsStringAsync())!;
            Assert.Equal(largePayload.Length, json["length"]!.GetValue<int>());
            Assert.Equal(largePayload, json["body"]!.GetValue<string>());
        }

        // Chunked request (no Content-Length header).
        var chunkedPayload = """{"timeoutMinutes":30,"action":"save"}""";
        using (var chunkedReq = new HttpRequestMessage(HttpMethod.Put, $"api/engines/{id}/api/v1/test-echo")
        {
            Content = new PushStreamContent(chunkedPayload),
        })
        {
            chunkedReq.Headers.TransferEncodingChunked = true;
            using var chunkedResp = await laptop.Api.SendAsync(chunkedReq);
            Assert.Equal(HttpStatusCode.OK, chunkedResp.StatusCode);
            var json = JsonNode.Parse(await chunkedResp.Content.ReadAsStringAsync())!;
            Assert.Equal(chunkedPayload, json["body"]!.GetValue<string>());
        }

        Assert.True(signIn.Retries >= 3);
        Assert.Equal(6, echo.Received.Count);
        Assert.Equal((false, smallPayload), echo.Received[0]);
        Assert.Equal((true, smallPayload), echo.Received[1]);
        Assert.Equal((false, largePayload), echo.Received[2]);
        Assert.Equal((true, largePayload), echo.Received[3]);
        Assert.Equal((false, chunkedPayload), echo.Received[4]);
        Assert.Equal((true, chunkedPayload), echo.Received[5]);
    }

    private sealed class PushStreamContent(string text) : HttpContent
    {
        protected override async Task SerializeToStreamAsync(Stream stream, TransportContext? context)
        {
            var bytes = Encoding.UTF8.GetBytes(text);
            await stream.WriteAsync(bytes);
        }

        protected override bool TryComputeLength(out long length)
        {
            length = -1;
            return false;
        }
    }
}
