using System.Text.RegularExpressions;
using AngleSharp.Dom;
using ReverseMarkdown;
using ReverseMarkdown.Dom;

namespace BreezeDocs.Server.Ingestion;

/// <summary>
/// Converts the HTML of one page with ReverseMarkdown, after removing what VitePress and TypeDoc
/// add around the content. Use one for each page: pages are converted in parallel, and
/// ReverseMarkdown doesn't say that a converter can be shared.
/// </summary>
public partial class HtmlToMarkdown
{
    private readonly Converter _converter;

    public HtmlToMarkdown(Uri pageUrl)
    {
        // Not the GitHub flavor: when tried, it left tables, links and code blocks as HTML.
        var config = new Config { Flavor = Config.MarkdownFlavor.Default };
        config.Formatting.OutputLineEnding = "\n";
        config.Preprocess
            .Remove("script, style, button, svg, input, hr, .header-anchor, .line-numbers-wrapper, span.lang")
            // TypeDoc strikes out the headings of what is deprecated, and the ~~ would end up in titles
            // and heading paths. Not every member says it is deprecated in its own text as well.
            .Unwrap(":is(h1, h2, h3, h4, h5, h6) :is(s, del)")
            .ResolveRelativeUrls(pageUrl.ToString())
            // ResolveRelativeUrls leaves a link within the page alone, but a chunk is read elsewhere.
            .Transform("a[href^='#']", a => a.SetAttribute("href", pageUrl + a.GetAttribute("href")))
            .Transform("p", RemoveDefinedIn)
            .Transform("a", RemoveCommitLink)
            .Transform(".vp-code-group", LabelCodeGroup)
            .Transform("pre", SimplifyCode)
            // The two halves of the home page heading are only apart on screen.
            .Transform("h1 .name", name => name.TextContent += " ")
            .ReplaceText("\u200B", "");
        _converter = new Converter(config);
    }

    /// <summary>The blocks of an element, in order, so that the chunker can keep each one whole.</summary>
    public IEnumerable<string> Blocks(IElement element)
    {
        var document = _converter.Parse(element.OuterHtml);
        KeepTextAsItIs(document);
        foreach (var block in document.Children.ToList())
        {
            block.Remove();
            var single = new MarkdownDocument();
            single.Children.Add(block);
            if (_converter.Render(single).Trim() is { Length: > 0 } markdown)
                yield return markdown;
        }
    }

    public string Heading(IElement heading) =>
        string.Join(' ', Blocks(heading)).TrimStart('#').Trim();

    /// <summary>
    /// ReverseMarkdown escapes text so that it shows the same when rendered. Here the Markdown is
    /// searched and read as text, where "Promise&amp;lt;T&amp;gt;" and "my\_name" only get in the way.
    /// </summary>
    private static void KeepTextAsItIs(MarkdownDocument document)
    {
        // ReverseMarkdown still escapes a pipe in a table cell, where it would end the cell.
        foreach (var text in document.Descendants().OfType<MdText>().ToList())
            text.ReplaceWith(new MdRawInline(text.Value));
    }

    /// <summary>
    /// "Defined in: src/x.ts:419" links to a commit. It changes with every publish, which would
    /// make every API page look changed, and it helps nobody find anything.
    /// </summary>
    private static void RemoveDefinedIn(IElement paragraph)
    {
        if (paragraph.TextContent.TrimStart().StartsWith("Defined in:", StringComparison.Ordinal))
            paragraph.Remove();
    }

    /// <summary>Keeps the text of any other link to a commit, for the same reason.</summary>
    private static void RemoveCommitLink(IElement link)
    {
        if (CommitLink().IsMatch(link.GetAttribute("href") ?? ""))
            link.Replace([.. link.ChildNodes]);
    }

    /// <summary>A code group shows its blocks as tabs; this puts each tab's label above its block.</summary>
    private static void LabelCodeGroup(IElement group)
    {
        var labels = group.QuerySelectorAll(".tabs label").Select(l => l.TextContent.Trim());
        foreach (var (label, code) in labels.Zip(group.QuerySelectorAll(".blocks > div").ToList()))
        {
            var paragraph = group.Owner!.CreateElement("p");
            paragraph.TextContent = $"{label}:";
            code.Before(paragraph);
        }
        group.QuerySelector(".tabs")?.Remove();
    }

    /// <summary>Takes out the syntax highlighting, and moves the language to where it is expected.</summary>
    private static void SimplifyCode(IElement pre)
    {
        var language = pre.Closest("div[class*='language-']")?.ClassList
            .FirstOrDefault(c => c.StartsWith("language-", StringComparison.Ordinal) && c != "language-");
        var code = pre.Owner!.CreateElement("code");
        code.TextContent = (pre.QuerySelector("code") ?? pre).TextContent.TrimEnd();
        if (language is not null)
            code.ClassName = language;
        pre.TextContent = "";
        pre.AppendChild(code);
    }

    [GeneratedRegex("^https://github\\.com/[^/]+/[^/]+/(blob|tree)/[0-9a-f]{40}/")]
    private static partial Regex CommitLink();
}
