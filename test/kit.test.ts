import { test } from "node:test";
import assert from "node:assert/strict";
import { BASE, pageKit, RECIPES } from "../mcp/kit.ts";
import { checkResources } from "../mcp/resources.ts";

const snippets = { base: BASE, ...Object.fromEntries(Object.entries(RECIPES).map(([name, r]) => [name, r.html])) };

test("without recipes: the base page and every recipe with its one-liner", () => {
  const kit = pageKit();
  assert.ok("text" in kit);
  assert.ok(kit.text.includes(BASE));
  for (const [name, r] of Object.entries(RECIPES)) assert.ok(kit.text.includes(`- ${name}: ${r.description}`), name);
  assert.deepEqual(pageKit([]), kit);
});

test("with recipes: only those snippets, each once", () => {
  const kit = pageKit(["chart", "cards", "chart"]);
  assert.ok("text" in kit);
  assert.ok(kit.text.startsWith(`<!-- chart: ${RECIPES.chart.description} -->\n${RECIPES.chart.html}`));
  assert.ok(kit.text.includes(RECIPES.cards.html));
  assert.equal(kit.text.split("chart.umd.min.js").length, 2);
  assert.ok(!kit.text.includes("<!doctype html>"));
});

test("unknown recipes: an error that names them and lists the available ones", () => {
  assert.deepEqual(pageKit(["cards", "slides", "graph"]), {
    error: `Unknown recipes: slides, graph. Available: ${Object.keys(RECIPES).join(", ")}.`,
  });
  // Not inherited object keys either.
  assert.match((pageKit(["constructor"]) as { error: string }).error, /^Unknown recipe: constructor\./);
});

const VOID = new Set(["meta", "link", "br", "hr", "img", "input", "col", "source", "wbr"]);

test("every snippet is well-formed: tags balance and inline scripts parse", () => {
  for (const [name, html] of Object.entries(snippets)) {
    // Script and style bodies are not markup.
    const markup = html.replace(/<(script|style)\b([^>]*)>[^]*?<\/\1>/g, "<$1$2></$1>").replace(/<!--[^]*?-->/g, "");
    const open: string[] = [];
    for (const [, close, tag] of markup.matchAll(/<(\/?)([a-z][a-z0-9-]*)\b[^>]*>/gi)) {
      const t = tag.toLowerCase();
      if (VOID.has(t)) continue;
      if (!close) open.push(t);
      else assert.equal(open.pop(), t, `${name}: </${t}> closes the wrong element`);
    }
    assert.deepEqual(open, [], `${name}: unclosed elements`);

    for (const [, attrs, body] of html.matchAll(/<script\b([^>]*)>([^]*?)<\/script>/g)) {
      if (/\bsrc=/.test(attrs)) {
        assert.equal(body.trim(), "", `${name}: a script with src has no body`);
        continue;
      }
      // Module scripts: drop the imports, allow top-level await.
      const code = attrs.includes('type="module"') ? body.replace(/^\s*import\b.*$/gm, "") : body;
      const AsyncFunction = (async () => {}).constructor as FunctionConstructor;
      assert.doesNotThrow(() => new AsyncFunction(code), `${name}: inline script does not parse`);
    }
  }
});

test("every external URL is on a host the viewer allows and pinned to an exact version", async () => {
  const requested: string[] = [];
  const fake = (async (url: string | URL | Request) => {
    requested.push(String(url));
    return new Response(null, { status: 405 }); // no verdict, so the real check below is not skipped as already known
  }) as typeof fetch;
  for (const [name, html] of Object.entries(snippets)) {
    assert.deepEqual(await checkResources(html, fake), [], name);
  }
  const cdn = requested.filter((url) => !url.startsWith("https://fonts.googleapis.com/"));
  assert.ok(cdn.length >= 7, "the kit loads its libraries from CDNs");
  for (const url of cdn) assert.match(url, /@\d+\.\d+\.\d+\/|\/\d+\.\d+\.\d+\//, `${url} is not pinned`);
});

// The real CDNs, when reachable: every pinned file exists.
const online = await fetch("https://cdn.jsdelivr.net/npm/basecoat-css@1.3.0/package.json", { method: "HEAD", signal: AbortSignal.timeout(3000) })
  .then((r) => r.ok)
  .catch(() => false);

test("every pinned CDN file exists", { skip: online ? false : "offline" }, async () => {
  for (const [name, html] of Object.entries(snippets)) assert.deepEqual(await checkResources(html), [], name);
});
