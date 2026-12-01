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
        you remember. Start with search_docs, then call read_page for the full text of a page.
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
    [Description("Returns a whole page of the Breeze 3 docs as Markdown. Long pages come in parts.")]
    public async Task<string> ReadPage(
        [Description("The path from search_docs or list_pages, e.g. guide/querying.")] string path,
        [Description("Which part of a long page to return, starting at 1.")] int part = 1,
        CancellationToken cancellationToken = default)
    {
        const int partLength = 40_000;

        var wanted = path.Trim().Trim('/');
        wanted = wanted == HomePath ? "" : wanted;
        var withSlash = wanted + "/";
        var page = await db.DocPages.AsNoTracking()
            .FirstOrDefaultAsync(p => p.Path == wanted || p.Path == withSlash, cancellationToken)
            ?? throw new McpException($"There is no page '{path}'. Use a path from search_docs or list_pages.");

        var parts = Math.Max(1, (page.Markdown.Length + partLength - 1) / partLength);
        if (part < 1 || part > parts)
            throw new McpException($"'{path}' has {parts} part(s).");

        var start = (part - 1) * partLength;
        var body = page.Markdown.Substring(start, Math.Min(partLength, page.Markdown.Length - start));
        var more = part < parts ? $"\n\n(Part {part} of {parts}. Call read_page with part {part + 1} for more.)" : "";
        return $"URL: {page.Url}\n\n{body}{more}";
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
