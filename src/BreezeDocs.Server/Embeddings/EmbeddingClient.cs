using System.Net;
using BreezeDocs.Server.Data;
using Microsoft.Extensions.AI;
using Microsoft.Extensions.Options;

namespace BreezeDocs.Server.Embeddings;

/// <summary>
/// Also the key of the generator that is used. A search doesn't retry, so that nobody has to wait
/// for a service that is away; ingestion does.
/// </summary>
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

/// <summary>What the store needs from an embedding model. HttpSetup says which service it runs on.</summary>
public class EmbeddingClient(
    [FromKeyedServices(EmbeddingInput.Query)] IEmbeddingGenerator<string, Embedding<float>> queries,
    [FromKeyedServices(EmbeddingInput.Document)] IEmbeddingGenerator<string, Embedding<float>> documents,
    IOptions<EmbeddingOptions> options)
{
    private readonly EmbeddingOptions _options = options.Value;

    /// <summary>Stored with every vector; a change makes the next update embed everything again.</summary>
    public string ModelId => $"ollama/{_options.Model}/{DocsDbContext.EmbeddingDimensions}";

    public async Task<EmbeddingResult> EmbedAsync(
        IReadOnlyList<string> texts, EmbeddingInput input, CancellationToken cancellationToken)
    {
        var isQuery = input == EmbeddingInput.Query;
        var generationOptions = new EmbeddingGenerationOptions
        {
            Dimensions = DocsDbContext.EmbeddingDimensions,
            // Fail on a text that is too long, rather than silently leaving out its end.
            // OllamaSharp only reads it here: it ignores RawRepresentationFactory.
            AdditionalProperties = new() { ["truncate"] = false },
        };

        GeneratedEmbeddings<Embedding<float>> result;
        try
        {
            result = await (isQuery ? queries : documents).GenerateAsync(
                isQuery ? texts.Select(t => _options.QueryPrefix + t) : texts, generationOptions, cancellationToken);
        }
        catch (HttpRequestException ex) when (ex.StatusCode == HttpStatusCode.NotFound)
        {
            throw new EmbeddingException($"Ollama doesn't have the model. Run: ollama pull {_options.Model}", ex);
        }
        // Anything the generator throws means that there are no vectors. Its exceptions depend on
        // the library, and on the retries below it.
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new EmbeddingException(
                $"Ollama at {_options.BaseUrl} could not embed the text. Is it running? ({ex.Message})", ex);
        }

        var vectors = result.Select(e => e.Vector.ToArray()).ToList();
        if (vectors.Count != texts.Count)
            throw new EmbeddingException($"{_options.Model} returned {vectors.Count} vectors for {texts.Count} texts.");
        if (vectors.Find(v => v.Length != DocsDbContext.EmbeddingDimensions) is { } wrong)
            throw new EmbeddingException(
                $"{_options.Model} returned {wrong.Length} dimensions; the store needs {DocsDbContext.EmbeddingDimensions}.");
        return new EmbeddingResult(vectors, result.Usage?.InputTokenCount ?? 0);
    }
}
