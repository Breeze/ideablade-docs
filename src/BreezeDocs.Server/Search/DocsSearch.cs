using System.Text.RegularExpressions;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using Microsoft.EntityFrameworkCore;
using Pgvector;
using Pgvector.EntityFrameworkCore;

namespace BreezeDocs.Server.Search;

/// <param name="VectorRank">Place in the vector results, from 1; null if it wasn't among them.</param>
/// <param name="KeywordRank">Place in the keyword results, likewise.</param>
public record SearchHit(
    string Title, string HeadingPath, string Path, string Url, string Content,
    int? VectorRank, int? KeywordRank);

/// <param name="Warning">Set when only the keyword search could run.</param>
public record SearchResult(IReadOnlyList<SearchHit> Hits, string? Warning);

/// <summary>
/// Hybrid search. Vectors find passages that mean the same as the question; keywords find exact
/// API names, which vectors often miss. Reciprocal rank fusion merges the two by rank, since
/// their scores can't be compared.
/// </summary>
public partial class DocsSearch(DocsDbContext db, EmbeddingClient embeddings, ILogger<DocsSearch> logger)
{
    public const int MaxLimit = 20;
    public const int MaxQueryLength = 1000;

    private const int Candidates = 40;
    private const double RankConstant = 60;

    public async Task<SearchResult> SearchAsync(
        string query, string? section, int limit, CancellationToken cancellationToken)
    {
        query = query.Length > MaxQueryLength ? query[..MaxQueryLength] : query;
        limit = Math.Clamp(limit, 1, MaxLimit);
        var chunks = db.DocChunks.AsNoTracking();
        if (!string.IsNullOrWhiteSpace(section))
            chunks = chunks.Where(c => c.Page.Section == section);

        var (byVector, warning) = await ByVectorAsync(chunks, query, cancellationToken);
        var byKeyword = await ByKeywordAsync(chunks, query, cancellationToken);

        var ranked = byVector.Union(byKeyword)
            .Select(id => (Id: id, Vector: Rank(byVector, id), Keyword: Rank(byKeyword, id)))
            .OrderByDescending(r => Score(r.Vector) + Score(r.Keyword))
            .Take(limit)
            .ToList();

        var ids = ranked.Select(r => r.Id).ToList();
        var found = await chunks.Where(c => ids.Contains(c.Id))
            .Select(c => new { c.Id, c.Page.Title, c.HeadingPath, c.Page.Path, c.Page.Url, c.Anchor, c.Content })
            .ToDictionaryAsync(c => c.Id, cancellationToken);

        // An update can replace a chunk between the queries; leave out one that is gone.
        var hits = ranked.Where(r => found.ContainsKey(r.Id)).Select(r =>
        {
            var chunk = found[r.Id];
            var url = string.IsNullOrEmpty(chunk.Anchor) ? chunk.Url : $"{chunk.Url}#{chunk.Anchor}";
            return new SearchHit(chunk.Title, chunk.HeadingPath, chunk.Path, url, chunk.Content, r.Vector, r.Keyword);
        }).ToList();
        return new SearchResult(hits, warning);
    }

    private async Task<(List<int> Ids, string? Warning)> ByVectorAsync(
        IQueryable<DocChunk> chunks, string query, CancellationToken cancellationToken)
    {
        try
        {
            var embedded = await embeddings.EmbedAsync([query], EmbeddingInput.Query, attempts: 1, cancellationToken);
            var vector = new Vector(embedded.Vectors[0]);
            var ids = await chunks
                .Where(c => c.EmbeddingModel == embeddings.ModelId)
                .OrderBy(c => c.Embedding.CosineDistance(vector))
                .Select(c => c.Id)
                .Take(Candidates)
                .ToListAsync(cancellationToken);
            return (ids, null);
        }
        catch (EmbeddingException ex)
        {
            logger.LogWarning("Searching by keyword only: {Reason}", ex.Message);
            return ([], "Semantic search is unavailable, so these results match keywords only.");
        }
    }

    private static async Task<List<int>> ByKeywordAsync(
        IQueryable<DocChunk> chunks, string query, CancellationToken cancellationToken)
    {
        // Any word may match, and ranking sorts out the rest: requiring every word of a question
        // finds nothing. The words are only letters and digits, so they are safe in a tsquery.
        var words = Word().Matches(query).Select(m => m.Value).Distinct().ToList();
        if (words.Count == 0)
            return [];

        var tsQuery = string.Join(" | ", words);
        return await chunks
            .Where(c => c.SearchVector.Matches(EF.Functions.ToTsQuery("english", tsQuery)))
            .OrderByDescending(c => c.SearchVector.Rank(EF.Functions.ToTsQuery("english", tsQuery)))
            .ThenBy(c => c.Id)
            .Select(c => c.Id)
            .Take(Candidates)
            .ToListAsync(cancellationToken);
    }

    private static int? Rank(List<int> ids, int id) => ids.IndexOf(id) is >= 0 and var index ? index + 1 : null;

    private static double Score(int? rank) => rank is { } r ? 1 / (RankConstant + r) : 0;

    [GeneratedRegex(@"[\p{L}\p{Nd}]+")]
    private static partial Regex Word();
}
