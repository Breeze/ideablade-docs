using BreezeDocs.Server.Embeddings;
using BreezeDocs.Server.Ingestion;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Http.Resilience;
using Microsoft.Extensions.Options;
using OllamaSharp;
using Polly;

namespace BreezeDocs.Server;

/// <summary>The site and Ollama: how long to wait for them, and when to try again.</summary>
public static class HttpSetup
{
    public static void AddSiteAndOllama(this IServiceCollection services)
    {
        AddRetries(
            services.AddHttpClient<SiteCrawler>(client =>
                client.DefaultRequestHeaders.UserAgent.ParseAdd("docs-ingestion/1.0")),
            retries: 2, attemptTimeout: TimeSpan.FromSeconds(30));

        // The first request after a pause also loads the model, which can take a while on a laptop.
        var modelTimeout = TimeSpan.FromMinutes(3);
        AddOllama(services, EmbeddingInput.Query).ConfigureHttpClient(client => client.Timeout = modelTimeout);
        AddRetries(AddOllama(services, EmbeddingInput.Document), retries: 4, modelTimeout);
        services.AddScoped<EmbeddingClient>();
    }

    private static IHttpClientBuilder AddOllama(IServiceCollection services, EmbeddingInput input)
    {
        var name = $"ollama-{input}";
        services.AddKeyedScoped<IEmbeddingGenerator<string, Embedding<float>>>(input, (provider, _) =>
            new OllamaApiClient(
                provider.GetRequiredService<IHttpClientFactory>().CreateClient(name),
                provider.GetRequiredService<IOptions<EmbeddingOptions>>().Value.Model));
        return services.AddHttpClient(name, (provider, client) =>
            client.BaseAddress = provider.GetRequiredService<IOptions<EmbeddingOptions>>().Value.BaseUrl);
    }

    /// <summary>
    /// Retries what may pass: no connection, a timeout, 408, 429 and 5xx. It honors Retry-After.
    /// </summary>
    private static void AddRetries(IHttpClientBuilder builder, int retries, TimeSpan attemptTimeout)
    {
        // HttpClient's timeout covers all the attempts and the waits between them. It also limits
        // reading the body, which happens after the retries are done.
        builder.ConfigureHttpClient(client =>
            client.Timeout = (retries + 1) * attemptTimeout + TimeSpan.FromMinutes(2));
        builder.AddResilienceHandler("retry", pipeline => pipeline
            .AddRetry(new HttpRetryStrategyOptions
            {
                MaxRetryAttempts = retries,
                BackoffType = DelayBackoffType.Exponential,
                Delay = TimeSpan.FromSeconds(2),
            })
            .AddTimeout(attemptTimeout));
    }
}
