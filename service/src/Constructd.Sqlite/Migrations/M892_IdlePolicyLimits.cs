using Microsoft.Data.Sqlite;
namespace Constructd.Sqlite.Migrations;

public sealed class M892_IdlePolicyLimits : ISqliteMigration
{
    public int Id => 892;
    public string Name => "idle-policy-limits";
    public bool Breaking => false;
    public void Apply(SqliteConnection connection, SqliteTransaction transaction)
    {
        using var command = connection.CreateCommand();
        command.Transaction = transaction;
        command.CommandText = "ALTER TABLE users ADD COLUMN max_idle_timeout_minutes INTEGER NULL;";
        command.ExecuteNonQuery();
    }
}
