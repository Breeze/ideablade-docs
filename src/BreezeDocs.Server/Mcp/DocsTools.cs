using System.ComponentModel;
using System.Text;
using BreezeDocs.Server.Data;
using BreezeDocs.Server.Search;
using Microsoft.EntityFrameworkCore;
using ModelContextProtocol;
using ModelContextProtocol.Server;

namespace BreezeDocs.Server.Mcp;

/// <summary>
/// The tools return Markdown, not JSON: it is what a model reads best, and JSON would escape
/// every quote in the code samples.
/// </summary>
[McpServerToolType]
public class DocsTools(DocsSearch search, DocsDbContext db)
{
    public const string Instructions =
        """
        Documentation of Breeze 3 (the npm package breeze-client, version 3), a data management
        library for JavaScript and TypeScript clients: the guides and the complete API reference.
        Breeze 3 differs from Breeze 2.x and 1.x, so check these docs rather than relying on what
        you remember. Start with search_docs, then call read_page for the full text of a page, or of
        just the section a passage came from.
        """;

    private const string HomePath = "home";

    [McpServerTool(Name = "search_docs", Title = "Search the Breeze 3 docs", ReadOnly = true, OpenWorld = false)]
    [Description("Searches the Breeze 3 guides and API reference. Returns the best matching passages, "
        + "each with the path to pass to read_page. Works for questions and for exact API names.")]
    public async Task<string> SearchDocs(
        [Description("A question, or an API name such as EntityManager.saveChanges.")] string query,
        [Description("Optional. Search only this section: guide, query, metadata, server or api.")] string? section = null,
        [Description("How many passages to return, 1 to 20.")] int limit = 6,
        CancellationToken cancellationToken = default)
    {
        if (string.IsNullOrWhiteSpace(query))
            throw new McpException("query is empty.");

        var result = await search.SearchAsync(query, section, limit, cancellationToken);
        var text = new StringBuilder();
        if (result.Warning is not null)
            text.Append("Note: ").Append(result.Warning).Append("\n\n");
        if (result.Hits.Count == 0)
            text.Append("Nothing found. Try other words, or leave out the section.");
        foreach (var hit in result.Hits)
        {
            text.Append("## ").Append(hit.HeadingPath)
                .Append("\nPath: ").Append(DisplayPath(hit.Path))
                .Append("\nURL: ").Append(hit.Url)
                .Append("\n\n").Append(hit.Content).Append("\n\n---\n\n");
        }
        return text.ToString();
    }

    [McpServerTool(Name = "read_page", Title = "Read a Breeze 3 docs page", ReadOnly = true, OpenWorld = false)]
    [Description("Returns a page of the Breeze 3 docs as Markdown, or one section of it. Long pages come in parts. "
        + "For one method or topic, ask for its section: API pages are long, and a section is much shorter.")]
    public async Task<string> ReadPage(
        [Description("The path from search_docs or list_pages, e.g. guide/querying.")] string path,
        [Description("Optional. Only this section: the anchor after # in a search_docs URL (e.g. savechanges), "
            + "or a heading (e.g. saveChanges()). Without it, the whole page.")] string? section = null,
        [Description("Which part of a long page or section to return, starting at 1.")] int part = 1,
        CancellationToken cancellationToken = default)
    {
        const int partLength = 40_000;

        // A path straight from a URL, such as api/classes/EntityManager#savechanges, names a section too.
        var hash = path.IndexOf('#');
        var anchor = hash >= 0 ? path[(hash + 1)..] : null;
        var wanted = (hash >= 0 ? path[..hash] : path).Trim().Trim('/');
        wanted = wanted == HomePath ? "" : wanted;
        var withSlash = wanted + "/";
        var page = await db.DocPages.AsNoTracking()
            .FirstOrDefaultAsync(p => p.Path == wanted || p.Path == withSlash, cancellationToken)
            ?? throw new McpException($"There is no page '{path}'. Use a path from search_docs or list_pages.");

        var url = page.Url;
        var markdown = page.Markdown;
        var sectionName = string.IsNullOrWhiteSpace(section) ? anchor?.Trim() : section.Trim();
        if (!string.IsNullOrEmpty(sectionName))
        {
            var found = DocSections.Find(page.Markdown, sectionName);
            if (found is null)
            {
                var contents = DocSections.Headings(page.Markdown)
                    .Where(h => h.Level is 2 or 3)
                    .Select(h => $"{new string(' ', 2 * (h.Level - 2))}- {h.Text} ({h.Anchor})");
                throw new McpException(
                    $"'{DisplayPath(wanted)}' has no section '{sectionName}'. Its sections:\n{string.Join('\n', contents)}");
            }
            url = $"{page.Url}#{found.Heading.Anchor}";
            markdown = found.Text;
        }

        var parts = Math.Max(1, (markdown.Length + partLength - 1) / partLength);
        if (part < 1 || part > parts)
            throw new McpException($"'{path}' has {parts} part(s).");

        var start = (part - 1) * partLength;
        var body = markdown.Substring(start, Math.Min(partLength, markdown.Length - start));
        var more = part < parts ? $"\n\n(Part {part} of {parts}. Call read_page with part {part + 1} for more.)" : "";
        return $"URL: {url}\n\n{body}{more}";
    }

    [McpServerTool(Name = "list_pages", Title = "List the Breeze 3 docs pages", ReadOnly = true, OpenWorld = false)]
    [Description("Lists the pages of the Breeze 3 docs with their paths. To find something, use search_docs.")]
    public async Task<string> ListPages(
        [Description("Optional. List only this section: guide, query, metadata, server or api.")] string? section = null,
        CancellationToken cancellationToken = default)
    {
        var pages = await db.DocPages.AsNoTracking()
            .Where(p => string.IsNullOrEmpty(section) || p.Section == section)
            .OrderBy(p => p.Path)
            .Select(p => new { p.Path, p.Title })
            .ToListAsync(cancellationToken);
        return pages.Count == 0
            ? "No pages found."
            : string.Join('\n', pages.Select(p => $"- {DisplayPath(p.Path)}: {p.Title}"));
    }

    private static string DisplayPath(string path) => path.Length == 0 ? HomePath : path;
}
