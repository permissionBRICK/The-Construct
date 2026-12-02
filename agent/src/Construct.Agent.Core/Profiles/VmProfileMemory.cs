using System.Text.Json;

namespace Construct.Agent.Profiles;

/// <summary>What this device last saw (or wrote) for one profile in one VM's projects folder.</summary>
/// <param name="Fingerprint">The folder's fingerprint of the name (<see cref="Constructd.Sync.Profiles.VmProfileFolder.Fingerprint"/>).</param>
public sealed record SeenProfile(long? Revision, string Fingerprint);

/// <summary>
/// <c>vm-profiles.json</c> in the agent's data directory: per VM (<c>engineId/vmName</c>) the fingerprint of each profile
/// name this device last saw or wrote in its projects folder, and the conflicts already dispatched automatically (each at
/// most once). Written atomically after every change; a file that cannot be read counts as empty, which only makes the next
/// pass compare every file with the store again.
/// </summary>
public sealed class VmProfileMemory
{
    /// <summary>How many dispatched conflict ids are kept.</summary>
    public const int DispatchedLimit = 500;

    private static readonly JsonSerializerOptions Json = new(JsonSerializerDefaults.Web);

    private readonly object _lock = new();
    private readonly string _path;
    private Content? _content;

    public VmProfileMemory(string dataDirectory) => _path = Path.Combine(dataDirectory, "vm-profiles.json");

    private sealed record Content(Dictionary<string, Dictionary<string, SeenProfile>> Vms, List<string> Dispatched);

    /// <summary>A copy of what was last seen in the VM.</summary>
    public Dictionary<string, SeenProfile> Seen(string vmKey)
    {
        lock (_lock)
        {
            return Load().Vms.TryGetValue(vmKey, out var seen) ? new Dictionary<string, SeenProfile>(seen, StringComparer.Ordinal) : new(StringComparer.Ordinal);
        }
    }

    public void SetSeen(string vmKey, IReadOnlyDictionary<string, SeenProfile> seen)
    {
        lock (_lock)
        {
            Load().Vms[vmKey] = new Dictionary<string, SeenProfile>(seen, StringComparer.Ordinal);
            Save();
        }
    }

    /// <summary>The VMs whose folder held <paramref name="profile"/> at their last read.</summary>
    public IReadOnlyList<string> Holding(string profile)
    {
        lock (_lock)
        {
            return Load().Vms.Where(v => v.Value.TryGetValue(profile, out var p) && !p.Fingerprint.Contains(":absent:", StringComparison.Ordinal))
                .Select(v => v.Key).ToArray();
        }
    }

    public bool Dispatched(string conflictId)
    {
        lock (_lock) return Load().Dispatched.Contains(conflictId, StringComparer.Ordinal);
    }

    /// <summary>Notes an automatic dispatch; false when the conflict was dispatched before.</summary>
    public bool MarkDispatched(string conflictId)
    {
        lock (_lock)
        {
            var content = Load();
            if (content.Dispatched.Contains(conflictId, StringComparer.Ordinal)) return false;
            content.Dispatched.Add(conflictId);
            if (content.Dispatched.Count > DispatchedLimit) content.Dispatched.RemoveRange(0, content.Dispatched.Count - DispatchedLimit);
            Save();
            return true;
        }
    }

    /// <summary>Forgets an automatic dispatch that never reached a VM, so the next pass tries again.</summary>
    public void UnmarkDispatched(string conflictId)
    {
        lock (_lock)
        {
            if (Load().Dispatched.Remove(conflictId)) Save();
        }
    }

    private Content Load()
    {
        if (_content is not null) return _content;
        try
        {
            if (File.Exists(_path) && JsonSerializer.Deserialize<Content>(File.ReadAllBytes(_path), Json) is { } read)
            {
                var vms = new Dictionary<string, Dictionary<string, SeenProfile>>(StringComparer.Ordinal);
                foreach (var (key, profiles) in read.Vms ?? [])
                    vms[key] = new Dictionary<string, SeenProfile>((profiles ?? []).Where(p => p.Value?.Fingerprint is not null), StringComparer.Ordinal);
                return _content = new Content(vms, (read.Dispatched ?? []).Where(d => d is not null).ToList());
            }
        }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or JsonException) { }

        return _content = new Content(new(StringComparer.Ordinal), []);
    }

    private void Save()
    {
        try { PrivateFiles.Write(_path, JsonSerializer.SerializeToUtf8Bytes(_content, Json)); }
        catch (Exception ex) when (ex is IOException or UnauthorizedAccessException) { }
    }
}
