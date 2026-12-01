using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Options;
using Pgvector;

namespace BreezeDocs.Server.Ingestion;

/// <summary>An admin has to look at this before the run can go ahead.</summary>
public class IngestionRefusedException(string message) : Exception(message);

/// <summary>
/// One ingestion run: crawl, compare, embed, store. Nothing is written to the store until
/// everything has been read and embedded, and then it is written in one transaction. Searches
/// see the old documentation or the new, and a failed run changes nothing.
/// </summary>
public class IngestionPipeline(
    DocsDbContext db, SiteCrawler crawler, EmbeddingClient embeddings,
    IOptions<SourceOptions> options, TimeProvider time)
{
    // Small enough that each request is quick on a laptop, so progress shows and Cancel works.
    private const int BatchSize = 16;
    private const int EmbeddingAttempts = 5;

    public async Task RunAsync(IngestionRun run, CancellationToken cancellationToken)
    {
        // If Ollama isn't running, fail before the crawl, not after it.
        if (run.Kind != IngestionKind.Check)
            await embeddings.EmbedAsync(["test"], EmbeddingInput.Document, attempts: 1, cancellationToken);

        await ReportAsync("Reading the site");
        var crawled = await crawler.CrawlAsync(
            count =>
            {
                run.PagesCrawled = count;
                return ReportAsync("Reading the site");
            },
            cancellationToken);

        await ReportAsync("Comparing with the store");
        var stored = await db.DocPages.AsNoTracking()
            .Select(p => new
            {
                p.Id,
                p.Path,
                p.Title,
                p.ContentHash,
                IsCurrentModel = p.Chunks.All(c => c.EmbeddingModel == embeddings.ModelId),
            })
            .ToDictionaryAsync(p => p.Path, cancellationToken);

        var crawledPaths = crawled.Select(p => p.Path).ToHashSet();
        var added = crawled.Where(p => !stored.ContainsKey(p.Path)).ToList();
        var changed = crawled.Where(p => stored.TryGetValue(p.Path, out var old)
            && (run.Kind == IngestionKind.Rebuild || old.ContentHash != p.ContentHash || !old.IsCurrentModel)).ToList();
        var removed = stored.Values.Where(p => !crawledPaths.Contains(p.Path)).ToList();

        run.PagesAdded = added.Count;
        run.PagesChanged = changed.Count;
        run.PagesRemoved = removed.Count;
        run.Changes =
        [
            .. added.Select(p => new PageChange { Path = p.Path, Title = p.Title, Change = "added" }),
            .. changed.Select(p => new PageChange { Path = p.Path, Title = p.Title, Change = "changed" }),
            .. removed.Select(p => new PageChange { Path = p.Path, Title = p.Title, Change = "removed" }),
        ];
        if (run.Kind == IngestionKind.Check)
            return;

        if (!run.AllowLargeRemoval && removed.Count > stored.Count * options.Value.MaxRemovedFraction)
            throw new IngestionRefusedException(
                $"This would remove {removed.Count} of {stored.Count} pages, so nothing was changed. The site may "
                + "be incomplete. If the pages really are gone, run the update again and allow the removal.");

        var pages = added.Concat(changed).Select(page => (Page: page, Chunks: Chunker.Split(page))).ToList();
        var vectors = await EmbedAsync(pages.SelectMany(p => p.Chunks));

        await ReportAsync("Saving");
        await using var transaction = await db.Database.BeginTransactionAsync(cancellationToken);
        var replacedIds = changed.Select(p => stored[p.Path].Id).Concat(removed.Select(p => p.Id)).ToList();
        await db.DocPages.Where(p => replacedIds.Contains(p.Id)).ExecuteDeleteAsync(cancellationToken);
        var now = time.GetUtcNow();
        db.DocPages.AddRange(pages.Select(p => new DocPage
        {
            Path = p.Page.Path,
            Url = p.Page.Url,
            Title = p.Page.Title,
            Section = p.Page.Section,
            Markdown = p.Page.Markdown,
            ContentHash = p.Page.ContentHash,
            UpdatedAt = now,
            Chunks = p.Chunks.Select((chunk, ordinal) =>
            {
                var hash = PageExtractor.Hash(chunk.EmbeddingText);
                return new DocChunk
                {
                    Ordinal = ordinal,
                    HeadingPath = chunk.HeadingPath,
                    Anchor = chunk.Anchor,
                    Content = chunk.Content,
                    ContentHash = hash,
                    EmbeddingModel = embeddings.ModelId,
                    Embedding = vectors[hash],
                };
            }).ToList(),
        }));
        await db.SaveChangesAsync(cancellationToken);
        await transaction.CommitAsync(cancellationToken);

        async Task<Dictionary<string, Vector>> EmbedAsync(IEnumerable<Chunk> chunks)
        {
            var texts = new Dictionary<string, string>();
            foreach (var chunk in chunks)
                texts.TryAdd(PageExtractor.Hash(chunk.EmbeddingText), chunk.EmbeddingText);

            var result = new Dictionary<string, Vector>();
            if (run.Kind != IngestionKind.Rebuild)
            {
                var hashes = texts.Keys.ToList();
                var known = await db.DocChunks.AsNoTracking()
                    .Where(c => c.EmbeddingModel == embeddings.ModelId && hashes.Contains(c.ContentHash))
                    .Select(c => new { c.ContentHash, c.Embedding })
                    .ToListAsync(cancellationToken);
                foreach (var chunk in known)
                    result.TryAdd(chunk.ContentHash, chunk.Embedding);
            }
            run.ChunksReused = result.Count;

            var missing = texts.Where(t => !result.ContainsKey(t.Key)).ToList();
            foreach (var batch in missing.Chunk(BatchSize))
            {
                await ReportAsync($"Embedding ({run.ChunksEmbedded} of {missing.Count} chunks)");
                var embedded = await embeddings.EmbedAsync(
                    batch.Select(t => t.Value).ToList(), EmbeddingInput.Document, EmbeddingAttempts, cancellationToken);
                for (var i = 0; i < batch.Length; i++)
                    result[batch[i].Key] = new Vector(embedded.Vectors[i]);
                run.ChunksEmbedded += batch.Length;
                run.TokensUsed += embedded.TokensUsed;
            }
            return result;
        }

        // The run is the only tracked entity until the pages are added, so this saves only it.
        Task ReportAsync(string stage)
        {
            run.Stage = stage;
            return db.SaveChangesAsync(cancellationToken);
        }
    }
}
