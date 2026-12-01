using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using Microsoft.EntityFrameworkCore;

namespace BreezeDocs.Server.Ingestion;

/// <summary>
/// Runs ingestion in the background, one run at a time, and starts the scheduled ones. The locks
/// and the cancellation only work within one process: run one instance of the server.
/// </summary>
public class IngestionService(
    IServiceScopeFactory scopes, TimeProvider time, ILogger<IngestionService> logger) : BackgroundService
{
    private static readonly TimeSpan PollInterval = TimeSpan.FromSeconds(30);

    private readonly SemaphoreSlim _wake = new(0);
    private readonly SemaphoreSlim _startLock = new(1);
    private readonly Lock _currentLock = new();
    private (int RunId, CancellationTokenSource Cancellation)? _current;

    /// <summary>Queues a run, or returns null if one is already queued or running.</summary>
    public async Task<IngestionRun?> StartAsync(
        IngestionKind kind, string startedBy, bool allowLargeRemoval, CancellationToken cancellationToken)
    {
        await _startLock.WaitAsync(cancellationToken);
        try
        {
            await using var scope = scopes.CreateAsyncScope();
            var db = scope.ServiceProvider.GetRequiredService<DocsDbContext>();
            if (await db.IngestionRuns.AnyAsync(
                r => r.Status == IngestionStatus.Queued || r.Status == IngestionStatus.Running, cancellationToken))
                return null;

            var run = new IngestionRun
            {
                Kind = kind,
                Status = IngestionStatus.Queued,
                StartedBy = startedBy,
                AllowLargeRemoval = allowLargeRemoval,
                CreatedAt = time.GetUtcNow(),
            };
            db.IngestionRuns.Add(run);
            await db.SaveChangesAsync(cancellationToken);
            _wake.Release();
            return run;
        }
        finally
        {
            _startLock.Release();
        }
    }

    /// <summary>False if the run isn't the one running now.</summary>
    public bool Cancel(int runId)
    {
        lock (_currentLock)
        {
            if (_current is not { } current || current.RunId != runId)
                return false;
            current.Cancellation.Cancel();
            return true;
        }
    }

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        var cleanedUp = false;
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (!cleanedUp)
                {
                    await FailInterruptedRunsAsync(stoppingToken);
                    cleanedUp = true;
                }
                await StartScheduledRunAsync(stoppingToken);
                while (await RunNextAsync(stoppingToken)) { }
            }
            catch (Exception ex) when (!stoppingToken.IsCancellationRequested)
            {
                // Most likely the database is away. Try again at the next poll.
                logger.LogError(ex, "The ingestion service could not look for work");
            }
            await _wake.WaitAsync(PollInterval, stoppingToken);
        }
    }

    private async Task FailInterruptedRunsAsync(CancellationToken cancellationToken)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DocsDbContext>();
        var now = time.GetUtcNow();
        await db.IngestionRuns
            .Where(r => r.Status == IngestionStatus.Running)
            .ExecuteUpdateAsync(set => set
                .SetProperty(r => r.Status, IngestionStatus.Failed)
                .SetProperty(r => r.Error, "The server stopped during this run.")
                .SetProperty(r => r.Stage, (string?)null)
                .SetProperty(r => r.FinishedAt, now), cancellationToken);
    }

    private async Task StartScheduledRunAsync(CancellationToken cancellationToken)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DocsDbContext>();
        var hours = await db.IngestionSettings.Select(s => s.UpdateEveryHours).SingleAsync(cancellationToken);
        if (hours is null)
            return;

        // Counted from the last attempt, so a failing update isn't retried every 30 seconds.
        var last = await db.IngestionRuns
            .Where(r => r.Kind != IngestionKind.Check)
            .MaxAsync(r => (DateTimeOffset?)r.CreatedAt, cancellationToken);
        if (last is null || time.GetUtcNow() - last >= TimeSpan.FromHours(hours.Value))
            await StartAsync(IngestionKind.Update, "schedule", allowLargeRemoval: false, cancellationToken);
    }

    private async Task<bool> RunNextAsync(CancellationToken stoppingToken)
    {
        await using var scope = scopes.CreateAsyncScope();
        var db = scope.ServiceProvider.GetRequiredService<DocsDbContext>();
        var run = await db.IngestionRuns
            .Where(r => r.Status == IngestionStatus.Queued)
            .OrderBy(r => r.Id)
            .FirstOrDefaultAsync(stoppingToken);
        if (run is null)
            return false;

        using var cancellation = CancellationTokenSource.CreateLinkedTokenSource(stoppingToken);
        lock (_currentLock)
            _current = (run.Id, cancellation);
        try
        {
            run.Status = IngestionStatus.Running;
            run.StartedAt = time.GetUtcNow();
            await db.SaveChangesAsync(cancellation.Token);
            await scope.ServiceProvider.GetRequiredService<IngestionPipeline>().RunAsync(run, cancellation.Token);
            run.Status = IngestionStatus.Succeeded;
        }
        catch (OperationCanceledException) when (cancellation.IsCancellationRequested)
        {
            run.Status = IngestionStatus.Canceled;
            run.Error = "Canceled before anything was stored.";
        }
        catch (Exception ex)
        {
            logger.LogError(ex, "Ingestion run {RunId} failed", run.Id);
            run.Status = IngestionStatus.Failed;
            run.RequiresRemovalApproval = ex is IngestionRefusedException;
            run.Error = ex is CrawlException or EmbeddingException or IngestionRefusedException
                ? ex.Message
                : "Unexpected error. See the server log.";
        }
        finally
        {
            lock (_currentLock)
                _current = null;
        }

        // Pages that failed to save are still tracked, and must not be saved with the result.
        foreach (var entry in db.ChangeTracker.Entries().Where(e => e.Entity is DocPage or DocChunk).ToList())
            entry.State = EntityState.Detached;
        run.Stage = null;
        run.FinishedAt = time.GetUtcNow();
        // Not the run's token: the result of a canceled run has to be saved too.
        await db.SaveChangesAsync(CancellationToken.None);
        return true;
    }
}
