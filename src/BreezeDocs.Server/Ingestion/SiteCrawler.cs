using System.Net;
using AngleSharp.Dom;
using AngleSharp.Html.Dom;
using Microsoft.Extensions.Options;

namespace BreezeDocs.Server.Ingestion;

/// <summary>The crawl is incomplete, so it says nothing about which pages are gone.</summary>
public class CrawlException(string message, Exception? inner = null) : Exception(message, inner);

/// <summary>
/// Reads the published site by following its links from the home page. It has no sitemap, and
/// its API reference is generated at build time, so it isn't in the Git repository.
/// </summary>
public class SiteCrawler(HttpClient http, IOptions<SourceOptions> options, ILogger<SiteCrawler> logger)
{
    public async Task<IReadOnlyList<ExtractedPage>> CrawlAsync(
        Func<int, Task> onProgress, CancellationToken cancellationToken)
    {
        var baseUrl = options.Value.BaseUrl;
        var seen = new HashSet<Uri> { baseUrl };
        var pages = new Dictionary<string, ExtractedPage>();
        List<Uri> level = [baseUrl];

        // Breadth first, one level of links at a time.
        while (level.Count > 0)
        {
            var current = level;
            var fetched = new (ExtractedPage? Page, IReadOnlyList<Uri> Links)[current.Count];
            await Parallel.ForAsync(0, current.Count,
                new ParallelOptions
                {
                    MaxDegreeOfParallelism = options.Value.MaxConcurrency,
                    CancellationToken = cancellationToken,
                },
                async (i, token) => fetched[i] = await FetchAsync(current[i], baseUrl, token));

            foreach (var (page, _) in fetched)
            {
                if (page is not null)
                    pages[page.Path] = page;
            }
            await onProgress(pages.Count);

            level = fetched.SelectMany(f => f.Links).Where(seen.Add).ToList();
            if (seen.Count > options.Value.MaxPages)
                throw new CrawlException($"The site has more than {options.Value.MaxPages} pages (Source:MaxPages).");
        }

        if (!pages.ContainsKey(""))
            throw new CrawlException($"{baseUrl} has no documentation content.");
        return pages.Values.OrderBy(p => p.Path, StringComparer.Ordinal).ToList();
    }

    private async Task<(ExtractedPage?, IReadOnlyList<Uri>)> FetchAsync(
        Uri url, Uri baseUrl, CancellationToken cancellationToken)
    {
        if (await DownloadAsync(url, baseUrl, cancellationToken) is not var (pageUrl, html))
            return (null, []);

        using var document = PageExtractor.Parse(html, pageUrl);
        var links = document.QuerySelectorAll("a[href]").OfType<IHtmlAnchorElement>()
            .Select(a => Uri.TryCreate(a.Href, UriKind.Absolute, out var link) ? Normalize(link, baseUrl) : null)
            .OfType<Uri>()
            .Distinct()
            .ToList();
        var path = pageUrl.AbsolutePath[baseUrl.AbsolutePath.Length..];
        return (PageExtractor.Extract(document, pageUrl, path), links);
    }

    /// <summary>Null if there is no page at the address. HttpSetup says what is retried first.</summary>
    private async Task<(Uri PageUrl, string Html)?> DownloadAsync(
        Uri url, Uri baseUrl, CancellationToken cancellationToken)
    {
        try
        {
            using var response = await http.GetAsync(url, cancellationToken);
            if (response.StatusCode == HttpStatusCode.NotFound && url != baseUrl)
            {
                logger.LogWarning("Dead link on the site: {Url}", url);
                return null;
            }
            response.EnsureSuccessStatusCode();

            // After a redirect, the page belongs to the address it was served from.
            var finalUrl = response.RequestMessage?.RequestUri ?? url;
            return Normalize(finalUrl, baseUrl) is { } pageUrl
                && response.Content.Headers.ContentType?.MediaType == "text/html"
                ? (pageUrl, await response.Content.ReadAsStringAsync(cancellationToken))
                : null;
        }
        // Whatever went wrong, this page is missing. The exceptions depend on the retries below.
        catch (Exception ex) when (!cancellationToken.IsCancellationRequested)
        {
            throw new CrawlException($"Could not read {url}: {ex.Message}", ex);
        }
    }

    /// <summary>One address per page, or null for a link that isn't to a page of this site.</summary>
    public static Uri? Normalize(Uri link, Uri baseUrl)
    {
        if (link.Scheme != baseUrl.Scheme || link.Authority != baseUrl.Authority)
            return null;

        var path = link.AbsolutePath;
        if (path.EndsWith(".html", StringComparison.Ordinal))
            path = path[..^".html".Length];
        if (path.EndsWith("/index", StringComparison.Ordinal))
            path = path[..^"index".Length];
        if (path + "/" == baseUrl.AbsolutePath)
            path = baseUrl.AbsolutePath;

        return path.StartsWith(baseUrl.AbsolutePath, StringComparison.Ordinal) && !Path.HasExtension(path)
            ? new Uri(baseUrl, path)
            : null;
    }
}
