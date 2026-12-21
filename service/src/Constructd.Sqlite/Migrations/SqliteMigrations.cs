namespace Constructd.Sqlite.Migrations;

public static class SqliteMigrations
{
    // One registration per feature; reserved ranges are documented in the contract.
    public static IReadOnlyList<ISqliteMigration> All { get; } = [new M100_VmKindsAndDelegation(), new M200_MediaRegistry(), new M300_CapacityLedger(), new M400_JobOperationKeys(), new M600_HostUpdates(), new M700_NetworkPolicy(), new M800_SourceCache(), new M810_NestedPolicy(), new M820_MemoryPressure(), new M830_TokenUsage(), new M840_WindowsGuests(), new M850_KeyVault(), new M851_VaultAutoApprove(), new M860_HttpsForwards(), new M870_HttpsForwardNames(), new M880_ConfigBackups(), new M881_BackupSlots(), new M890_ProvisionState(), new M891_ForwardNotes(), new M892_IdlePolicyLimits()];
    public static int SchemaVersion => All.Max(m => m.Id);
    public static int MinReadableBy => All.Where(m => m.Breaking).Select(m => m.Id).DefaultIfEmpty(0).Max();
}
