using NpgsqlTypes;
using Pgvector;

namespace BreezeDocs.Server.Data;

public class DocPage
{
    public int Id { get; set; }
    /// <summary>Relative to the site's base URL, e.g. "guide/querying". The home page is "".</summary>
    public required string Path { get; set; }
    public required string Url { get; set; }
    public required string Title { get; set; }
    /// <summary>First segment of the path: guide, query, metadata, server, api, or home.</summary>
    public required string Section { get; set; }
    public required string Markdown { get; set; }
    public required string ContentHash { get; set; }
    public DateTimeOffset UpdatedAt { get; set; }
    public List<DocChunk> Chunks { get; set; } = [];
}

public class DocChunk
{
    public int Id { get; set; }
    public int PageId { get; set; }
    public DocPage Page { get; set; } = null!;
    public int Ordinal { get; set; }
    /// <summary>E.g. "Querying > Filtering".</summary>
    public required string HeadingPath { get; set; }
    public string? Anchor { get; set; }
    public required string Content { get; set; }
    /// <summary>Hash of exactly the text that was embedded, so an unchanged chunk isn't paid for again.</summary>
    public required string ContentHash { get; set; }
    /// <summary>Provider, model and size. Vectors from different models can't be compared.</summary>
    public required string EmbeddingModel { get; set; }
    public required Vector Embedding { get; set; }
    public NpgsqlTsVector SearchVector { get; private set; } = null!;
}

public enum IngestionKind
{
    /// <summary>Compare the site with the store and change nothing.</summary>
    Check,
    /// <summary>Apply what changed.</summary>
    Update,
    /// <summary>Chunk and embed every page again.</summary>
    Rebuild,
}

public enum IngestionStatus { Queued, Running, Succeeded, Failed, Canceled }

public class IngestionRun
{
    public int Id { get; set; }
    public IngestionKind Kind { get; set; }
    public IngestionStatus Status { get; set; }
    /// <summary>User name, or "schedule".</summary>
    public required string StartedBy { get; set; }
    /// <summary>Set when an admin has confirmed that many pages really are gone.</summary>
    public bool AllowLargeRemoval { get; set; }
    /// <summary>The run stopped because it would have removed too many pages.</summary>
    public bool RequiresRemovalApproval { get; set; }
    public DateTimeOffset CreatedAt { get; set; }
    public DateTimeOffset? StartedAt { get; set; }
    public DateTimeOffset? FinishedAt { get; set; }
    /// <summary>What the run is doing now, for display.</summary>
    public string? Stage { get; set; }
    public int PagesCrawled { get; set; }
    public int PagesAdded { get; set; }
    public int PagesChanged { get; set; }
    public int PagesRemoved { get; set; }
    public int ChunksEmbedded { get; set; }
    public int ChunksReused { get; set; }
    public long TokensUsed { get; set; }
    public List<PageChange> Changes { get; set; } = [];
    public string? Error { get; set; }
}

public class PageChange
{
    public required string Path { get; set; }
    public required string Title { get; set; }
    /// <summary>"added", "changed" or "removed".</summary>
    public required string Change { get; set; }
}

public class IngestionSettings
{
    public int Id { get; set; }
    /// <summary>Hours between automatic updates; null turns them off.</summary>
    public int? UpdateEveryHours { get; set; }
}
