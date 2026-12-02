namespace Construct.Agent.Device;

/// <summary>What still waits for the user, as the tray's background poll last saw it.</summary>
/// <param name="Approvals">Vault approvals waiting.</param>
/// <param name="EntryRequests">Secrets an agent asked for, waiting.</param>
/// <param name="Files">Files a scrub found still holding a secret, waiting for an answer.</param>
/// <param name="Notices">Lost sign-ins still reported.</param>
/// <param name="Unreachable">Engines the poll could not ask: what waits there is unknown.</param>
public readonly record struct TrayPending(int Approvals, int EntryRequests, int Files, int Notices, int Unreachable = 0)
{
    public int Total => Approvals + EntryRequests + Files + Notices;
}

/// <summary>
/// The tray icon's attention dot: set when a card popped alone, cleared when the user opens a surface and also as soon
/// as a background poll finds nothing waiting any more (answered in another window, on another device, or gone with an
/// update), so a resolved request does not leave the dot behind until the next click.
/// </summary>
public static class TrayAttention
{
    /// <summary>
    /// The dot after a poll: <paramref name="popped"/> sets it; nothing pending on every engine clears it; otherwise
    /// (something waits, or an engine out of reach may still hold it) it stays as it is.
    /// </summary>
    public static bool AfterPoll(bool current, bool popped, TrayPending pending) =>
        popped || (current && (pending.Total > 0 || pending.Unreachable > 0));
}
