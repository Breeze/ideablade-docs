using System.Net;
using System.Text;
using System.Text.Json;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Embeddings;
using BreezeDocs.Server.Ingestion;
using Microsoft.Extensions.DependencyInjection;
using Xunit;

namespace BreezeDocs.Server.Tests;

/// <summary>The server's own setup, with only the network replaced.</summary>
public sealed class HttpSetupTests : IDisposable
{
    private readonly Network _network = new();
    private readonly ServiceProvider _services;

    public HttpSetupTests()
    {
        var services = new ServiceCollection();
        services.AddLogging();
        services.Configure<EmbeddingOptions>(options => options.BaseUrl = new Uri("http://ollama.test/"));
        services.Configure<SourceOptions>(options => options.BaseUrl = new Uri(FakeWeb.Site));
        services.AddSiteAndOllama();
        services.ConfigureHttpClientDefaults(http => http.ConfigurePrimaryHttpMessageHandler(() => _network));
        _services = services.BuildServiceProvider();
    }

    private static CancellationToken Token => TestContext.Current.CancellationToken;

    public void Dispose()
    {
        _services.Dispose();
        _network.Dispose();
    }

    [Theory]
    [InlineData(EmbeddingInput.Query)]
    [InlineData(EmbeddingInput.Document)]
    public async Task Ollama_is_asked_for_the_right_size_and_not_to_cut_texts_off(EmbeddingInput input)
    {
        var result = await EmbedAsync(input);
        Assert.Equal(7, result.TokensUsed);

        var body = JsonDocument.Parse(Assert.Single(_network.Bodies)).RootElement;
        Assert.Equal("qwen3-embedding:0.6b", body.GetProperty("model").GetString());
        Assert.Equal(DocsDbContext.EmbeddingDimensions, body.GetProperty("dimensions").GetInt32());
        Assert.False(body.GetProperty("truncate").GetBoolean());
        var text = body.GetProperty("input")[0].GetString()!;
        Assert.Equal(input == EmbeddingInput.Query, text.StartsWith("Instruct: ", StringComparison.Ordinal));
    }

    [Fact]
    public async Task Ingestion_tries_again_with_the_same_text()
    {
        _network.Failures.Enqueue(HttpStatusCode.ServiceUnavailable);
        await EmbedAsync(EmbeddingInput.Document);
        Assert.Equal(2, _network.Bodies.Count);
        Assert.Equal(_network.Bodies[0], _network.Bodies[1]);
    }

    [Fact]
    public async Task A_search_does_not_try_again()
    {
        _network.Failures.Enqueue(HttpStatusCode.ServiceUnavailable);
        await Assert.ThrowsAsync<EmbeddingException>(() => EmbedAsync(EmbeddingInput.Query));
        Assert.Single(_network.Bodies);
    }

    [Fact]
    public async Task A_missing_model_says_how_to_get_it_and_is_not_tried_again()
    {
        _network.Failures.Enqueue(HttpStatusCode.NotFound);
        var error = await Assert.ThrowsAsync<EmbeddingException>(() => EmbedAsync(EmbeddingInput.Document));
        Assert.Contains("ollama pull qwen3-embedding:0.6b", error.Message);
        Assert.Single(_network.Bodies);
    }

    [Fact]
    public async Task The_crawler_tries_a_page_again()
    {
        _network.Failures.Enqueue(HttpStatusCode.BadGateway);
        await using var scope = _services.CreateAsyncScope();
        var pages = await scope.ServiceProvider.GetRequiredService<SiteCrawler>()
            .CrawlAsync(_ => Task.CompletedTask, Token);
        Assert.Equal("Home", Assert.Single(pages).Title);
    }

    private async Task<EmbeddingResult> EmbedAsync(EmbeddingInput input)
    {
        await using var scope = _services.CreateAsyncScope();
        return await scope.ServiceProvider.GetRequiredService<EmbeddingClient>().EmbedAsync(["text"], input, Token);
    }

    private sealed class Network : HttpMessageHandler
    {
        public Queue<HttpStatusCode> Failures { get; } = new();
        public List<string> Bodies { get; } = [];

        protected override async Task<HttpResponseMessage> SendAsync(
            HttpRequestMessage request, CancellationToken cancellationToken)
        {
            if (request.Content is not null)
                Bodies.Add(await request.Content.ReadAsStringAsync(cancellationToken));
            if (Failures.TryDequeue(out var status))
                return new HttpResponseMessage(status) { RequestMessage = request, Content = new StringContent("{}") };

            var isSite = request.RequestUri!.AbsoluteUri.StartsWith(FakeWeb.Site, StringComparison.Ordinal);
            return new HttpResponseMessage
            {
                RequestMessage = request,
                Content = isSite
                    ? new StringContent("<html><head></head><body><main><div class=\"vp-doc\"><h1>Home</h1><p>Hi.</p></div></main></body></html>",
                        Encoding.UTF8, "text/html")
                    : new StringContent(
                        JsonSerializer.Serialize(new
                        {
                            embeddings = new[] { new float[DocsDbContext.EmbeddingDimensions] },
                            prompt_eval_count = 7,
                        }),
                        Encoding.UTF8, "application/json"),
            };
        }
    }
}
