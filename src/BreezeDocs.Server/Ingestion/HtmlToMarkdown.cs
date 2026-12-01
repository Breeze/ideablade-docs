using System.Text;
using System.Text.RegularExpressions;
using AngleSharp.Dom;
using AngleSharp.Html.Dom;

namespace BreezeDocs.Server.Ingestion;

/// <summary>
/// Turns the HTML VitePress renders back into Markdown, one block at a time. It only handles what
/// VitePress and TypeDoc emit; unknown elements contribute their contents.
/// </summary>
public static partial class HtmlToMarkdown
{
    /// <summary>The blocks of one element, in order. Headings are left to the caller.</summary>
    public static IEnumerable<string> Blocks(IElement element)
    {
        if (IsNoise(element))
            yield break;

        switch (element.LocalName)
        {
            case "p":
                // "Defined in: src/x.ts:419" links to a commit. It changes with every publish,
                // which would make every API page look changed, and it helps nobody find anything.
                if (!element.TextContent.TrimStart().StartsWith("Defined in:", StringComparison.Ordinal)
                    && Inline(element) is { Length: > 0 } text)
                    yield return text;
                break;
            case "pre":
                yield return Code(element);
                break;
            case "ul" or "ol":
                yield return List(element);
                break;
            case "table":
                yield return Table(element);
                break;
            case "blockquote":
                yield return string.Join("\n>\n", Children(element).Select(block => "> " + block.Replace("\n", "\n> ")));
                break;
            case "hr":
                break;
            case "div" or "section" or "article" or "details":
                foreach (var block in Container(element))
                    yield return block;
                break;
            default:
                if (Inline(element) is { Length: > 0 } other)
                    yield return other;
                break;
        }
    }

    public static string Inline(INode node) => Inline(node.ChildNodes);

    private static string Inline(IEnumerable<INode> nodes)
    {
        var builder = new StringBuilder();
        foreach (var node in nodes)
            AppendInline(node, builder);
        return Collapse(builder);
    }

    private static IEnumerable<string> Children(IElement element)
    {
        // Text directly inside a container, between its block elements, is a block of its own.
        var loose = new StringBuilder();
        foreach (var node in element.ChildNodes)
        {
            if (node is IElement child && IsBlock(child))
            {
                if (Collapse(loose) is { Length: > 0 } before)
                    yield return before;
                loose.Clear();
                foreach (var block in Blocks(child))
                    yield return block;
            }
            else
            {
                AppendInline(node, loose);
            }
        }
        if (Collapse(loose) is { Length: > 0 } last)
            yield return last;
    }

    private static IEnumerable<string> Container(IElement element)
    {
        // A code group shows its blocks as tabs; keep each tab's label above its block.
        if (element.ClassList.Contains("vp-code-group"))
        {
            var labels = element.QuerySelectorAll(".tabs label").Select(l => l.TextContent.Trim()).ToList();
            var codes = element.QuerySelectorAll("pre").ToList();
            for (var i = 0; i < codes.Count; i++)
            {
                if (i < labels.Count)
                    yield return $"{labels[i]}:";
                yield return Code(codes[i]);
            }
            yield break;
        }

        foreach (var block in Children(element))
            yield return block;
    }

    private static bool IsBlock(IElement element) => element.LocalName is
        "p" or "pre" or "ul" or "ol" or "table" or "blockquote" or "div" or "section" or "article"
        or "details" or "summary" or "hr" or "h1" or "h2" or "h3" or "h4" or "h5" or "h6";

    private static bool IsNoise(IElement element) =>
        element.LocalName is "script" or "style" or "button" or "svg" or "input"
        || element.ClassList.Contains("header-anchor")
        || element.ClassList.Contains("line-numbers-wrapper")
        || (element.LocalName == "span" && element.ClassList.Contains("lang"));

    private static void AppendInline(INode node, StringBuilder builder)
    {
        switch (node)
        {
            case IText text:
                // VitePress puts zero-width spaces in its anchors.
                builder.Append(text.Data.Replace("​", ""));
                break;
            case IElement element when IsNoise(element):
                break;
            case IElement { LocalName: "code" } code:
                builder.Append('`').Append(code.TextContent).Append('`');
                break;
            case IElement { LocalName: "br" }:
                builder.Append(' ');
                break;
            case IHtmlImageElement image:
                builder.Append(image.AlternativeText);
                break;
            case IElement { LocalName: "strong" or "b" } strong:
                if (Inline(strong) is { Length: > 0 } bold)
                    builder.Append("**").Append(bold).Append("**");
                break;
            case IHtmlAnchorElement anchor:
                var label = Inline(anchor);
                // A link to a commit changes with every publish (see "Defined in" above).
                if (label.Length == 0 || anchor.Href is not { Length: > 0 } href || CommitLink().IsMatch(href))
                    builder.Append(label);
                else
                    builder.Append('[').Append(label).Append("](").Append(href).Append(')');
                break;
            default:
                foreach (var child in node.ChildNodes)
                    AppendInline(child, builder);
                // The two halves of the home page heading are only apart on screen.
                if (node is IElement { ClassName: not null } part && part.ClassList.Contains("name"))
                    builder.Append(' ');
                break;
        }
    }

    private static string Code(IElement pre)
    {
        var language = pre.Closest("div[class*='language-']")?.ClassList
            .FirstOrDefault(c => c.StartsWith("language-", StringComparison.Ordinal))?["language-".Length..] ?? "";
        var code = (pre.QuerySelector("code") ?? pre).TextContent.TrimEnd();
        var fence = code.Contains("```", StringComparison.Ordinal) ? "````" : "```";
        return $"{fence}{language}\n{code}\n{fence}";
    }

    private static string List(IElement list)
    {
        var lines = new List<string>();
        var number = 1;
        foreach (var item in list.Children.Where(c => c.LocalName == "li"))
        {
            var marker = list.LocalName == "ol" ? $"{number++}. " : "- ";
            var indent = new string(' ', marker.Length);
            lines.AddRange(Children(item).Select((block, i) =>
                (i == 0 ? marker : indent) + block.Replace("\n", "\n" + indent)));
        }
        return string.Join('\n', lines);
    }

    private static string Table(IElement table)
    {
        var rows = table.QuerySelectorAll("tr")
            .Select(row => row.Children
                .Where(cell => cell.LocalName is "td" or "th")
                .Select(cell => Inline(cell).Replace("|", "\\|"))
                .ToList())
            .Where(cells => cells.Count > 0)
            .ToList();
        if (rows.Count == 0)
            return "";

        var lines = rows.Select(cells => "| " + string.Join(" | ", cells) + " |").ToList();
        lines.Insert(1, "|" + string.Concat(Enumerable.Repeat(" --- |", rows[0].Count)));
        return string.Join('\n', lines);
    }

    private static string Collapse(StringBuilder text) => Whitespace().Replace(text.ToString(), " ").Trim();

    [GeneratedRegex(@"\s+")]
    private static partial Regex Whitespace();

    [GeneratedRegex("^https://github\\.com/[^/]+/[^/]+/(blob|tree)/[0-9a-f]{40}/")]
    private static partial Regex CommitLink();
}
