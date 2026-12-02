using System.Diagnostics;
using System.Runtime.InteropServices;
using System.Security.AccessControl;
using System.Security.Principal;
using Construct.Agent.Engines;
using Microsoft.Win32.SafeHandles;

namespace Construct.Agent.Windows;

/// <summary>
/// The Windows parts of <c>construct-agent.exe install-engine</c> (<see cref="EngineInstallCommand"/>), which runs
/// elevated: ACLs, the engine service, and Windows PowerShell for the installer itself.
/// </summary>
internal sealed class WindowsEngineInstall : IEngineInstallSystem
{
    public string ProgramData => Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData);

    /// <summary>
    /// Walks <paramref name="directory"/> from the first folder under <paramref name="parentRoot"/>: creates a missing
    /// folder, opens it without following a link (<c>FILE_FLAG_OPEN_REPARSE_POINT</c>), checks on that handle that it
    /// is a folder and no reparse point, and sets owner and DACL on the same handle, so the folder checked is the folder
    /// changed. Each folder is protected before the next one is created inside it.
    /// </summary>
    public void EnsureProtectedDirectory(string parentRoot, string directory)
    {
        var (owner, dacl) = Descriptor();
        foreach (var at in EngineInstallCommand.Components(parentRoot, directory))
        {
            if (!CreateDirectoryW(at, IntPtr.Zero))
            {
                var error = Marshal.GetLastPInvokeError();
                if (error != ErrorAlreadyExists) throw new IOException($"{at} could not be created (Windows error {error}).");
            }

            using var handle = CreateFileW(at, ReadControl | WriteDac | WriteOwner, FileShareRead | FileShareWrite | FileShareDelete,
                IntPtr.Zero, OpenExisting, FileFlagBackupSemantics | FileFlagOpenReparsePoint, IntPtr.Zero);
            if (handle.IsInvalid) throw new IOException($"{at} could not be opened (Windows error {Marshal.GetLastPInvokeError()}).");
            if (!GetFileInformationByHandle(handle, out var info))
                throw new IOException($"{at} could not be inspected (Windows error {Marshal.GetLastPInvokeError()}).");
            if ((info.FileAttributes & FileAttributeReparsePoint) != 0) throw new IOException($"{at} is a link; remove it, then retry.");
            if ((info.FileAttributes & FileAttributeDirectory) == 0) throw new IOException($"{at} is a file; remove it, then retry.");
            var result = SetSecurityInfo(handle, SeFileObject, OwnerSecurityInformation | DaclSecurityInformation | ProtectedDaclSecurityInformation,
                owner, IntPtr.Zero, dacl, IntPtr.Zero);
            if (result != 0) throw new IOException($"{at} could not be protected (Windows error {result}).");
        }
    }

    /// <summary>Owner Administrators; SYSTEM and Administrators full control, Users read and execute, inherited by everything below.</summary>
    private static (byte[] Owner, byte[] Dacl) Descriptor()
    {
        var administrators = new SecurityIdentifier(WellKnownSidType.BuiltinAdministratorsSid, null);
        var acl = new DiscretionaryAcl(isContainer: true, isDS: false, capacity: 3);
        var inherit = InheritanceFlags.ContainerInherit | InheritanceFlags.ObjectInherit;
        foreach (var (sid, rights) in new[]
                 {
                     (WellKnownSidType.LocalSystemSid, FileSystemRights.FullControl),
                     (WellKnownSidType.BuiltinAdministratorsSid, FileSystemRights.FullControl),
                     (WellKnownSidType.BuiltinUsersSid, FileSystemRights.ReadAndExecute),
                 })
            acl.AddAccess(AccessControlType.Allow, new SecurityIdentifier(sid, null), (int)rights, inherit, PropagationFlags.None);
        var owner = new byte[administrators.BinaryLength];
        administrators.GetBinaryForm(owner, 0);
        var dacl = new byte[acl.BinaryLength];
        acl.GetBinaryForm(dacl, 0);
        return (owner, dacl);
    }

    public void StopService(string name)
    {
        if (Sc("query", name) is not { } state || state.Contains("STOPPED", StringComparison.Ordinal)) return;
        Sc("stop", name);
        var until = DateTime.UtcNow.AddSeconds(60);
        while (DateTime.UtcNow < until)
        {
            if (Sc("query", name) is not { } now || now.Contains("STOPPED", StringComparison.Ordinal)) return;
            Thread.Sleep(500);
        }
    }

    public Task<int> RunInstallerAsync(string installer, IReadOnlyList<string> arguments, TextWriter log, CancellationToken ct) =>
        PowerShellInstaller.RunAsync(installer, arguments, log, ct);

    /// <summary><c>sc.exe</c>'s output, or null when the service does not exist (or sc fails).</summary>
    private static string? Sc(string verb, string name)
    {
        var info = new ProcessStartInfo(Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.System), "sc.exe"))
        {
            UseShellExecute = false, CreateNoWindow = true, RedirectStandardOutput = true, RedirectStandardError = true,
        };
        info.ArgumentList.Add(verb);
        info.ArgumentList.Add(name);
        using var process = Process.Start(info);
        if (process is null) return null;
        var output = process.StandardOutput.ReadToEnd();
        process.StandardError.ReadToEnd();
        process.WaitForExit();
        // 1060: the service does not exist; 1062: it is not running (stop).
        return process.ExitCode is 0 or 1062 ? output : null;
    }

    private const int ErrorAlreadyExists = 183;
    private const uint ReadControl = 0x00020000, WriteDac = 0x00040000, WriteOwner = 0x00080000;
    private const uint FileShareRead = 1, FileShareWrite = 2, FileShareDelete = 4;
    private const uint OpenExisting = 3;
    private const uint FileFlagBackupSemantics = 0x02000000, FileFlagOpenReparsePoint = 0x00200000;
    private const uint FileAttributeDirectory = 0x10, FileAttributeReparsePoint = 0x400;
    private const int SeFileObject = 1;
    private const uint OwnerSecurityInformation = 0x1, DaclSecurityInformation = 0x4, ProtectedDaclSecurityInformation = 0x80000000;

    [StructLayout(LayoutKind.Sequential)]
    private struct ByHandleFileInformation
    {
        public uint FileAttributes;
        public System.Runtime.InteropServices.ComTypes.FILETIME CreationTime, LastAccessTime, LastWriteTime;
        public uint VolumeSerialNumber, FileSizeHigh, FileSizeLow, NumberOfLinks, FileIndexHigh, FileIndexLow;
    }

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool CreateDirectoryW(string path, IntPtr securityAttributes);

    [DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
    private static extern SafeFileHandle CreateFileW(string path, uint access, uint share, IntPtr securityAttributes, uint disposition, uint flags, IntPtr template);

    [DllImport("kernel32.dll", SetLastError = true)]
    [return: MarshalAs(UnmanagedType.Bool)]
    private static extern bool GetFileInformationByHandle(SafeFileHandle handle, out ByHandleFileInformation information);

    [DllImport("advapi32.dll")]
    private static extern uint SetSecurityInfo(SafeFileHandle handle, int objectType, uint securityInformation, byte[] owner, IntPtr group, byte[] dacl, IntPtr sacl);
}
