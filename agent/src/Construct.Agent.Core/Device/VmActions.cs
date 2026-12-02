using System.Text.Json.Nodes;
using Construct.Companion.Core;
using Construct.Companion.Core.Abstractions;
using Construct.Companion.Core.State;

namespace Construct.Agent.Device;

/// <summary>
/// What opened: <paramref name="Kind"/> says how T3 Code opened (<c>desktop</c>, or the kind of pairing link the browser got);
/// <paramref name="ThreadOpened"/> whether it opened on the thread that was asked for (only T3 Desktop with the thread's
/// environment can).
/// </summary>
public sealed record OpenResult(string What, string Alias, string? Kind = null, bool ThreadOpened = false);

public sealed record ShareView(string Unc, string? Letter);

/// <summary>
/// A one-time T3 Code pairing link for T3 Desktop (11.4): <c>pairUrl</c> (the forwarded one), every link the VM
/// offers in its order, and the scope set it carries (<c>administrative</c> on Construct's T3 build, else <c>standard</c>).
/// </summary>
public sealed record T3PairingLink(string PairUrl, IReadOnlyList<T3PairingLinkEntry> Links, string Scopes);

public sealed record T3PairingLinkEntry(string Kind, string PairUrl);

/// <summary>
/// The "open" actions of a VM (11.2: T3 Code, VS Code, an SSH terminal) and its workspace share, as the
/// Companion's dispatcher ran them (<c>openT3</c>, <c>openAgentWeb</c>, <c>connect</c>, <c>Mount-RepoShare</c>),
/// without prompts: T3 Code opens (or brings to the front) the patched T3 Code desktop app Construct installed on this
/// device, and only without one the first web link the VM offers (its order: the user's proxy, the forward, direct).
/// T3 Code can be asked to open one thread (a repair's): the desktop app takes it as the link
/// <c>t3code://threads/{environment}/{thread}</c> on its command line, which a running app gets as well and brings to
/// the front; the web UI opens as without a thread, and the caller names the thread. A repair that started on this
/// device opens its thread by itself in the desktop app only (<see cref="OpenThreadInDesktopAsync"/>).
/// </summary>
public sealed partial class VmActions(VmLinks links, IDevicePlatform platform)
{
    public const string Workspace = "/root/repos";

    /// <summary>Whether something listens on 127.0.0.1 at a port; tests replace it.</summary>
    public Func<int, CancellationToken, Task<bool>> ProbeLoopback { get; init; } = ProbeAsync;

    /// <summary>Waits between probes of a console forward; tests replace it.</summary>
    public Func<TimeSpan, CancellationToken, Task> Delay { get; init; } = (span, ct) => Task.Delay(span, ct);

    /// <summary>How long a minted console link's forward is waited for before it is closed and minted again.</summary>
    public TimeSpan ConsoleForwardWait { get; init; } = TimeSpan.FromSeconds(10);

    /// <summary>A T3 Code id as a link's path segment takes it (the engine's rule for a repair's thread).</summary>
    [System.Text.RegularExpressions.GeneratedRegex("^[A-Za-z0-9._:%~-]{1,200}$")]
    private static partial System.Text.RegularExpressions.Regex T3IdPattern();

    public Task<OpenResult> OpenAsync(string engine, string vm, string what, CancellationToken ct) => OpenAsync(engine, vm, what, null, null, ct);

    /// <summary>Opens the VM in <paramref name="what"/>; T3 Code on the thread <paramref name="threadId"/> of the VM's T3 environment where it can.</summary>
    public async Task<OpenResult> OpenAsync(string engine, string vm, string what, string? environmentId, string? threadId, CancellationToken ct)
    {
        environmentId = CheckThread(what, environmentId, threadId);
        var target = links.Target(engine, vm);
        switch (what)
        {
            case "vscode":
                links.WriteAlias(target);
                await platform.OpenAsync("vscode://vscode-remote/ssh-remote+" + Uri.EscapeDataString(target.Alias) +
                    string.Join('/', Workspace.Split('/').Select(Uri.EscapeDataString)), ct).ConfigureAwait(false);
                return new(what, target.Alias);
            case "ssh":
                links.WriteAlias(target);
                await platform.OpenTerminalAsync(target.Alias, ct).ConfigureAwait(false);
                return new(what, target.Alias);
            case "t3":
            {
                var threadLink = ThreadLink(environmentId, threadId);
                if (await platform.OpenT3DesktopAsync(threadLink, ct).ConfigureAwait(false)) return new(what, target.Alias, "desktop", threadLink is not null);
                var ssh = links.Transport(engine, vm);
                var pairing = await ssh.RunRemoteScriptAsync(T3Code.BuildPairingScript(new JsonObject { ["name"] = vm }), TimeSpan.FromSeconds(90), ct).ConfigureAwait(false);
                if (pairing.Code == 7) throw new AgentFailure(409, "t3-forward-not-ready", "T3 Code's port forward is not ready yet; try again in a moment.");
                var link = pairing.Code == 0 ? T3Code.ExtractPairLinks(pairing.Stdout).FirstOrDefault() : null;
                var url = link?.PairUrl ?? (pairing.Code == 0 ? T3Code.ExtractPairUrl(pairing.Stdout) : "");
                if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https"))
                    throw new AgentFailure(502, "t3-no-link", "T3 Code did not return a pairing link.");
                // The pairing link carries a one-time token: it goes to the browser, never into an answer or a log.
                await platform.OpenAsync(uri.AbsoluteUri, ct).ConfigureAwait(false);
                return new(what, target.Alias, link?.Kind ?? "direct");
            }

            default:
                throw new AgentFailure(400, "invalid-request", "Open takes t3, vscode or ssh.");
        }
    }

    /// <summary>
    /// Opens T3 Desktop on the thread <paramref name="threadId"/> of the VM's T3 environment, and nothing else: false, with
    /// nothing opened, when Construct's T3 Desktop is not installed here or the thread has no environment to be named by.
    /// Never the web UI, whose pairing link would open a browser tab by itself.
    /// </summary>
    public async Task<bool> OpenThreadInDesktopAsync(string engine, string vm, string? environmentId, string threadId, CancellationToken ct)
    {
        environmentId = CheckThread("t3", environmentId, threadId);
        links.Target(engine, vm);
        return ThreadLink(environmentId, threadId) is { } link && await platform.OpenT3DesktopAsync(link, ct).ConfigureAwait(false);
    }

    /// <summary>The environment id, null when empty; throws for a thread anywhere but in T3 Code or ids unfit for a link.</summary>
    private static string? CheckThread(string what, string? environmentId, string? threadId)
    {
        if (string.IsNullOrEmpty(environmentId)) environmentId = null;
        if (threadId is not null && (what != "t3" || !T3IdPattern().IsMatch(threadId) || environmentId is not null && !T3IdPattern().IsMatch(environmentId)))
            throw new AgentFailure(400, "invalid-request", "A thread opens in T3 Code only, by ids of letters, digits and . _ : % ~ -.");
        return environmentId;
    }

    /// <summary>The link T3 Desktop opens a thread by; null without both ids.</summary>
    private static string? ThreadLink(string? environmentId, string? threadId) => threadId is not null && environmentId is not null
        ? $"t3code://threads/{Uri.EscapeDataString(environmentId)}/{Uri.EscapeDataString(threadId)}" : null;

    /// <summary>
    /// Mints a pairing link for T3 Desktop on one of the user's own running VMs, as <c>Get-ConstructT3PairingLink.ps1</c>
    /// did over SSH: the label names the VM (<c>construct-t3-desktop</c> for the default one), ten minutes, the
    /// administrative scopes where the VM's T3 offers them. The link carries a one-time token: it is returned to the
    /// caller only, never logged or put into a message.
    /// </summary>
    public async Task<T3PairingLink> T3PairingAsync(string engine, string vm, CancellationToken ct)
    {
        links.Target(engine, vm);
        if (!System.Text.RegularExpressions.Regex.IsMatch(vm, "^[a-z0-9][a-z0-9-]{0,62}$")) throw new AgentFailure(400, "invalid-request", "Not a VM name.");
        var ssh = links.Transport(engine, vm);
        var label = vm == "agent-vm" ? "construct-t3-desktop" : "construct-t3-desktop-" + vm;
        var pairing = await ssh.RunRemoteScriptAsync(DesktopPairingScript(label), TimeSpan.FromSeconds(90), ct).ConfigureAwait(false);
        switch (pairing.Code)
        {
            case 0:
                break;
            case 2:
                throw new AgentFailure(409, "t3-not-installed", "T3 Code is not installed on the VM.");
            case 7:
                throw new AgentFailure(409, "t3-forward-not-ready", "T3 Code's port forward is not ready yet; try again in a moment.");
            default:
                throw new AgentFailure(502, "t3-no-link", "T3 Code did not return a pairing link.");
        }

        var stdout = pairing.Stdout ?? "";
        var scopes = System.Text.RegularExpressions.Regex.Match(stdout, @"(?m)^CONSTRUCT_PAIRING_SCOPES=(administrative|standard)\s*$") is { Success: true } m ? m.Groups[1].Value : "standard";
        if (System.Text.RegularExpressions.Regex.Match(stdout, @"(?m)^CONSTRUCT_T3_CA_B64=([A-Za-z0-9+/=]+)\s*$") is { Success: true } caMatch)
        {
            try
            {
                var pem = System.Text.Encoding.UTF8.GetString(Convert.FromBase64String(caMatch.Groups[1].Value));
                if (pem.Contains("-----BEGIN CERTIFICATE-----", StringComparison.Ordinal))
                    await platform.TrustT3CaAsync(vm, pem, ct).ConfigureAwait(false);
            }
            catch (FormatException) { /* ignore malformed CA payload; pairing continues */ }
        }

        var json = System.Text.RegularExpressions.Regex.Replace(stdout, @"(?m)^CONSTRUCT_(?:PAIRING_SCOPES=\w+|T3_CA_B64=[A-Za-z0-9+/=]+)\s*$", "").Trim();
        var offered = T3Code.ExtractPairLinks(json).Select(l => new T3PairingLinkEntry(l.Kind, l.PairUrl)).ToList();
        var url = offered.FirstOrDefault(l => l.Kind == "forwarded")?.PairUrl ?? T3Code.ExtractPairUrl(json);
        if (!Uri.TryCreate(url, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https"))
            throw new AgentFailure(502, "t3-no-link", "T3 Code did not return a pairing link.");
        return new T3PairingLink(url, offered, scopes);
    }

    /// <summary>The old Desktop script's guest side (<c>Get-ConstructT3PairingLink.ps1</c> before the agent), with the shared pairing helper.</summary>
    private static string DesktopPairingScript(string label) => """
        set -uo pipefail
        CONFIG_FILE=/etc/construct/config.env
        cfgget() {
          _v="$(sed -n "s/^$1=//p" "$CONFIG_FILE" 2>/dev/null | head -1)"
          case "$_v" in
            "'"*"'") _v="${_v#\'}"; _v="${_v%\'}"; _v="${_v//\'\\\'\'/\'}" ;;
          esac
          printf '%s' "$_v"
        }
        command -v t3 >/dev/null 2>&1 || { echo "t3 is not installed on the VM" >&2; exit 2; }
        T3CODE_PORT="$(cfgget T3CODE_PORT)"; T3CODE_PORT="${T3CODE_PORT:-5177}"
        ext="$(cfgget CONSTRUCT_EXTERNAL_HOST)"

        """ + GuestScripts.Render("construct-t3-pairing-base") + """

        base="$(t3base "${ext:-$(hostname).mshome.net}")" || exit 7
        scopes=standard
        extra=""
        if t3 auth pairing create --help 2>&1 | grep -q -- '--scopes'; then
          scopes=administrative; extra="--scopes administrative"
        fi
        out="$(t3pair "$base" --json --ttl 10m --label '
        """ + label + """
        ' $extra --log-level none)" || exit 3
        printf 'CONSTRUCT_PAIRING_SCOPES=%s\n' "$scopes"
        if [ -r /etc/construct/t3code-ca.crt ]; then
          ca_b64="$(base64 -w 0 /etc/construct/t3code-ca.crt 2>/dev/null || base64 /etc/construct/t3code-ca.crt | tr -d '\r\n')"
          if [ -n "$ca_b64" ]; then printf 'CONSTRUCT_T3_CA_B64=%s\n' "$ca_b64"; fi
        fi
        printf '%s\n' "$out"

        """;

    public async Task<ShareView> ShareAsync(string engine, string vm, CancellationToken ct)
    {
        var mapper = ShareOf(engine, vm);
        var (unc, _, _) = await ReadShareAsync(engine, vm, ct).ConfigureAwait(false);
        return new(unc, await mapper.MappedAsync(unc, ct).ConfigureAwait(false));
    }

    /// <summary>Maps the VM's workspace share with the credential the VM generated (<c>bin/setup-smb-share.sh</c>).</summary>
    public async Task<ShareView> MapShareAsync(string engine, string vm, CancellationToken ct)
    {
        var mapper = ShareOf(engine, vm);
        var (unc, user, password) = await ReadShareAsync(engine, vm, ct).ConfigureAwait(false);
        if (password is null) throw new AgentFailure(409, "share-off", "The VM has no workspace share (SMB_SHARE).");
        return new(unc, await mapper.MapAsync(unc, user, password, ct).ConfigureAwait(false));
    }

    public async Task UnmapShareAsync(string engine, string vm, CancellationToken ct)
    {
        var mapper = ShareOf(engine, vm);
        var (unc, _, _) = await ReadShareAsync(engine, vm, ct).ConfigureAwait(false);
        await mapper.UnmapAsync(unc, ct).ConfigureAwait(false);
    }

    private IShareMapper ShareOf(string engine, string vm)
    {
        var mapper = platform.Shares ?? throw NotAvailable.Feature("The workspace share");
        var target = links.Target(engine, vm);
        // Only a VM on this machine's engine: its share answers on the VM's own name, not through a host.
        if (target.Address is not { Kind: "direct" }) throw new AgentFailure(409, "share-local-only", "The workspace share is for a VM on this PC.");
        return mapper;
    }

    /// <summary>The share's UNC path (its name from SMB_SHARE_NAME) and its credential; the password is null when the share is off.</summary>
    private async Task<(string Unc, string User, string? Password)> ReadShareAsync(string engine, string vm, CancellationToken ct)
    {
        var result = await links.Transport(engine, vm).RunRemoteScriptAsync(
            "grep -E '^(SMB_SHARE|SMB_USER|SMB_PASSWORD|SMB_SHARE_NAME)=' /etc/construct/config.env || true", TimeSpan.FromSeconds(20), ct).ConfigureAwait(false);
        if (result.Code != 0) throw new AgentFailure(502, "vm-unreachable", "The VM did not answer over SSH.");
        var values = ParseConfig(result.Stdout);
        var unc = Unc(links.Target(engine, vm).Address?.Host ?? vm, values.GetValueOrDefault("SMB_SHARE_NAME") is { Length: > 0 } name ? name : "repo");
        var user = values.GetValueOrDefault("SMB_USER") is { Length: > 0 } u ? u : "dev";
        var password = values.GetValueOrDefault("SMB_SHARE") == "false" ? null : values.GetValueOrDefault("SMB_PASSWORD") is { Length: > 0 } p ? p : null;
        return (unc, user, password);
    }

    /// <summary>The share on the VM's direct address, as the engine named it (7.2).</summary>
    private static string Unc(string host, string share) => $@"\\{host}\{share}";

    /// <summary><c>KEY=value</c> lines of config.env, with config-set.sh's single quotes undone.</summary>
    public static Dictionary<string, string> ParseConfig(string text)
    {
        var values = new Dictionary<string, string>(StringComparer.Ordinal);
        foreach (var line in text.Split('\n'))
        {
            var at = line.IndexOf('=');
            if (at <= 0) continue;
            var value = line[(at + 1)..].TrimEnd('\r');
            if (value.Length >= 2 && value[0] == '\'' && value[^1] == '\'') value = value[1..^1].Replace("'\\''", "'", StringComparison.Ordinal);
            values[line[..at]] = value;
        }

        return values;
    }

    // ---- the browser console (the old panel's console.js, engine mode) ----

    public const string ConsoleForwardFailure = "The console forward did not open on this device. Check that the VM is connected (its Guest console forward must show as open) and try again.";

    [System.Text.RegularExpressions.GeneratedRegex("^[a-z0-9][a-z0-9-]{0,62}$")]
    private static partial System.Text.RegularExpressions.Regex VmNamePattern();

    /// <summary>
    /// Opens the browser console of the user's own primary VM <paramref name="vm"/>, or of its child <paramref name="child"/>:
    /// the VM's console gateway is checked and installed on first use (<c>console-ensure</c>), a fresh viewer link is minted
    /// there (<c>console-mint</c>: <c>construct vm console &lt;self|child&gt; --web</c>, which exposes the viewer to this
    /// device), and once the link's forward answers here it opens in the browser. A forward that does not open is closed on
    /// the VM and the link minted once more. Whatever fails after that (a second timeout, a cancel, the browser) closes the
    /// console forwards this call created, never one it reused. The link carries a reusable ticket, so it is not returned.
    /// Raw output of the VM never reaches an error: it can hold a ticket.
    /// </summary>
    public async Task OpenConsoleAsync(string engine, string vm, string? child, CancellationToken ct)
    {
        if (child is not null && !VmNamePattern().IsMatch(child)) throw new AgentFailure(400, "invalid-request", "Not a VM name.");
        links.Target(engine, vm);
        var ssh = links.Transport(engine, vm);
        var ensured = await ssh.RunRemoteScriptAsync(GuestScripts.Render("console-ensure"), TimeSpan.FromMinutes(5), ct).ConfigureAwait(false);
        var gateway = EnsureOutcome(ensured.Stdout);
        if (ensured.Code != 0 || gateway is not ("ready" or "installed")) throw ConsoleFailure("ensure", ensured);

        var mint = GuestScripts.Render("console-mint", new Dictionary<string, string> { ["target"] = child ?? "self" });
        var created = new HashSet<string>(StringComparer.Ordinal);
        try
        {
            for (var attempt = 0; attempt < 2; attempt++)
            {
                var minted = await ssh.RunRemoteScriptAsync(mint, TimeSpan.FromSeconds(90), ct).ConfigureAwait(false);
                var forwards = ConsoleForwards(minted.Stderr);
                created.UnionWith(forwards.Created);
                if (minted.Code != 0) throw ConsoleFailure("mint", minted);
                var link = ParseConsoleLink(minted.Stdout);
                if (await ForwardAnswersAsync(link, ct).ConfigureAwait(false))
                {
                    await platform.OpenAsync(link.AbsoluteUri, ct).ConfigureAwait(false);
                    return;
                }

                if (attempt == 0)
                {
                    // The link's forward does not answer, reused or not: it is closed (with any this call created) and the
                    // link minted once more.
                    var dead = forwards.After.Where(f => f.Port == link.Port).Select(f => f.Id).Concat(created).Distinct(StringComparer.Ordinal).ToArray();
                    if (dead.Length == 0 || !await CloseForwardsAsync(ssh, dead, ct).ConfigureAwait(false)) break;
                    created.ExceptWith(dead);
                }
            }

            throw new AgentFailure(409, "console-forward", ConsoleForwardFailure);
        }
        catch when (created.Count > 0)
        {
            // Best effort and not cancellable: the call itself may have been cancelled.
            try { await CloseForwardsAsync(ssh, created, CancellationToken.None).ConfigureAwait(false); }
            catch (Exception ex) when (ex is not OutOfMemoryException) { /* the original failure is what the user sees */ }
            throw;
        }
    }

    /// <summary>One console forward <c>console-mint</c> listed after minting: its id and the client port of its link (0: none yet).</summary>
    public sealed record ConsoleForward(string Id, int Port);

    /// <summary>The console forwards <c>console-mint</c> named on stderr: those after minting, and those among them it created.</summary>
    public sealed record ConsoleForwardList(IReadOnlyList<ConsoleForward> After, IReadOnlyList<string> Created);

    [System.Text.RegularExpressions.GeneratedRegex("^[A-Za-z0-9_-]{1,64}$")]
    private static partial System.Text.RegularExpressions.Regex ForwardIdPattern();

    /// <summary>Reads the <c>CONSOLE_FORWARD_BEFORE=</c> and <c>CONSOLE_FORWARD=</c> lines; ids unfit for a shell are left out.</summary>
    public static ConsoleForwardList ConsoleForwards(string? stderr)
    {
        var before = new HashSet<string>(StringComparer.Ordinal);
        var after = new List<ConsoleForward>();
        foreach (var raw in (stderr ?? "").Split('\n'))
        {
            var line = raw.TrimEnd('\r');
            if (line.StartsWith("CONSOLE_FORWARD_BEFORE=", StringComparison.Ordinal))
            {
                var id = line["CONSOLE_FORWARD_BEFORE=".Length..].Trim();
                if (ForwardIdPattern().IsMatch(id)) before.Add(id);
            }
            else if (line.StartsWith("CONSOLE_FORWARD=", StringComparison.Ordinal))
            {
                var parts = line["CONSOLE_FORWARD=".Length..].Split(' ', 2, StringSplitOptions.TrimEntries | StringSplitOptions.RemoveEmptyEntries);
                if (parts.Length == 0 || !ForwardIdPattern().IsMatch(parts[0])) continue;
                var port = parts.Length > 1 && Uri.TryCreate(parts[1], UriKind.Absolute, out var url) && url.Scheme is "http" or "https" ? url.Port : 0;
                after.Add(new ConsoleForward(parts[0], port));
            }
        }

        return new ConsoleForwardList(after, after.Select(f => f.Id).Where(id => !before.Contains(id)).Distinct(StringComparer.Ordinal).ToArray());
    }

    /// <summary>Closes console forwards by id on the VM (<c>console-close</c>); false when one could not be closed.</summary>
    private static async Task<bool> CloseForwardsAsync(ISshTransport ssh, IEnumerable<string> ids, CancellationToken ct)
    {
        var safe = ids.Where(id => ForwardIdPattern().IsMatch(id)).ToArray();
        if (safe.Length == 0) return true;
        var closed = await ssh.RunRemoteScriptAsync(GuestScripts.Render("console-close",
            new Dictionary<string, string> { ["forwardIds"] = string.Join(' ', safe) }), TimeSpan.FromSeconds(30), ct).ConfigureAwait(false);
        return closed.Code == 0;
    }

    /// <summary>A link on this device's loopback answers once its forward is open (waited for a moment); one elsewhere is not probed.</summary>
    private async Task<bool> ForwardAnswersAsync(Uri link, CancellationToken ct)
    {
        if (!link.IsLoopback) return true;
        var step = TimeSpan.FromMilliseconds(500);
        for (var waited = TimeSpan.Zero; ; waited += step)
        {
            if (await ProbeLoopback(link.Port, ct).ConfigureAwait(false)) return true;
            if (waited >= ConsoleForwardWait) return false;
            await Delay(step, ct).ConfigureAwait(false);
        }
    }

    private static async Task<bool> ProbeAsync(int port, CancellationToken ct)
    {
        using var socket = new System.Net.Sockets.TcpClient();
        using var timeout = CancellationTokenSource.CreateLinkedTokenSource(ct);
        timeout.CancelAfter(TimeSpan.FromMilliseconds(1500));
        try
        {
            await socket.ConnectAsync(System.Net.IPAddress.Loopback, port, timeout.Token).ConfigureAwait(false);
            return true;
        }
        catch (Exception ex) when (ex is System.Net.Sockets.SocketException or OperationCanceledException && !ct.IsCancellationRequested)
        {
            return false;
        }
    }

    /// <summary>The <c>CONSOLE_GATEWAY=</c> line of <c>console-ensure</c>; <c>install-failed</c> without a known one.</summary>
    public static string EnsureOutcome(string? stdout) =>
        System.Text.RegularExpressions.Regex.Match(stdout ?? "", "(?m)^CONSOLE_GATEWAY=(ready|installed|no-docker|missing-source|install-failed)\\r?$") is { Success: true } m
            ? m.Groups[1].Value : "install-failed";

    /// <summary>
    /// The one line <c>construct vm console --web</c> prints: an http(s) link with a port (explicit or the scheme's), no user
    /// info, and the ticket in its fragment.
    /// </summary>
    public static Uri ParseConsoleLink(string? stdout)
    {
        var lines = (stdout ?? "").Trim().Split('\n', StringSplitOptions.TrimEntries);
        if (lines.Length != 1 || lines[0].Length == 0) throw new AgentFailure(409, "console-link", "The console gateway did not return one browser link.");
        if (!Uri.TryCreate(lines[0], UriKind.Absolute, out var url) || url.Scheme is not ("http" or "https") || url.UserInfo.Length > 0 || url.Fragment.Length <= 1)
            throw new AgentFailure(409, "console-link", "The console gateway returned an invalid browser link.");
        return url;
    }

    /// <summary>What a failed step says, from fixed texts only (the old panel's <c>mapFailure</c>).</summary>
    public static AgentFailure ConsoleFailure(string step, ProcessResult result)
    {
        if (result.Code is -1 or -2 or 255 || System.Text.RegularExpressions.Regex.IsMatch(result.Stderr ?? "", "ssh:", System.Text.RegularExpressions.RegexOptions.IgnoreCase))
            return new AgentFailure(409, "vm-unreachable", "The VM did not answer over SSH. Start or connect the VM, then open the console again.");
        if (step == "ensure")
        {
            return new AgentFailure(409, "console-gateway", EnsureOutcome(result.Stdout) switch
            {
                "no-docker" => "Docker is not installed on the VM, so the console gateway cannot run. Reprovision the VM.",
                "missing-source" => "The Construct checkout is missing on the VM (/opt/construct/repo). Reprovision the VM.",
                _ => "Installing the console gateway failed. Run bash /opt/construct/repo/console-viewer/install.sh on the VM to see the full error.",
            });
        }

        if (result.Code == 6) return new AgentFailure(409, "console-link", "No Construct device is attached to the VM, so the viewer port cannot be forwarded. Check that the VM is connected and try again.");
        if (result.Code == 9) return new AgentFailure(409, "console-link", "This VM's construct CLI is too old for the console. Reprovision the VM.");
        // Only fixed gateway errors are passed on: other output can hold a ticket or a password.
        var known = System.Text.RegularExpressions.Regex.Match(result.Stderr ?? "", @"Host refused console operation \(HTTP \d{3}\)|Browser console is unavailable on this host\.?|Too many viewer links");
        return new AgentFailure(409, "console-link", known.Success ? known.Value : "Could not create a console link. Check that the VM is running and connected.");
    }
}
