namespace BreezeDocs.Server.Ingestion;

public record Chunk(string HeadingPath, string? Anchor, string Content)
{
    /// <summary>What gets embedded: the headings say what a short passage is about.</summary>
    public string EmbeddingText => $"{HeadingPath}\n\n{Content}";
}

/// <summary>
/// Splits a page along its headings. A heading with everything below it stays together when it
/// fits, so a method keeps its parameters, return value and remarks. Otherwise its own text is
/// one chunk (or more) and its subheadings are split in the same way.
/// </summary>
public static class Chunker
{
    /// <summary>About 1,000 tokens. Only a single very long line can exceed it.</summary>
    public const int MaxLength = 4000;
    private const int MinLength = 300;

    public static IReadOnlyList<Chunk> Split(ExtractedPage page)
    {
        // A list of links to other pages looks relevant to a search, but answers nothing. It is
        // still part of the page that read_page returns.
        var sections = page.Sections.Where(s => s.Heading != "See also").ToList();
        var chunks = new List<Chunk>();
        for (var i = 0; i < sections.Count; i = SubtreeEnd(sections, i))
            Add(sections, i, sections[i].Heading == page.Title ? "" : page.Title, chunks);
        return chunks;
    }

    private static void Add(IReadOnlyList<DocSection> sections, int index, string parentPath, List<Chunk> chunks)
    {
        var section = sections[index];
        var path = parentPath.Length == 0 ? section.Heading : $"{parentPath} > {section.Heading}";
        var end = SubtreeEnd(sections, index);

        var subtree = string.Join("\n\n", section.Blocks.Concat(
            sections.Skip(index + 1).Take(end - index - 1).SelectMany(PageExtractor.Render)));
        if (subtree.Length <= MaxLength)
        {
            if (subtree.Length > 0)
                chunks.Add(new Chunk(path, section.Anchor, subtree));
            return;
        }

        var own = Pack(section.Blocks).ToList();
        var rest = new List<Chunk>();
        for (var child = index + 1; child < end; child = SubtreeEnd(sections, child))
        {
            // A heading with a line or two below it, such as one parameter of a long method,
            // says little alone. It joins the text of the heading above it.
            var text = string.Join("\n\n", sections.Skip(child)
                .Take(SubtreeEnd(sections, child) - child).SelectMany(PageExtractor.Render));
            if (text.Length < MinLength && own.Count > 0 && own[^1].Length + 2 + text.Length <= MaxLength)
                own[^1] = $"{own[^1]}\n\n{text}";
            else
                Add(sections, child, path, rest);
        }
        chunks.AddRange(own.Select(text => new Chunk(path, section.Anchor, text)));
        chunks.AddRange(rest);
    }

    private static int SubtreeEnd(IReadOnlyList<DocSection> sections, int index)
    {
        var end = index + 1;
        while (end < sections.Count && sections[end].Level > sections[index].Level)
            end++;
        return end;
    }

    /// <summary>Fills chunks with whole blocks, splitting only a block that can't fit in one.</summary>
    private static IEnumerable<string> Pack(IEnumerable<string> blocks)
    {
        var current = "";
        foreach (var block in blocks.SelectMany(SplitBlock))
        {
            if (current.Length > 0 && current.Length + 2 + block.Length > MaxLength)
            {
                yield return current;
                current = "";
            }
            current = current.Length == 0 ? block : $"{current}\n\n{block}";
        }
        if (current.Length > 0)
            yield return current;
    }

    private static IEnumerable<string> SplitBlock(string block)
    {
        if (block.Length <= MaxLength)
        {
            yield return block;
            yield break;
        }

        var lines = block.Split('\n');
        // Each part of a code block is fenced again, so that it still reads as code.
        var (open, close) = ("", "");
        if (lines[0].StartsWith("```", StringComparison.Ordinal))
        {
            (open, close) = (lines[0] + "\n", "\n" + lines[^1]);
            lines = lines[1..^1];
        }

        var part = "";
        foreach (var line in lines)
        {
            if (part.Length > 0 && open.Length + part.Length + 1 + line.Length + close.Length > MaxLength)
            {
                yield return open + part + close;
                part = "";
            }
            part = part.Length == 0 ? line : $"{part}\n{line}";
        }
        yield return open + part + close;
    }
}
