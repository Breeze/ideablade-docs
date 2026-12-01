using System.Net;
using System.Net.Http.Json;
using System.Text;
using System.Text.Json;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using BreezeDocs.Server.Ingestion;
using BreezeDocs.Server.Search;
using Microsoft.EntityFrameworkCore;
using Microsoft.Extensions.Logging.Abstractions;
using Microsoft.Extensions.Options;
using OllamaSharp;
using Pgvector.EntityFrameworkCore;
using Testcontainers.PostgreSql;
using Xunit;

namespace BreezeDocs.Server.Tests;

/// <summary>One container for all the tests, and a new database for each of them.</summary>
public sealed class PostgresFixture : IAsyncLifetime
{
    // The same image as compose.yaml.
    private readonly PostgreSqlContainer _container =
        new PostgreSqlBuilder("pgvector/pgvector:0.8.7-pg18-trixie").Build();

    public async ValueTask InitializeAsync() => await _container.StartAsync();

    public ValueTask DisposeAsync() => _container.DisposeAsync();

    public async Task<DbContextOptions<DocsDbContext>> CreateDatabaseAsync()
    {
        var connection = new Npgsql.NpgsqlConnectionStringBuilder(_container.GetConnectionString())
        {
            Database = $"test_{Guid.NewGuid():N}",
        };
        var options = new DbContextOptionsBuilder<DocsDbContext>()
            .UseNpgsql(connection.ConnectionString, npgsql => npgsql.UseVector())
            .Options;
        await using var db = new DocsDbContext(options);
        await db.Database.MigrateAsync();
        return options;
    }
}

/// <summary>A site and an Ollama, both in memory.</summary>
public sealed class FakeWeb : HttpMessageHandler
{
    public const string Site = "https://docs.test/breeze/";

    public Dictionary<string, string> Pages { get; } = [];
    public HashSet<string> FailingPages { get; } = [];
    public bool EmbeddingFails { get; set; }
    public List<string> Embedded { get; } = [];

    /// <summary>Links every page from the home page.</summary>
    public void SetPages(params (string Path, string Body)[] pages)
    {
        Pages.Clear();
        var links = string.Concat(pages.Select(p => $"<a href=\"/breeze/{p.Path}\">{p.Path}</a>"));
        Pages[""] = Html($"<h1>Home</h1><p>Welcome. {links}</p>");
        foreach (var (path, body) in pages)
            Pages[path] = Html(body);
    }

    private static string Html(string body) =>
        $"<html><head></head><body><main><div class=\"vp-doc\"><div>{body}</div></div></main></body></html>";

    protected override async Task<HttpResponseMessage> SendAsync(
        HttpRequestMessage request, CancellationToken cancellationToken)
    {
        if (request.RequestUri!.AbsolutePath == "/api/embed")
            return await EmbedAsync(request, cancellationToken);

        var path = request.RequestUri.AbsoluteUri[Site.Length..];
        if (FailingPages.Contains(path))
            return new HttpResponseMessage(HttpStatusCode.ServiceUnavailable) { RequestMessage = request };
        return Pages.TryGetValue(path, out var html)
            ? new HttpResponseMessage { RequestMessage = request, Content = new StringContent(html, Encoding.UTF8, "text/html") }
            : new HttpResponseMessage(HttpStatusCode.NotFound) { RequestMessage = request };
    }

    private async Task<HttpResponseMessage> EmbedAsync(HttpRequestMessage request, CancellationToken cancellationToken)
    {
        var body = await request.Content!.ReadFromJsonAsync<JsonElement>(cancellationToken);
        var texts = body.GetProperty("input").EnumerateArray().Select(t => t.GetString()!).ToList();
        // The pipeline's own first call, which checks that Ollama is there, always works.
        var isFirstCall = texts is [var only] && only.EndsWith("Query: test", StringComparison.Ordinal);
        if (EmbeddingFails && !isFirstCall)
            return new HttpResponseMessage(HttpStatusCode.BadRequest) { Content = new StringContent("broken") };

        if (!isFirstCall)
            Embedded.AddRange(texts);
        return new HttpResponseMessage
        {
            Content = JsonContent.Create(new { embeddings = texts.Select(Vector), prompt_eval_count = texts.Count }),
        };
    }

    /// <summary>Texts about cats point one way, and everything else another.</summary>
    private static float[] Vector(string text)
    {
        var vector = new float[DocsDbContext.EmbeddingDimensions];
        vector[text.Contains("feline", StringComparison.Ordinal) || text.Contains("kitten", StringComparison.Ordinal) ? 0 : 1] = 1;
        return vector;
    }
}

public sealed class PipelineTests(PostgresFixture postgres) : IClassFixture<PostgresFixture>, IAsyncLifetime
{
    private readonly FakeWeb _web = new();
    private DbContextOptions<DocsDbContext> _options = null!;
    private string _model = "model-a";

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    public async ValueTask InitializeAsync()
    {
        _options = await postgres.CreateDatabaseAsync();
        _web.SetPages(
            ("guide/one", "<h1>One</h1><p>About the EntityManager.saveChanges() method.</p>"),
            ("guide/two", "<h1>Two</h1><p>About feline things.</p>"),
            ("guide/three", "<h1>Three</h1><p>Third.</p>"),
            ("guide/four", "<h1>Four</h1><p>Fourth.</p>"),
            ("guide/five", "<h1>Five</h1><p>Fifth.</p>"));
    }

    public ValueTask DisposeAsync()
    {
        _web.Dispose();
        return ValueTask.CompletedTask;
    }

    [Fact]
    public async Task An_update_stores_every_page_and_a_second_one_embeds_nothing()
    {
        var first = await RunAsync(IngestionKind.Update);
        Assert.Equal(6, first.PagesAdded);
        Assert.Equal(6, await CountPagesAsync());

        _web.Embedded.Clear();
        var second = await RunAsync(IngestionKind.Update);
        Assert.Equal((0, 0, 0), (second.PagesAdded, second.PagesChanged, second.PagesRemoved));
        Assert.Empty(_web.Embedded);
    }

    [Fact]
    public async Task A_check_changes_nothing()
    {
        var run = await RunAsync(IngestionKind.Check);
        Assert.Equal(6, run.PagesAdded);
        Assert.Equal(0, await CountPagesAsync());
        Assert.Empty(_web.Embedded);
    }

    [Fact]
    public async Task A_changed_page_only_embeds_its_changed_chunks()
    {
        var unchanged = $"<h2>Same</h2><p>{new string('a', 3000)}</p>";
        _web.Pages["guide/one"] = _web.Pages["guide/one"].Replace("</h1>", $"</h1>{unchanged}<h2>Other</h2><p>{new string('b', 3000)}</p>");
        await RunAsync(IngestionKind.Update);

        _web.Embedded.Clear();
        _web.Pages["guide/one"] = _web.Pages["guide/one"].Replace("bbb", "bcb");
        var run = await RunAsync(IngestionKind.Update);
        Assert.Equal(1, run.PagesChanged);
        Assert.All(_web.Embedded, text => Assert.Contains("bcb", text));
        Assert.Equal(1, run.ChunksEmbedded);
        Assert.True(run.ChunksReused > 0);
    }

    [Fact]
    public async Task A_page_that_is_gone_is_removed()
    {
        await RunAsync(IngestionKind.Update);
        _web.Pages.Remove("guide/five");
        var run = await RunAsync(IngestionKind.Update);
        Assert.Equal(1, run.PagesRemoved);
        Assert.Equal(5, await CountPagesAsync());
    }

    [Fact]
    public async Task Removing_many_pages_needs_approval()
    {
        await RunAsync(IngestionKind.Update);
        _web.Pages.Remove("guide/four");
        _web.Pages.Remove("guide/five");

        await Assert.ThrowsAsync<IngestionRefusedException>(() => RunAsync(IngestionKind.Update));
        await Assert.ThrowsAsync<IngestionRefusedException>(() => RunAsync(IngestionKind.Rebuild));
        Assert.Equal(6, await CountPagesAsync());

        await RunAsync(IngestionKind.Update, allowLargeRemoval: true);
        Assert.Equal(4, await CountPagesAsync());
    }

    [Fact]
    public async Task A_page_that_cannot_be_read_is_not_taken_for_a_removed_one()
    {
        await RunAsync(IngestionKind.Update);
        _web.FailingPages.Add("guide/five");
        await Assert.ThrowsAsync<CrawlException>(() => RunAsync(IngestionKind.Update, allowLargeRemoval: true));
        Assert.Equal(6, await CountPagesAsync());
    }

    [Fact]
    public async Task When_embedding_fails_the_store_stays_as_it_was()
    {
        await RunAsync(IngestionKind.Update);
        _web.Pages["guide/one"] = _web.Pages["guide/one"].Replace("About", "All about");
        _web.Pages.Remove("guide/five");
        _web.EmbeddingFails = true;

        await Assert.ThrowsAsync<EmbeddingException>(() => RunAsync(IngestionKind.Update));
        Assert.Equal(6, await CountPagesAsync());
        await using var db = new DocsDbContext(_options);
        Assert.False(await db.DocPages.AnyAsync(p => p.Markdown.Contains("All about"), Token));
    }

    [Fact]
    public async Task A_new_model_embeds_everything_again()
    {
        await RunAsync(IngestionKind.Update);
        _model = "model-b";
        var run = await RunAsync(IngestionKind.Update);
        Assert.Equal(6, run.PagesChanged);
        Assert.Equal(0, run.ChunksReused);
    }

    [Theory]
    [InlineData("saveChanges")]
    [InlineData("EntityManager.saveChanges")]
    [InlineData("how does saveChanges() work?")]
    public async Task Search_finds_an_API_name_by_keyword(string query)
    {
        await RunAsync(IngestionKind.Update);
        // Keywords only, so that the vectors can't be what finds it.
        _web.EmbeddingFails = true;
        var result = await SearchAsync(query);
        Assert.Equal("guide/one", result.Hits[0].Path);
        Assert.NotNull(result.Warning);
    }

    [Fact]
    public async Task Search_finds_a_meaning_without_a_shared_word()
    {
        await RunAsync(IngestionKind.Update);
        var result = await SearchAsync("kitten");
        Assert.Equal("guide/two", result.Hits[0].Path);
        Assert.Null(result.Hits[0].KeywordRank);
        Assert.Null(result.Warning);
    }

    [Theory]
    [InlineData("a & | ! ( ) :* '")]
    [InlineData("'; drop table \"DocPages\"; --")]
    [InlineData("...")]
    public async Task Search_accepts_any_text(string query)
    {
        await RunAsync(IngestionKind.Update);
        await SearchAsync(query);
        Assert.Equal(6, await CountPagesAsync());
    }

    private async Task<IngestionRun> RunAsync(IngestionKind kind, bool allowLargeRemoval = false)
    {
        await using var db = new DocsDbContext(_options);
        var run = new IngestionRun
        {
            Kind = kind,
            Status = IngestionStatus.Running,
            StartedBy = "test",
            AllowLargeRemoval = allowLargeRemoval,
            CreatedAt = DateTimeOffset.UtcNow,
        };
        db.IngestionRuns.Add(run);
        var source = Options.Create(new SourceOptions { BaseUrl = new Uri(FakeWeb.Site) });
        var crawler = new SiteCrawler(NewHttpClient(), source, NullLogger<SiteCrawler>.Instance);
        await new IngestionPipeline(db, crawler, NewEmbeddingClient(), source, TimeProvider.System).RunAsync(run, Token);
        await db.SaveChangesAsync(Token);
        return run;
    }

    private async Task<SearchResult> SearchAsync(string query)
    {
        await using var db = new DocsDbContext(_options);
        return await new DocsSearch(db, NewEmbeddingClient(), NullLogger<DocsSearch>.Instance)
            .SearchAsync(query, section: null, limit: 5, Token);
    }

    private async Task<int> CountPagesAsync()
    {
        await using var db = new DocsDbContext(_options);
        return await db.DocPages.CountAsync(Token);
    }

    private HttpClient NewHttpClient() => new(_web, disposeHandler: false);

    private EmbeddingClient NewEmbeddingClient()
    {
        var http = NewHttpClient();
        http.BaseAddress = new Uri("http://ollama.test/");
        var ollama = new OllamaApiClient(http, _model);
        return new EmbeddingClient(ollama, ollama, Options.Create(new EmbeddingOptions { Model = _model }));
    }
}
