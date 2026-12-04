// The few pages the server renders itself: sign-in, consent, sign-out and errors. The same look as
// the .NET server's Razor layout.

const style = `
  :root { color-scheme: light dark; font-family: system-ui, sans-serif; line-height: 1.5; }
  body { margin: 0; min-height: 100vh; display: grid; place-items: center; }
  main { width: min(26rem, 90vw); padding: 2rem 0; }
  h1 { font-size: 1.4rem; }
  label { display: block; margin-top: 1rem; }
  input:not([type=hidden]) { box-sizing: border-box; width: 100%; padding: .5rem; font: inherit; }
  button { margin: 1.5rem .5rem 0 0; padding: .5rem 1.25rem; font: inherit; cursor: pointer; }
  code { overflow-wrap: anywhere; }
  .error { color: light-dark(#b00020, #ff8a8a); }
  .warning { border-left: 4px solid #d98e00; padding-left: .75rem; }`;

/** A whole page. The body must already be escaped. */
export function page(title: string, body: string): string {
  return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title} - IdeaBlade docs</title>
<style>${style}</style>
</head>
<body>
<main>${body}</main>
</body>
</html>`;
}
