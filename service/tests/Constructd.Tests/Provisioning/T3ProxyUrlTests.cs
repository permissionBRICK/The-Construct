using System.Text.Json.Nodes;
using Constructd.Core.Domain;
using Constructd.Core.Logic;

namespace Constructd.Tests.Provisioning;

/// <summary>The T3 Code proxy address: the rule of <c>construct config set t3-proxy-url</c>, the guest variable and the old client's settings.</summary>
public sealed class T3ProxyUrlTests
{
    [Theory]
    [InlineData("https://t3.example.test:8443", "https://t3.example.test:8443")]
    [InlineData("  http://t3.example.test/ ", "http://t3.example.test")]
    [InlineData("https://192.0.2.10", "https://192.0.2.10")]
    [InlineData("https://[2001:db8::1]:9443", "https://[2001:db8::1]:9443")]
    [InlineData("", "")]
    [InlineData("  ", "")]
    [InlineData("/", null)]
    [InlineData(" / ", null)]
    [InlineData("https://[::1]", "https://[::1]")]
    [InlineData("https://[::ffff:192.0.2.1]:8443/", "https://[::ffff:192.0.2.1]:8443")]
    [InlineData("https://[:::]", null)]
    [InlineData("https://[1::2::3]", null)]
    [InlineData("https://[12345::1]", null)]
    [InlineData("https://[192.0.2.1]", null)]
    [InlineData("https://[]", null)]
    [InlineData("https://[1:2:3:4:5:6:7:8:9]", null)]
    [InlineData("ftp://t3.example.test", null)]
    [InlineData("https://t3.example.test/x", null)]
    [InlineData("https://t3.example.test?q=1", null)]
    [InlineData("https://u@t3.example.test", null)]
    [InlineData("https://t3.example.test:0", null)]
    [InlineData("https://t3.example.test:65536", null)]
    [InlineData("https://t3.example.test'", null)]
    [InlineData("https://t3.exa\nmple.test", null)]
    [InlineData("https://t3.example.test\n", "https://t3.example.test")]
    public void Normalize_follows_the_guest_rule(string value, string? expected) => Assert.Equal(expected, T3ProxyUrl.Normalize(value));

    [Fact]
    public void The_apply_script_quotes_the_checked_address_and_refuses_anything_else()
    {
        Assert.Contains("url='https://t3.example.test'", T3ProxyUrl.ApplyScript("https://t3.example.test"), StringComparison.Ordinal);
        Assert.Contains("construct config unset t3-proxy-url", T3ProxyUrl.ApplyScript(""), StringComparison.Ordinal);
        Assert.Throws<ArgumentException>(() => T3ProxyUrl.ApplyScript("https://t3.example.test/'; rm -rf /"));
        Assert.Throws<ArgumentException>(() => T3ProxyUrl.ApplyScript(" https://t3.example.test/"));
    }

    [Fact]
    public void The_guest_gets_the_address_only_when_it_is_stated()
    {
        static IReadOnlyList<KeyValuePair<string, string>> Env(string? proxy) => ProvisionScript.MainEnvironment(new ProvisionEnvInput("dev",
            new VmDesiredState([], new ProvisionSettings { T3CodeProxyUrl = proxy }), "ubuntu", "1.0", true, false, new HashSet<string>(), null, null, null));
        Assert.DoesNotContain(Env(null), v => v.Key == "T3CODE_PROXY_URL");
        Assert.Equal("", Env("").Single(v => v.Key == "T3CODE_PROXY_URL").Value);
        Assert.Equal("https://t3.example.test", Env("https://t3.example.test").Single(v => v.Key == "T3CODE_PROXY_URL").Value);
    }

    [Fact]
    public void The_address_is_not_part_of_the_desired_hash()
    {
        var plain = new VmDesiredState(["web"], new ProvisionSettings { T3Code = "true" });
        Assert.Equal(ProvisionScript.DesiredHash(plain), ProvisionScript.DesiredHash(plain with { Settings = plain.Settings with { T3CodeProxyUrl = "https://t3.example.test" } }));
    }

    [Fact]
    public void The_old_client_settings_carry_a_valid_address_only()
    {
        Assert.Equal("https://t3.example.test", LegacyClientSettings.ToDesired(new JsonObject { ["t3codeProxyUrl"] = "https://t3.example.test/" }, null).Settings.T3CodeProxyUrl);
        Assert.Null(LegacyClientSettings.ToDesired(new JsonObject { ["t3codeProxyUrl"] = "https://t3.example.test/path" }, null).Settings.T3CodeProxyUrl);
        Assert.Null(LegacyClientSettings.ToDesired(new JsonObject(), null).Settings.T3CodeProxyUrl);
    }
}
