namespace Constructd.Core.Logic;

/// <summary>
/// The guest commands behind the live VS Code web switch (<c>code serve-web</c>, port 8000 unless the guest's config names another, set up by
/// <c>bin/install-vscode.sh</c>): fixed scripts that take no input, run as root over the engine's SSH. Each prints one
/// <c>vscode-web installed=&lt;yes|no&gt; active=&lt;yes|no&gt; port=&lt;n&gt;</c> line. Turning it on needs the unit a provision with
/// VS Code web installed; without it the script exits <see cref="NotInstalledExit"/>. Pure.
/// </summary>
public static class VsCodeWebScript
{
    public const string Unit = "code-serve-web";

    /// <summary>The exit of <see cref="Enable"/> on a VM whose provision did not install the unit.</summary>
    public const int NotInstalledExit = 3;

    /// <summary>The port VS Code web listens on when the guest's config names none (<c>bin/install-vscode.sh</c>).</summary>
    public const int DefaultPort = 8000;

    private const string Report =
        "installed=no; [ -f /etc/systemd/system/" + Unit + ".service ] && installed=yes\n" +
        "active=no; systemctl is-active --quiet " + Unit + " && active=yes\n" +
        "port=$(sed -n 's/^VSCODE_SERVE_WEB_PORT=//p' /etc/construct/config.env 2>/dev/null | tail -n 1 | tr -dc '0-9')\n" +
        "echo \"vscode-web installed=$installed active=$active port=${port:-}\"\n";

    private const string Remember =
        "renderer=/opt/construct/repo/bin/config-set.sh\n" +
        "[ -f \"$renderer\" ] && [ -f /etc/construct/config.env ] && bash \"$renderer\" /etc/construct/config.env VSCODE_SERVE_WEB \"$want\" >/dev/null\n";

    public const string Status = "set -u\n" + Report;

    public const string Enable = "set -u\nwant=true\n" +
        "if [ ! -f /etc/systemd/system/" + Unit + ".service ]; then\n" + Report + "exit 3\nfi\n" +
        Remember +
        "rc=0; systemctl enable --now " + Unit + " >/dev/null 2>&1 || rc=1\n" +
        Report +
        "exit $rc\n";

    public const string Disable = "set -u\nwant=false\n" + Remember +
        "if [ -f /etc/systemd/system/" + Unit + ".service ]; then systemctl disable --now " + Unit + " >/dev/null 2>&1 || true; fi\n" +
        Report;

    /// <summary>The port the last status line names (the guest's configured one), or null when it names none.</summary>
    public static int? ParsePort(IEnumerable<string> lines)
    {
        foreach (var raw in lines.Reverse())
        {
            var line = raw.Trim();
            if (!line.StartsWith("vscode-web ", StringComparison.Ordinal)) continue;
            var named = line.Split(' ', StringSplitOptions.RemoveEmptyEntries).FirstOrDefault(p => p.StartsWith("port=", StringComparison.Ordinal));
            return named is not null && int.TryParse(named[5..], System.Globalization.NumberStyles.None, System.Globalization.CultureInfo.InvariantCulture, out var port)
                && port is > 0 and < 65536 ? port : null;
        }

        return null;
    }

    /// <summary>The last status line in the output, or null when there is none.</summary>
    public static (bool Installed, bool Active)? Parse(IEnumerable<string> lines)
    {
        foreach (var raw in lines.Reverse())
        {
            var line = raw.Trim();
            if (!line.StartsWith("vscode-web ", StringComparison.Ordinal)) continue;
            var parts = line.Split(' ', StringSplitOptions.RemoveEmptyEntries);
            bool? installed = null, active = null;
            foreach (var part in parts.Skip(1))
            {
                if (part == "installed=yes") installed = true;
                else if (part == "installed=no") installed = false;
                else if (part == "active=yes") active = true;
                else if (part == "active=no") active = false;
            }

            if (installed is { } i && active is { } a) return (i, a);
        }

        return null;
    }
}
