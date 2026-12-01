namespace BreezeDocs.Server.Ingestion;

public class SourceOptions
{
    public const string Section = "Source";

    /// <summary>Root of the documentation site, with a trailing slash. The crawler never leaves it.</summary>
    public Uri BaseUrl { get; set; } = new("https://breeze.github.io/breeze-client-v3/");
    public int MaxConcurrency { get; set; } = 4;
    /// <summary>A crawl that finds more pages than this fails, rather than storing part of a site.</summary>
    public int MaxPages { get; set; } = 1000;
    /// <summary>
    /// An update that would remove a larger share of the stored pages stops and asks for
    /// confirmation: a half-published site looks just like one whose pages were deleted.
    /// </summary>
    public double MaxRemovedFraction { get; set; } = 0.2;
}
