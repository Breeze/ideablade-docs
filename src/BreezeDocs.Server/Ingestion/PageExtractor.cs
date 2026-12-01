using System.Security.Cryptography;
using System.Text;
using AngleSharp.Dom;
using AngleSharp.Html.Dom;
using AngleSharp.Html.Parser;

namespace BreezeDocs.Server.Ingestion;

/// <summary>A heading and what follows it, up to the next heading of any level.</summary>
public record DocSection(int Level, string Heading, string? Anchor, IReadOnlyList<string> Blocks);

public record ExtractedPage(
    string Path, string Url, string Title, string Section, string Markdown, string ContentHash,
    IReadOnlyList<DocSection> Sections);

public static class PageExtractor
{
    /// <summary>
    /// Part of every page's hash. Increase it when the extractor or the chunker changes its
    /// output, and the next update processes every page again.
    /// </summary>
    public const int PipelineVersion = 4;

    public static IHtmlDocument Parse(string html, Uri url)
    {
        var document = new HtmlParser().ParseDocument(html);
        // Links are relative to the page, and AngleSharp needs a base to resolve them.
        var baseElement = document.CreateElement("base");
        baseElement.SetAttribute("href", url.ToString());
        document.Head!.Prepend(baseElement);
        return document;
    }

    /// <summary>The page's content, or null if it isn't a documentation page.</summary>
    public static ExtractedPage? Extract(IHtmlDocument document, Uri url, string path)
    {
        // The home page has its content in .VPHome, every other page in .vp-doc. The home page
        // can have a .vp-doc inside .VPHome too, so look for the outer one first.
        var root = document.QuerySelector(".VPHome") ?? document.QuerySelector("main .vp-doc");
        if (root is null)
            return null;

        var converter = new HtmlToMarkdown(url);
        var sections = new List<DocSection>();
        var (level, heading, anchor) = (0, "", (string?)null);
        var blocks = new List<string>();

        Walk(root);
        Flush();
        if (sections.Count == 0)
            return null;

        var title = sections.Find(s => s.Level == 1)?.Heading ?? sections[0].Heading;
        var markdown = string.Join("\n\n", sections.SelectMany(Render));
        return new ExtractedPage(
            path, url.ToString(), title, SectionOf(path), markdown,
            Hash($"{PipelineVersion}\n{title}\n{markdown}"), sections);

        void Walk(IElement element)
        {
            foreach (var child in element.Children)
            {
                if (child is IHtmlHeadingElement)
                {
                    Flush();
                    level = child.LocalName[1] - '0';
                    heading = converter.Heading(child);
                    anchor = child.Id;
                    blocks = [];
                }
                else if (child.QuerySelector("h1, h2, h3, h4, h5, h6") is not null)
                {
                    Walk(child);
                }
                else
                {
                    blocks.AddRange(converter.Blocks(child));
                }
            }
        }

        // What comes before the first heading is TypeDoc's breadcrumb.
        void Flush()
        {
            if (level > 0)
                sections.Add(new DocSection(level, heading, anchor, blocks));
        }
    }

    public static IEnumerable<string> Render(DocSection section) =>
        section.Blocks.Prepend($"{new string('#', section.Level)} {section.Heading}");

    public static string Hash(string text) =>
        Convert.ToHexStringLower(SHA256.HashData(Encoding.UTF8.GetBytes(text)));

    private static string SectionOf(string path) =>
        path.IndexOf('/') is > 0 and var slash ? path[..slash] : "home";
}
