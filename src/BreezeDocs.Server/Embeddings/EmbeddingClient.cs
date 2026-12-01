using System.Net;
using System.Text.Json;
using System.Text.Json.Serialization;
using BreezeDocs.Server.Data;
using Microsoft.Extensions.Options;

namespace BreezeDocs.Server.Embeddings;

public enum EmbeddingInput { Query, Document }

public class EmbeddingOptions
{
    public const string Section = "Embeddings";

    /// <summary>Where Ollama listens, with a trailing slash.</summary>
    public Uri BaseUrl { get; set; } = new("http://localhost:11434/");
    public string Model { get; set; } = "qwen3-embedding:0.6b";
    /// <summary>
    /// Put before a question, but not before the documentation. Qwen3 embedding models are trained
    /// with an instruction like this one; another model may need a different one, or none.
    /// </summary>
    public string QueryPrefix { get; set; } =
        "Instruct: Given a question about the Breeze JavaScript library, retrieve documentation passages that answer it\nQuery: ";
}

public record EmbeddingResult(IReadOnlyList<float[]> Vectors, long TokensUsed);

/// <summary>The message is meant for an admin.</summary>
public class EmbeddingException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>
/// Turns text into vectors with a local Ollama model: free, and nothing leaves the machine.
/// This class is the only one that knows which service makes the vectors.
/// </summary>
public class EmbeddingClient(HttpClient http, IOptions<EmbeddingOptions> options)
{
    private readonly EmbeddingOptions _options = options.Value;

    /// <summary>Stored with every vector; a change makes the next update embed everything again.</summary>
    public string ModelId => $"ollama/{_options.Model}/{DocsDbContext.EmbeddingDimensions}";

    /// <param name="attempts">1 for a search, which shouldn't keep anyone waiting; more for ingestion.</param>
    public async Task<EmbeddingResult> EmbedAsync(
        IReadOnlyList<string> texts, EmbeddingInput input, int attempts, CancellationToken cancellationToken)
    {
        var request = new EmbeddingRequest(
            _options.Model,
            input == EmbeddingInput.Query ? [.. texts.Select(t => _options.QueryPrefix + t)] : texts,
            DocsDbContext.EmbeddingDimensions,
            // Fail on a text that is too long, rather than silently leaving out its end.
            Truncate: false);

        for (var attempt = 1; ; attempt++)
        {
            try
            {
                using var response = await http.PostAsJsonAsync(
                    new Uri(_options.BaseUrl, "api/embed"), request, cancellationToken);
                if (response.IsSuccessStatusCode)
                    return Validate(
                        await response.Content.ReadFromJsonAsync<EmbeddingResponse>(cancellationToken), texts.Count);

                // A 4xx (an unknown model, a text that is too long) won't pass by itself.
                if ((int)response.StatusCode < 500 || attempt >= attempts)
                    throw new EmbeddingException(await DescribeAsync(response, cancellationToken));
            }
            catch (JsonException ex)
            {
                throw new EmbeddingException("Ollama returned a response that can't be read.", ex);
            }
            catch (Exception ex) when (
                (ex is HttpRequestException or TaskCanceledException) && !cancellationToken.IsCancellationRequested)
            {
                if (attempt >= attempts)
                    throw new EmbeddingException(
                        $"Could not get an answer from Ollama at {_options.BaseUrl}. Is it running? ({ex.Message})", ex);
            }
            await Task.Delay(TimeSpan.FromSeconds(Math.Pow(2, attempt)), cancellationToken);
        }
    }

    private EmbeddingResult Validate(EmbeddingResponse? response, int expected)
    {
        var vectors = response?.Embeddings ?? [];
        if (vectors.Count != expected)
            throw new EmbeddingException($"Ollama returned {vectors.Count} vectors for {expected} texts.");
        if (vectors.Find(v => v.Length != DocsDbContext.EmbeddingDimensions) is { } wrong)
            throw new EmbeddingException(
                $"{_options.Model} returned {wrong.Length} dimensions; the store needs {DocsDbContext.EmbeddingDimensions}.");
        return new EmbeddingResult(vectors, response!.PromptEvalCount);
    }

    private async Task<string> DescribeAsync(HttpResponseMessage response, CancellationToken cancellationToken)
    {
        if (response.StatusCode == HttpStatusCode.NotFound)
            return $"Ollama doesn't have the model. Run: ollama pull {_options.Model}";
        var body = await response.Content.ReadAsStringAsync(cancellationToken);
        return $"Ollama answered {(int)response.StatusCode}: {(body.Length > 500 ? body[..500] : body)}";
    }

    private record EmbeddingRequest(
        [property: JsonPropertyName("model")] string Model,
        [property: JsonPropertyName("input")] IReadOnlyList<string> Input,
        [property: JsonPropertyName("dimensions")] int Dimensions,
        [property: JsonPropertyName("truncate")] bool Truncate);

    private record EmbeddingResponse(
        [property: JsonPropertyName("embeddings")] List<float[]> Embeddings,
        [property: JsonPropertyName("prompt_eval_count")] long PromptEvalCount);
}
