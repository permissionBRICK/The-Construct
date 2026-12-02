using System.Globalization;
using System.Text.RegularExpressions;

namespace Constructd.Core.Logic;

/// <summary>
/// The address the user reaches a VM's T3 Code at through their own reverse proxy (<c>T3CODE_PROXY_URL</c> in the
/// guest's <c>config.env</c>). The rule of <c>construct config set t3-proxy-url</c> and of the agent's
/// <c>T3Code.NormalizeProxyUrl</c>: an http(s) origin (host name, IPv4 or bracketed IPv6, optional port 1-65535),
/// one trailing slash dropped, no path, query, fragment or user name. Empty means "remove it". Pure.
/// </summary>
public static partial class T3ProxyUrl
{
    public const string Error = "Enter an http(s) address without a path, query or fragment, e.g. https://t3.example.test:8443, or leave it empty.";

    /// <summary>
    /// The normalized address ("" to remove it), or null when <paramref name="value"/> is not one. Only an empty (or blank)
    /// value removes it: a lone <c>/</c> is not an address. A bracketed host must be an IPv6 address.
    /// </summary>
    public static string? Normalize(string? value)
    {
        var v = (value ?? "").Trim(' ', '\t', '\n', '\r', '\f', '\v');
        if (v.Length == 0) return "";
        if (v.EndsWith('/')) v = v[..^1];
        var m = Origin().Match(v);
        if (!m.Success) return null;
        if (m.Groups[1].Success && !(System.Net.IPAddress.TryParse(m.Groups[1].Value, out var ip) && ip.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6))
            return null;
        if (m.Groups[2].Success && int.Parse(m.Groups[2].Value, CultureInfo.InvariantCulture) is < 1 or > 65535) return null;
        return v;
    }

    /// <summary>
    /// The guest command that stores (or, for "", removes) the address: <c>construct config</c> checks it again and
    /// writes <c>config.env</c>; a VM whose CLI predates it gets the same write through its checkout's
    /// <c>config-set.sh</c>. The checked alphabet has no quote, so single quotes make it shell-ready.
    /// </summary>
    public static string ApplyScript(string normalized)
    {
        if (Normalize(normalized) != normalized) throw new ArgumentException(Error, nameof(normalized));
        return "set -uo pipefail\n" +
            $"url={ProvisionScript.Quote(normalized)}\n" +
            "CONFIG_FILE=/etc/construct/config.env\n" +
            "if construct config --help >/dev/null 2>&1; then\n" +
            "  if [ -n \"$url\" ]; then construct config set t3-proxy-url \"$url\"; else construct config unset t3-proxy-url; fi\n" +
            "  exit $?\n" +
            "fi\n" +
            "if [ -z \"$url\" ]; then\n" +
            "  [ -f \"$CONFIG_FILE\" ] && sed -i '/^T3CODE_PROXY_URL=/d' \"$CONFIG_FILE\"\n" +
            "  exit 0\n" +
            "fi\n" +
            "renderer=/opt/construct/repo/bin/config-set.sh\n" +
            "[ -f \"$renderer\" ] || { echo \"This VM's Construct copy is too old to store the address; reprovision it first.\" >&2; exit 1; }\n" +
            "bash \"$renderer\" \"$CONFIG_FILE\" T3CODE_PROXY_URL \"$url\"\n";
    }

    [GeneratedRegex(@"^https?://(?:[A-Za-z0-9._-]+|\[([0-9A-Fa-f:.]+)\])(?::([0-9]{1,5}))?\z", RegexOptions.CultureInvariant)]
    private static partial Regex Origin();
}
