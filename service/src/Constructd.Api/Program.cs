using Constructd.Api.Admin;
using Constructd.Api.Auth;
using Constructd.Api.Composition;
using Constructd.Api.Endpoints;
using Constructd.Api.Hosting;
using Constructd.Api.Https;
using Constructd.Api.Infrastructure;
using Constructd.Core.Configuration;
using Constructd.Store.Http;

// Every text the engine makes (job progress, errors, logs) reads the same on every host, whatever the PC's language:
// a German host once printed "2.167 / 3.891 MiB" for two gigabytes.
System.Globalization.CultureInfo.DefaultThreadCurrentCulture = System.Globalization.CultureInfo.InvariantCulture;
System.Globalization.CultureInfo.DefaultThreadCurrentUICulture = System.Globalization.CultureInfo.InvariantCulture;
System.Globalization.CultureInfo.CurrentCulture = System.Globalization.CultureInfo.InvariantCulture;
System.Globalization.CultureInfo.CurrentUICulture = System.Globalization.CultureInfo.InvariantCulture;

// ---- Admin CLI -----------------------------------------------------------------------------
// `constructd admin …` is the same executable in command-line mode: it works the stores directly,
// with no HTTP, which is how the first admin exists before anybody can authenticate. Nothing below
// runs in that mode — no listener, no jobs, no scheduler.
if (args.Length > 0 && string.Equals(args[0], AdminCli.Verb, StringComparison.OrdinalIgnoreCase))
{
    return await AdminCliHost.RunAsync(args[1..], CancellationToken.None);
}
// ---------------------------------------------------------------------------------------------

var builder = WebApplication.CreateBuilder(args);

// `constructd --fake` is shorthand for Constructd:Fake=true (local development without Hyper-V).
if (args.Any(arg => string.Equals(arg, "--fake", StringComparison.OrdinalIgnoreCase)))
{
    builder.Configuration.AddInMemoryCollection(new Dictionary<string, string?>
    {
        [$"{ConstructdOptions.SectionName}:Fake"] = "true",
    });
}

var options = new ConstructdOptions();
builder.Configuration.GetSection(ConstructdOptions.SectionName).Bind(options);
builder.Services.AddSingleton(options);

// The service's own log file (Constructd:FileLog), next to the database by default. The event
// log / journald keep what they had; the file is where a driver script's error text goes.
var logDirectory = FileLoggerProvider.Resolve(options);
if (logDirectory is not null)
{
    builder.Logging.AddProvider(new FileLoggerProvider(logDirectory, options.FileLog.RetentionDays));
}

// ---- Windows service hosting hook ---------------------------------------------------------
// Under the SCM this switches the lifetime to Windows-service mode; started from a console it is a
// no-op. Off Windows it is not called at all.
if (OperatingSystem.IsWindows())
{
    builder.Host.UseWindowsService();
}
// -------------------------------------------------------------------------------------------

if (!string.IsNullOrWhiteSpace(options.ListenUrl))
{
    var listenUrls = Constructd.Core.Logic.ListenUrls.Normalize(options.ListenUrl);
    // Plus the loopback endpoint the HTTPS shared port relays the vault pages to (docs/https-forwards.md).
    builder.WebHost.UseUrls(VaultRelayEndpoint.ListenUrl(options) is { } vaultRelayUrl
        ? $"{listenUrls};{vaultRelayUrl}"
        : listenUrls);
}

ConfigureTls(builder, options);

builder.Services.ConfigureHttpJsonOptions(json =>
{
    var shared = ApiJson.Options;
    json.SerializerOptions.PropertyNamingPolicy = shared.PropertyNamingPolicy;
    json.SerializerOptions.PropertyNameCaseInsensitive = shared.PropertyNameCaseInsensitive;
    json.SerializerOptions.NumberHandling = shared.NumberHandling;
    foreach (var converter in shared.Converters)
    {
        json.SerializerOptions.Converters.Add(converter);
    }
});

builder.Services.AddProblemDetails();
// The API contract document (service/openapi/constructd.v1.json); generated, not served.
builder.Services.AddConstructdOpenApi();
builder.Services.AddConstructdServices(options);
builder.Services.AddConstructdAuthentication(options);
builder.Services.AddConstructdAuthorization();
builder.Services.AddConstructdRecordStore(options);
builder.Services.AddProfileSync();

// One loop, two responsibilities: the idle evaluation (§4.7) and the host power reconcile (§4.13)
// both ride on the same tick, so either one being wanted is reason enough to run it. Turning idle
// evaluation off must not silently take the host's power request with it.
if (options.Idle.SchedulerEnabled || options.Power.KeepHostAwake)
{
    builder.Services.AddHostedService<IdleSchedulerService>();
}

if (options.ForwardReconcileSeconds > 0)
{
    builder.Services.AddHostedService<ForwardReconciliationService>();
}

var app = builder.Build();
if (logDirectory is not null)
{
    app.Logger.LogInformation("Service log: {Directory} ({Retention} days kept)", logDirectory, Math.Max(1, options.FileLog.RetentionDays));
}

if (options.Fake)
{
    app.Logger.LogWarning(
        "Running in FAKE mode: in-memory stores, no Hyper-V, and the {Scheme} authentication scheme " +
        "trusts the {Header} header. Never use this on a real host.",
        ConstructdSchemes.TestIdentity,
        ConstructdHeaders.TestIdentity);
}

// Outermost on purpose, and instead of UseExceptionHandler: every request outcome — including a
// failure inside routing or inside an authentication handler, where the presented plaintext token is in
// scope — is audited and answered here, with only a safe description of the failure logged. The
// framework's own exception handler would log the exception object, whose rendered form carries its
// message, stack trace and Data with it.
app.UseMiddleware<RequestOutcomeMiddleware>();

// The vault relay endpoint answers the vault pages and the routes they call, nothing else.
var vaultRelay = app.Services.GetRequiredService<VaultRelayEndpoint>();
app.Services.GetRequiredService<HttpsGateway>().VaultRelayPort = () => vaultRelay.Port;
app.Use(async (http, next) =>
{
    if (vaultRelay.IsRelayed(http) && !VaultRelayEndpoint.Allowed(http.Request.Path))
    {
        http.Response.StatusCode = StatusCodes.Status404NotFound;
        return;
    }

    await next(http);
});

app.UseStatusCodePages();
app.UseRouting();
app.UseAuthentication();
app.UseAuthorization();
app.UseMiddleware<MaintenanceFilter>();

app.MapGroup("/api/v1")
    .MapIdentityEndpoints()
    .MapAdminEndpoints()
    .MapVmEndpoints()
    .MapVmStorageEndpoints()
    .MapPrimaryCpuEndpoints()
    .MapPrimaryMemoryEndpoints()
    .MapVmNetworkEndpoints()
    .MapPrimaryNestedEndpoints()
    .MapPrimaryBootEndpoints()
    .MapPrimaryDiskEndpoints()
    .MapVsCodeWebEndpoints()
    .MapPrimaryMemoryFloorEndpoints()
    .MapForwardEndpoints()
    .MapIdleEndpoints()
    .MapBackupEndpoints()
    .MapTokenUsageEndpoints()
    .MapJobEndpoints()
    .MapEventEndpoints()
    .MapProvisionEndpoints()
    .MapRepairEndpoints()
    .MapAgentSignInEndpoints()
    .MapAgentUpdateEndpoints()
    .MapLocalAdoptionEndpoints()
    .MapLanAccessEndpoints()
    // Host administration feature routes: one hook per implementation pair.
    .MapHealthEndpoints()
    .MapHostAdminEndpoints()
    .MapIsoCatalogEndpoints()
    .MapCapacityEndpoints()
    .MapDelegationEndpoints()
    .MapMediaEndpoints()
    .MapSourceEndpoints()
    .MapConsoleEndpoints()
    .MapChildVmEndpoints()
    .MapLifecycleEndpoints()
    .MapChildConfigurationEndpoints()
    .MapUpdateEndpoints()
    .MapVmUpdateEndpoints()
    .MapNetworkEndpoints()
    .MapVaultEndpoints()
    .MapHttpsEndpoints()
    .MapEngineParticipationEndpoints()
    .MapProfileEndpoints();

// The store authenticates its own callers from the tokens it issued (8.1), not from the sign-in:
// anonymous for the authorization middleware, refused by the store unless a route says otherwise.
app.MapGroup("/api/v1/store").AllowAnonymous().MapRecordStore((route, action) => route.Audited(action, "id"));

// The key vault's phone pages: anonymous static files outside /api/v1.
app.MapVaultWebEndpoints();

await app.Services.GetRequiredService<UpdateRecoveryService>().ReconcileAsync(CancellationToken.None);

await Bootstrap.RunAsync(app.Services, CancellationToken.None);

// As app.RunAsync(), but a stop that runs past the shutdown timeout is logged, not thrown (EngineRun).
await EngineRun.RunAsync(app, app.Logger);

return 0;

// ---- helpers --------------------------------------------------------------------------------

/// <summary>TLS for the API; see <see cref="TlsComposition"/>.</summary>
static void ConfigureTls(WebApplicationBuilder builder, ConstructdOptions options)
{
    if (!TlsComposition.IsConfigured(options))
    {
        return;
    }

    builder.WebHost.ConfigureKestrel(kestrel => kestrel.ConfigureHttpsDefaults(https => TlsComposition.Apply(https, options)));
}

/// <summary>Exposed so the integration tests can drive the real host through WebApplicationFactory.</summary>
public partial class Program;
