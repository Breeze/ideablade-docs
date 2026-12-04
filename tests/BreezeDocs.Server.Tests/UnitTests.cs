using System.Net;
using BreezeDocs.Server.Auth;
using BreezeDocs.Server.Ingestion;
using BreezeDocs.Server.Mcp;
using Xunit;

namespace BreezeDocs.Server.Tests;

public class ExtractionTests
{
    private static readonly Uri Url = new("https://docs.test/breeze/api/classes/Thing");

    private static ExtractedPage Extract(string body) => PageExtractor.Extract(
        PageExtractor.Parse($"<html><head></head><body><main><div class=\"vp-doc\"><div>{body}</div></div></main></body></html>", Url),
        Url, "api/classes/Thing")!;

    [Fact]
    public void The_commit_a_page_was_built_from_does_not_change_its_hash()
    {
        static string Body(char commit, int line) =>
            $"""
            <h1>Thing</h1>
            <p>Defined in: <a href="https://github.com/Breeze/x/blob/{new string(commit, 40)}/src/a.ts#L{line}">src/a.ts:{line}</a></p>
            <p>See <a href="https://github.com/Breeze/x/blob/{new string(commit, 40)}/src/b.ts">the source</a>.</p>
            """;

        var page = Extract(Body('a', 1));
        Assert.Equal(page.ContentHash, Extract(Body('b', 2)).ContentHash);
        Assert.Equal("# Thing\n\nSee the source.", page.Markdown);
    }

    [Fact]
    public void Code_lists_tables_and_links_become_Markdown()
    {
        var page = Extract(
            """
            <h1 id="thing">Thing <a class="header-anchor" href="#thing">&#8203;</a></h1>
            <div class="language-ts"><button class="copy"></button><span class="lang">ts</span><pre><code><span class="line">const a = 1;</span>
            <span class="line">  a &lt; 2;</span></code></pre></div>
            <ul><li>One<ul><li>Inner</li></ul></li><li><a href="./Other">Other</a></li></ul>
            <table><tr><th>A</th></tr><tr><td><code>x | y</code></td></tr></table>
            """);

        Assert.Equal("Thing", page.Title);
        Assert.Contains("```ts\nconst a = 1;\n  a < 2;\n```", page.Markdown);
        Assert.Contains("- One\n  - Inner\n- [Other](https://docs.test/breeze/api/classes/Other)", page.Markdown);
        Assert.Contains("| A |\n| --- |\n| `x \\| y` |", page.Markdown);
    }

    [Fact]
    public void Text_is_not_escaped_except_where_it_would_break_a_table()
    {
        var page = Extract(
            """
            <h1>Thing</h1>
            <p>Returns Promise&lt;T[]&gt; for my_property_name * 2.</p>
            <table><thead><tr><th>A</th></tr></thead><tbody><tr><td>string | null</td></tr></tbody></table>
            """);

        Assert.Contains("Returns Promise<T[]> for my_property_name * 2.", page.Markdown);
        Assert.Contains("| string \\| null |", page.Markdown);
    }

    [Fact]
    public void A_link_within_the_page_gets_the_address_of_the_page() =>
        Assert.Contains($"[Below]({Url}#below)", Extract("<h1>Thing</h1><p><a href=\"#below\">Below</a></p>").Markdown);

    [Fact]
    public void What_is_only_there_for_show_is_left_out()
    {
        var page = Extract(
            """
            <h1><s>Interface: Thing</s></h1><p>One.</p><hr><p>Two.</p>
            <div class="language-"><pre><code>plain</code></pre></div>
            """);

        Assert.Equal("Interface: Thing", page.Title);
        Assert.Equal("# Interface: Thing\n\nOne.\n\nTwo.\n\n```\nplain\n```", page.Markdown);
    }

    [Fact]
    public void A_code_group_keeps_the_labels_of_its_tabs()
    {
        var page = Extract(
            """
            <h1>Thing</h1>
            <div class="vp-code-group"><div class="tabs"><input type="radio"><label>npm</label><input type="radio"><label>yarn</label></div>
            <div class="blocks"><div class="language-sh"><pre><code>npm i</code></pre></div><div class="language-sh"><pre><code>yarn add</code></pre></div></div></div>
            """);

        Assert.Equal("# Thing\n\nnpm:\n\n```sh\nnpm i\n```\n\nyarn:\n\n```sh\nyarn add\n```", page.Markdown);
    }

    [Fact]
    public void A_long_page_is_split_by_heading_and_loses_nothing()
    {
        var code = string.Join('\n', Enumerable.Range(0, 600).Select(i => $"line {i};"));
        var chunks = Chunker.Split(Extract(
            $"""
            <h1>Thing</h1><p>Intro.</p>
            <h2 id="methods">Methods</h2>
            <h3 id="run">run()</h3><p>{new string('r', 2500)}</p><h4>Returns</h4><p>Nothing.</p>
            <h3 id="stop">stop()</h3><div class="language-ts"><pre><code>{code}</code></pre></div>
            """));

        Assert.All(chunks, chunk => Assert.InRange(chunk.Content.Length, 1, Chunker.MaxLength));
        var run = Assert.Single(chunks, c => c.Anchor == "run");
        Assert.Equal("Thing > Methods > run()", run.HeadingPath);
        Assert.Contains("#### Returns\n\nNothing.", run.Content);

        var stop = chunks.Where(c => c.Anchor == "stop").ToList();
        Assert.True(stop.Count > 1);
        Assert.All(stop, c => Assert.True(c.Content.StartsWith("```ts\n") && c.Content.EndsWith("\n```")));
        Assert.Equal(code, string.Join('\n', stop.Select(c => c.Content["```ts\n".Length..^"\n```".Length])));
    }

    [Theory]
    [InlineData("https://docs.test/breeze", "https://docs.test/breeze/")]
    [InlineData("https://docs.test/breeze/index.html", "https://docs.test/breeze/")]
    [InlineData("https://docs.test/breeze/guide/one.html?x=1#y", "https://docs.test/breeze/guide/one")]
    [InlineData("https://docs.test/breeze/logo.png", null)]
    [InlineData("https://docs.test/breeze-server/", null)]
    [InlineData("https://docs.test/breeze/../secret", null)]
    [InlineData("https://elsewhere.test/breeze/", null)]
    [InlineData("http://docs.test/breeze/", null)]
    public void The_crawler_stays_on_the_site(string link, string? expected) =>
        Assert.Equal(expected, SiteCrawler.Normalize(new Uri(link), new Uri("https://docs.test/breeze/"))?.AbsoluteUri);
}

public class ClientSecurityTests
{
    [Theory]
    [InlineData("8.8.8.8", true)]
    [InlineData("2606:4700::1111", true)]
    [InlineData("127.0.0.1", false)]
    [InlineData("10.1.2.3", false)]
    [InlineData("172.31.0.1", false)]
    [InlineData("192.168.1.1", false)]
    [InlineData("100.64.0.1", false)]
    [InlineData("169.254.169.254", false)]
    [InlineData("0.0.0.0", false)]
    [InlineData("255.255.255.255", false)]
    [InlineData("::1", false)]
    [InlineData("::", false)]
    [InlineData("fe80::1", false)]
    [InlineData("fd00:ec2::254", false)]
    [InlineData("::ffff:127.0.0.1", false)]
    [InlineData("64:ff9b::7f00:1", false)]
    [InlineData("2002:7f00:1::", false)]
    public void Only_public_addresses_are_fetched(string address, bool expected) =>
        Assert.Equal(expected, PublicHttpHandler.IsPublic(IPAddress.Parse(address)));

    [Theory]
    [InlineData("https://claude.ai/oauth/claude-code-client-metadata", true)]
    [InlineData("http://claude.ai/client", false)]
    [InlineData("https://claude.ai", false)]
    [InlineData("https://claude.ai/", false)]
    [InlineData("https://claude.ai:8443/client", false)]
    [InlineData("https://user@claude.ai/client", false)]
    [InlineData("https://claude.ai/client#part", false)]
    [InlineData("https://claude.ai/a/../client", false)]
    [InlineData("breeze-docs-admin", false)]
    [InlineData(null, false)]
    public void Only_clean_https_addresses_are_metadata_documents(string? clientId, bool expected) =>
        Assert.Equal(expected, ClientMetadataDocuments.IsDocumentUrl(clientId));

    [Theory]
    [InlineData("https://claude.ai/api/mcp/auth_callback", true)]
    [InlineData("http://localhost/callback", true)]
    [InlineData("http://127.0.0.1:1234/callback", true)]
    [InlineData("http://example.com/callback", false)]
    [InlineData("http://localhost.example.com/callback", false)]
    [InlineData("javascript:alert(1)", false)]
    [InlineData("custom-app://callback", false)]
    [InlineData("https://example.com/#part", false)]
    [InlineData("/callback", false)]
    public void Redirects_go_to_https_or_this_machine(string uri, bool expected) =>
        Assert.Equal(expected, McpClients.ParseRedirectUris([uri]) is not null);
}

public class SectionTests
{
    private const string Page =
        """
        # Class: EntityManager

        ## Methods

        ### saveChanges()

        Saves changes.

        #### Parameters

        ##### entities?

        ```ts
        # not a heading
        ```

        ### saveChangesValidateOnClient()

        #### Parameters

        ## See also
        """;

    [Theory]
    [InlineData("saveChanges()", "savechanges")]
    [InlineData("Class: EntityManager", "class-entitymanager")]
    [InlineData("entities?", "entities")]
    [InlineData("Type Parameters", "type-parameters")]
    [InlineData("2.x and 1.x", "_2-x-and-1-x")]
    [InlineData("`HasEntityGraph`", "hasentitygraph")]
    public void Anchors_are_made_as_VitePress_makes_them(string heading, string anchor) =>
        Assert.Equal(anchor, DocSections.Headings($"## {heading}")[0].Anchor);

    [Fact]
    public void Repeated_headings_get_numbered_anchors_and_code_is_skipped()
    {
        var anchors = DocSections.Headings(Page.ReplaceLineEndings("\n")).Select(h => h.Anchor);
        Assert.Equal(
            ["class-entitymanager", "methods", "savechanges", "parameters", "entities",
             "savechangesvalidateonclient", "parameters-1", "see-also"],
            anchors);
    }

    [Theory]
    [InlineData("savechanges")]
    [InlineData("#savechanges")]
    [InlineData("https://docs.test/api/classes/EntityManager#savechanges")]
    [InlineData("saveChanges()")]
    [InlineData("SAVECHANGES")]
    public void A_section_runs_to_the_next_heading_of_its_level(string name)
    {
        var section = DocSections.Find(Page.ReplaceLineEndings("\n"), name);
        Assert.NotNull(section);
        Assert.Equal("savechanges", section.Heading.Anchor);
        Assert.StartsWith("### saveChanges()", section.Text);
        Assert.EndsWith("```", section.Text);
        Assert.DoesNotContain("saveChangesValidateOnClient", section.Text);
    }

    [Fact]
    public void A_numbered_anchor_finds_the_later_heading() =>
        Assert.Equal("#### Parameters", DocSections.Find(Page.ReplaceLineEndings("\n"), "parameters-1")?.Text);

    [Fact]
    public void An_unknown_section_is_null() => Assert.Null(DocSections.Find(Page, "nothing"));
}
