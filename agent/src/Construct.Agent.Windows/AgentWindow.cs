using System.Reflection;
using System.Runtime.InteropServices;
using System.Text.Json;
using Microsoft.Web.WebView2.Core;
using Microsoft.Web.WebView2.WinForms;

namespace Construct.Agent.Windows;

/// <summary>
/// One surface of the UI in WebView2 (11.2): the pop-out (<c>pop</c>), the lone vault card (<c>alone</c>)
/// or the main window (<c>win</c>). The page is the agent's own loopback origin, opened with the token
/// in the fragment as <c>construct-agent open</c> does for a browser; the UI picks its surface from
/// <c>?surf=</c>. Nothing else may load in it: any other navigation, frame or new window is cancelled,
/// and an http(s) link goes to the default browser instead.
/// </summary>
/// <summary>
/// The one WebView2 environment every surface of this process shares. A second environment on the same
/// profile fails once Windows has updated the WebView2 runtime while a surface was open: the open one runs
/// the old runtime, the new one would start the new runtime on the same profile. One environment keeps
/// all surfaces on the same runtime; a newer one is taken when no surface shows (<see cref="Stale"/>).
/// </summary>
internal sealed class WebViewRuntime(string profile)
{
    private Task<CoreWebView2Environment>? _environment;

    /// <summary>A newer runtime is installed; the shell starts over with it when no surface shows.</summary>
    public bool Stale { get; private set; }

    public Task<CoreWebView2Environment> EnvironmentAsync() =>
        _environment is { IsFaulted: false, IsCanceled: false } ? _environment : _environment = CreateAsync();

    private async Task<CoreWebView2Environment> CreateAsync()
    {
        var environment = await CoreWebView2Environment.CreateAsync(userDataFolder: profile);
        environment.NewBrowserVersionAvailable += (_, _) => Stale = true;
        return environment;
    }

    /// <summary>Forgets the environment; the next surface creates a new one. Only when no surface uses it.</summary>
    public void Reset()
    {
        _environment = null;
        Stale = false;
    }
}

internal sealed class AgentWindow : Form
{
    /// <summary>The Construct icon (the tray's disc, <c>construct.ico</c>) for the window and its taskbar button, instead of the generic one.</summary>
    private static readonly Lazy<Icon> WindowIcon = new(() =>
    {
        using var stream = typeof(AgentWindow).Assembly.GetManifestResourceStream("construct.ico") ?? throw new InvalidOperationException("The icon resource is missing.");
        return new Icon(stream);
    });

    // TabStop = false keeps WinForms's first Show() from tab-selecting the WebView2 (MoveFocus(Next)),
    // which otherwise focuses the first DOM control with :focus-visible on open. Present() focuses it programmatically.
    private readonly WebView2 _web = new() { Dock = DockStyle.Fill, TabStop = false };
    private readonly string _surface;
    private readonly Uri _origin;
    private readonly string _token;
    private readonly WebViewRuntime _runtime;
    private readonly Action<string, string?> _open;
    private readonly Action<Exception> _log;
    private bool _initialized;
    private bool _exiting;
    private string? _pendingRoute;

    [DllImport("user32.dll")]
    private static extern bool SetForegroundWindow(IntPtr hWnd);

    private static Color InitialBackColor()
    {
        try
        {
            using var key = Microsoft.Win32.Registry.CurrentUser.OpenSubKey(@"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize");
            if (key?.GetValue("AppsUseLightTheme") is int light && light != 0) return Color.FromArgb(0xF3, 0xF6, 0xF2);
        }
        catch
        {
        }

        return Color.FromArgb(0x0B, 0x16, 0x10);
    }

    /// <param name="open">Opens another surface (<c>win</c> with a route) at the shell's request.</param>
    public AgentWindow(string surface, Uri origin, string token, WebViewRuntime runtime, Action<string, string?> open, Action<Exception> log)
    {
        _surface = surface;
        _origin = origin;
        _token = token;
        _runtime = runtime;
        _open = open;
        _log = log;
        Text = "Construct";
        Icon = WindowIcon.Value;
        AutoScaleMode = AutoScaleMode.Dpi;
        var bg = _surface == "alone" ? Color.Transparent : InitialBackColor();
        if (_surface != "alone") BackColor = bg;
        _web.DefaultBackgroundColor = bg;
        if (Floating)
        {
            FormBorderStyle = FormBorderStyle.None;
            TopMost = true;
            ShowInTaskbar = false;
            StartPosition = FormStartPosition.Manual;
        }
        else
        {
            // In the screen's DPI: a fixed size in device pixels was too small at 125 % for the upgrade's list (R6).
            var work = Screen.FromPoint(Cursor.Position).WorkingArea;
            var bounds = Construct.Companion.Core.Desktop.WindowPlacement.Main(new(work.X, work.Y, work.Width, work.Height), DeviceDpi);
            StartPosition = FormStartPosition.Manual;
            Bounds = new Rectangle(bounds.X, bounds.Y, bounds.Width, bounds.Height);
            MinimumSize = new(480, 360);
        }

        Controls.Add(_web);
        Shown += async (_, _) =>
        {
            if (_initialized) return;
            _initialized = true;
            await InitializeAsync();
        };
        // The pop-out and the lone card close when they lose focus (11.2); the window only hides.
        Deactivate += (_, _) => { if (Floating) Hide(); };
        FormClosing += (_, e) =>
        {
            if (_exiting || e.CloseReason != CloseReason.UserClosing) return;
            e.Cancel = true;
            Hide();
        };
    }

    public event Action? FocusLost;

    /// <summary>The pop-out's or the lone card's page measured its content, in CSS pixels: the shell sizes the window to it.</summary>
    public event Action<double>? ContentHeight;

    /// <summary>The page's zoom, for turning CSS pixels into the window's.</summary>
    public double Zoom => _web.ZoomFactor;

    /// <summary>WebView2 did not start in this surface; the shell replaces it at the next open.</summary>
    public bool Broken { get; private set; }

    private bool Floating => _surface is "pop" or "alone";

    /// <summary>
    /// Starts WebView2 and loads the page in the background before the surface is shown, so the first tray click
    /// opens with the page already rendered and its data loaded instead of a cold-starting blank frame.
    /// </summary>
    public void WarmUp()
    {
        if (_initialized || _exiting || IsDisposed) return;
        _initialized = true;
        PerformLayout();
        // Force handle creation without showing the Form (CreateControl is a no-op while Visible is false).
        _ = Handle;
        _ = _web.Handle;
        _ = InitializeAsync();
    }

    /// <summary>Shows the surface; a route (<c>#/vault</c>) moves the window's page there.</summary>
    public void Present(string? route = null)
    {
        if (route is not null)
        {
            if (_web.CoreWebView2 is { } core) _ = core.ExecuteScriptAsync("location.hash = " + JsonSerializer.Serialize(route));
            else _pendingRoute = route;
        }

        if (WindowState == FormWindowState.Minimized) WindowState = FormWindowState.Normal;
        Show();
        Activate();
        SetForegroundWindow(Handle);
        _web.Focus();
        NotifyShell("show");
    }

    public new void Hide()
    {
        if (Floating && Visible)
        {
            FocusLost?.Invoke();
            NotifyShell("hide");
        }

        base.Hide();
    }

    private void NotifyShell(string type)
    {
        if (!Floating || Broken || _web.IsDisposed) return;
        try { _web.CoreWebView2?.PostWebMessageAsJson($"{{\"type\":\"{type}\"}}"); }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException) { _log(ex); }
    }

    private bool Own(string? uri) =>
        Uri.TryCreate(uri, UriKind.Absolute, out var parsed) && parsed.Scheme == _origin.Scheme && parsed.Host == _origin.Host && parsed.Port == _origin.Port;

    private async Task InitializeAsync()
    {
        try
        {
            await _web.EnsureCoreWebView2Async(await _runtime.EnvironmentAsync());
            // Before the page loads: a pre-warmed surface starts hidden.
            SyncVisibility();
            var core = _web.CoreWebView2;
            core.Settings.AreDevToolsEnabled = false;
            core.Settings.AreDefaultContextMenusEnabled = false;
            core.Settings.IsStatusBarEnabled = false;
            core.Settings.AreHostObjectsAllowed = false;
            core.Settings.IsGeneralAutofillEnabled = false;
            core.Settings.IsPasswordAutosaveEnabled = false;

            core.NavigationStarting += (_, e) =>
            {
                if (Own(e.Uri))
                {
                    // The pop-out's "open the window" navigates to ?surf=win: the window opens instead.
                    if (Floating && new Uri(e.Uri).Query.Contains("surf=win", StringComparison.Ordinal))
                    {
                        e.Cancel = true;
                        var fragment = new Uri(e.Uri).Fragment;
                        Hide();
                        _open("win", fragment.Length > 1 ? fragment : null);
                    }

                    return;
                }

                e.Cancel = true;
                OpenExternal(e.Uri);
            };
            core.FrameNavigationStarting += (_, e) => { if (!Own(e.Uri)) e.Cancel = true; };
            core.NewWindowRequested += (_, e) =>
            {
                e.Handled = true;
                OpenExternal(e.Uri);
            };
            core.PermissionRequested += (_, e) => e.State = CoreWebView2PermissionState.Deny;
            core.DownloadStarting += (_, e) => e.Cancel = true;
            core.WebMessageReceived += (_, e) =>
            {
                if (!Own(e.Source)) return;
                try
                {
                    using var message = JsonDocument.Parse(e.WebMessageAsJson);
                    var type = message.RootElement.TryGetProperty("type", out var t) ? t.GetString() : null;
                    if (type == "close") Hide();
                    else if (type == "size")
                    {
                        if (Floating && message.RootElement.TryGetProperty("height", out var h) && h.ValueKind == JsonValueKind.Number && h.TryGetDouble(out var css) && css > 0)
                            ContentHeight?.Invoke(css);
                    }
                    else if (type == "openWindow")
                    {
                        if (Floating) Hide();
                        _open("win", message.RootElement.TryGetProperty("route", out var r) ? r.GetString() : null);
                    }
                }
                catch (JsonException)
                {
                }
            };
            core.ProcessFailed += (_, e) =>
            {
                if (e.ProcessFailedKind is CoreWebView2ProcessFailedKind.BrowserProcessExited
                    or CoreWebView2ProcessFailedKind.RenderProcessExited
                    or CoreWebView2ProcessFailedKind.RenderProcessUnresponsive)
                {
                    Broken = true;
                }
            };
            core.NavigationCompleted += (_, e) =>
            {
                if (!e.IsSuccess) return;
                if (_pendingRoute is { } route)
                {
                    _pendingRoute = null;
                    _ = core.ExecuteScriptAsync("location.hash = " + JsonSerializer.Serialize(route));
                }

                if (Visible)
                {
                    _web.Focus();
                    NotifyShell("show");
                }
            };

            // The token travels in the fragment, which never reaches a server; the UI takes it out at once.
            core.Navigate($"{_origin.GetLeftPart(UriPartial.Authority)}/?surf={_surface}#agent-token={_token}");
        }
        catch (Exception ex)
        {
            _log(ex);
            Broken = true;
            Controls.Clear();
            Controls.Add(new Label { Dock = DockStyle.Fill, Padding = new Padding(20), Text = "The Construct window could not start. Check that Microsoft Edge WebView2 Runtime is installed." });
            _web.Dispose();
        }
    }

    private void OpenExternal(string? link)
    {
        if (!Uri.TryCreate(link, UriKind.Absolute, out var uri) || uri.Scheme is not ("http" or "https") || Own(link)) return;
        try { using var _ = System.Diagnostics.Process.Start(new System.Diagnostics.ProcessStartInfo(uri.AbsoluteUri) { UseShellExecute = true }); }
        catch (Exception ex) { _log(ex); }
    }

    /// <summary>
    /// The WinForms control keeps its controller to itself; it is the one field of that type. Null if a later WebView2
    /// package changes that (the visibility then follows the control's own handling only).
    /// </summary>
    private static readonly FieldInfo? ControllerField = typeof(WebView2)
        .GetFields(BindingFlags.Instance | BindingFlags.NonPublic)
        .FirstOrDefault(f => f.FieldType == typeof(CoreWebView2Controller));

    /// <summary>
    /// Tells WebView2 whether this surface shows, so the page's <c>document.hidden</c> is true while the form is hidden.
    /// A pre-warmed pop-out (never shown yet) otherwise counts as visible: its page took a new recovery code while the
    /// window showed the one it just issued.
    /// </summary>
    private void SyncVisibility()
    {
        if (_web.IsDisposed || Broken) return;
        try
        {
            if (ControllerField?.GetValue(_web) is CoreWebView2Controller controller && controller.IsVisible != Visible) controller.IsVisible = Visible;
        }
        catch (Exception ex) when (ex is ObjectDisposedException or InvalidOperationException or COMException)
        {
            _log(ex);
        }
    }

    protected override void OnVisibleChanged(EventArgs e)
    {
        base.OnVisibleChanged(e);
        SyncVisibility();
    }

    public void Shutdown()
    {
        _exiting = true;
        Close();
    }

    protected override void Dispose(bool disposing)
    {
        if (disposing) _web.Dispose();
        base.Dispose(disposing);
    }
}
