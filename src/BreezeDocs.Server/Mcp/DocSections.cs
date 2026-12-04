using System.Text;
using System.Text.RegularExpressions;

namespace BreezeDocs.Server.Mcp;

/// <summary>
/// One section of a stored page, for read_page: a heading and everything under it, up to the
/// next heading of the same or a higher level. A section is named by its anchor on the site (the
/// part after # in a search result's URL) or by its heading's text.
/// </summary>
/// <remarks>
/// Pages are stored as Markdown without heading ids, so anchors are rebuilt from the headings the
/// way VitePress makes them. Checked against all 5,853 anchors on the site (2026-12-04),
/// duplicates (parameters, parameters-1, ...) included. The Node server does the same.
/// </remarks>
public static partial class DocSections
{
    public record Heading(int Level, string Text, string Anchor, int Start);

    public record Section(Heading Heading, string Text);

    /// <summary>VitePress's slugify (@mdit-vue/shared), applied to a heading's plain text.</summary>
    public static string Slugify(string text)
    {
        var slug = text.Normalize(NormalizationForm.FormKD);
        slug = Combining().Replace(slug, "");
        slug = Control().Replace(slug, "");
        slug = Special().Replace(slug, "-");
        slug = Dashes().Replace(slug, "-");
        slug = slug.Trim('-');
        slug = LeadingDigit().Replace(slug, "_$1");
        return slug.ToLowerInvariant();
    }

    /// <summary>The page's headings in order, outside code blocks, each with its anchor.</summary>
    public static IReadOnlyList<Heading> Headings(string markdown)
    {
        var result = new List<Heading>();
        var seen = new Dictionary<string, int>();
        var fenced = false;
        var offset = 0;
        foreach (var line in markdown.Split('\n'))
        {
            if (Fence().IsMatch(line))
                fenced = !fenced;
            var match = fenced ? null : HeadingLine().Match(line);
            if (match is { Success: true })
            {
                var text = Plain(match.Groups[2].Value.Trim());
                var slug = Slugify(text);
                var count = seen.GetValueOrDefault(slug);
                seen[slug] = count + 1;
                result.Add(new Heading(match.Groups[1].Length, text, count == 0 ? slug : $"{slug}-{count}", offset));
            }
            offset += line.Length + 1;
        }
        return result;
    }

    /// <summary>
    /// The section named by an anchor (with or without #) or a heading's text: anchors exactly
    /// first, then headings without regard to case or a trailing "()". Null if none matches.
    /// </summary>
    public static Section? Find(string markdown, string name)
    {
        var all = Headings(markdown);
        var wanted = name.Trim();
        wanted = wanted[(wanted.LastIndexOf('#') + 1)..];
        static string Loose(string text) =>
            (text.EndsWith("()", StringComparison.Ordinal) ? text[..^2] : text).Trim().ToLowerInvariant();

        var index = IndexOf(all, h => h.Anchor == wanted.ToLowerInvariant());
        if (index < 0)
            index = IndexOf(all, h => Loose(h.Text) == Loose(wanted));
        if (index < 0)
            return null;

        var heading = all[index];
        var next = all.Skip(index + 1).FirstOrDefault(h => h.Level <= heading.Level);
        var end = next?.Start ?? markdown.Length;
        return new Section(heading, markdown[heading.Start..end].TrimEnd());
    }

    private static int IndexOf(IReadOnlyList<Heading> headings, Func<Heading, bool> match)
    {
        for (var i = 0; i < headings.Count; i++)
            if (match(headings[i]))
                return i;
        return -1;
    }

    /// <summary>A heading's text as the site shows it: no link targets, escapes, code marks or emphasis.</summary>
    private static string Plain(string heading) =>
        Emphasis().Replace(Escape().Replace(Link().Replace(heading, "$1"), "$1"), "");

    [GeneratedRegex(@"[̀-ͯ]")]
    private static partial Regex Combining();

    [GeneratedRegex(@"[\u0000-\u001f]")]
    private static partial Regex Control();

    [GeneratedRegex(@"[\s~`!@#$%^&*()\-_+=\[\]{}|\\;:""'“”‘’<>,.?/]+")]
    private static partial Regex Special();

    [GeneratedRegex("-{2,}")]
    private static partial Regex Dashes();

    [GeneratedRegex(@"^(\d)")]
    private static partial Regex LeadingDigit();

    [GeneratedRegex(@"^\s*(```|~~~)")]
    private static partial Regex Fence();

    [GeneratedRegex(@"^(#{1,6}) (.+)$")]
    private static partial Regex HeadingLine();

    [GeneratedRegex(@"\[([^\]]*)\]\([^)]*\)")]
    private static partial Regex Link();

    [GeneratedRegex(@"\\(.)")]
    private static partial Regex Escape();

    [GeneratedRegex("[`*]")]
    private static partial Regex Emphasis();
}
