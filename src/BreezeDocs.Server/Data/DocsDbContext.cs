using Microsoft.AspNetCore.Identity.EntityFrameworkCore;
using Microsoft.EntityFrameworkCore;
using OpenIddict.EntityFrameworkCore.Models;

namespace BreezeDocs.Server.Data;

/// <summary>The vector store, its ingestion history, the users, and OpenIddict's tables.</summary>
public class DocsDbContext(DbContextOptions<DocsDbContext> options) : IdentityDbContext(options)
{
    /// <summary>
    /// Length of every stored vector. pgvector fixes it per column, so changing it needs a
    /// migration and a rebuild. Both supported providers can produce it.
    /// </summary>
    public const int EmbeddingDimensions = 1024;

    /// <summary>CIMD client ids are URLs, which can be longer than OpenIddict's default of 100.</summary>
    public const int MaxClientIdLength = 500;

    // Punctuation becomes spaces, so that "EntityManager.saveChanges()" is indexed as two words.
    // Left alone, PostgreSQL's parser reads it as one host name and a search for either misses it.
    private const string SearchVectorSql =
        """
        setweight(to_tsvector('english'::regconfig, translate("HeadingPath", './()<>{}[]_:@,"`|', repeat(' ', 17))), 'A') ||
        setweight(to_tsvector('english'::regconfig, translate("Content", './()<>{}[]_:@,"`|', repeat(' ', 17))), 'B')
        """;

    public DbSet<DocPage> DocPages => Set<DocPage>();
    public DbSet<DocChunk> DocChunks => Set<DocChunk>();
    public DbSet<IngestionRun> IngestionRuns => Set<IngestionRun>();
    public DbSet<IngestionSettings> IngestionSettings => Set<IngestionSettings>();

    protected override void OnModelCreating(ModelBuilder builder)
    {
        base.OnModelCreating(builder);
        builder.HasPostgresExtension("vector");
        builder.UseOpenIddict();
        builder.Entity<OpenIddictEntityFrameworkCoreApplication>()
            .Property(a => a.ClientId).HasMaxLength(MaxClientIdLength);

        builder.Entity<DocPage>(page =>
        {
            page.HasIndex(p => p.Path).IsUnique();
            page.HasIndex(p => p.Section);
            page.HasMany(p => p.Chunks).WithOne(c => c.Page).HasForeignKey(c => c.PageId)
                .OnDelete(DeleteBehavior.Cascade);
        });

        builder.Entity<DocChunk>(chunk =>
        {
            chunk.HasIndex(c => new { c.PageId, c.Ordinal }).IsUnique();
            // No HNSW or IVFFlat index: they are approximate, and a few thousand rows are
            // scanned exactly in milliseconds. Add one if the store grows past ~50,000 chunks.
            chunk.Property(c => c.Embedding).HasColumnType($"vector({EmbeddingDimensions})");
            chunk.Property(c => c.SearchVector).HasComputedColumnSql(SearchVectorSql, stored: true);
            chunk.HasIndex(c => c.SearchVector).HasMethod("GIN");
        });

        builder.Entity<IngestionRun>(run =>
        {
            run.Property(r => r.Kind).HasConversion<string>().HasMaxLength(20);
            run.Property(r => r.Status).HasConversion<string>().HasMaxLength(20);
            run.OwnsMany(r => r.Changes, changes => changes.ToJson());
            run.HasIndex(r => r.CreatedAt);
        });

        builder.Entity<IngestionSettings>().HasData(new IngestionSettings { Id = 1 });
    }
}
