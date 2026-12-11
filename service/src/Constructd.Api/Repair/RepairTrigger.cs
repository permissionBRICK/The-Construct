using Constructd.Core.Services;

namespace Constructd.Api.Repair;

/// <summary>
/// Follows the engine's change stream and hands every ended job to <see cref="RepairSessions"/>, which starts
/// the repair of a failed provision, reinstall or restore, or one that succeeded with warnings, when the host allows it.
/// </summary>
public sealed class RepairTrigger(ChangeFeed changes, RepairSessions repairs, ILogger<RepairTrigger> logger) : BackgroundService
{
    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        using var subscription = changes.Subscribe(null);
        try
        {
            try { await repairs.ResumeAsync(stoppingToken); }
            catch (Exception ex) when (ex is not OperationCanceledException)
            {
                logger.LogWarning("Loading repair followers failed: {Error}", Constructd.Core.Logic.SafeError.Describe(ex));
            }
            await foreach (var change in subscription.Live.ReadAllAsync(stoppingToken))
            {
                if (change.Type != "job.ended" || change.Vm is null) continue;
                var id = change.Id;
                _ = Task.Run(async () =>
                {
                    try { await repairs.OnJobEndedAsync(id, stoppingToken); }
                    catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
                    catch (Exception ex)
                    {
                        logger.LogWarning("Starting the repair after job {Job} failed: {Error}", id, Constructd.Core.Logic.SafeError.Describe(ex));
                    }
                }, CancellationToken.None);
            }
        }
        catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested) { }
    }

    /// <summary>The engine stops: save active T3 followers and stop the guest processes.</summary>
    public override async Task StopAsync(CancellationToken cancellationToken)
    {
        await base.StopAsync(cancellationToken);
        try { await repairs.EndAllAsync().WaitAsync(cancellationToken); }
        catch (OperationCanceledException) when (cancellationToken.IsCancellationRequested) { }
        catch (Exception ex)
        {
            logger.LogWarning("Saving repair followers failed: {Error}", Constructd.Core.Logic.SafeError.Describe(ex));
        }
    }
}
