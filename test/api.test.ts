import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Bus, createRawApp, createViewerApp } from "../src/app.ts";
import { isLoopback, parseOrigins, type Config } from "../src/config.ts";
import { Presence } from "../src/presence.ts";
import { fileBlobs, openSql } from "../src/storage-node.ts";
import { Store } from "../src/store.ts";

const FRAME_TAG = '<script src="/_wa/frame.js"></script>';

function setup(overrides: Partial<Config> = {}, presence = new Presence()) {
  const dataDir = mkdtempSync(join(tmpdir(), "artefacts-test-"));
  const cfg: Config = { host: "127.0.0.1", viewerPort: 4400, rawPort: 4401, dataDir, frameAncestors: [], ...overrides };
  const store = new Store(openSql(dataDir), fileBlobs(dataDir));
  const bus = new Bus();
  const viewer = createViewerApp(cfg, store, bus, presence);
  const raw = createRawApp(cfg, store);
  const call = async (path: string, init: RequestInit & { json?: unknown } = {}): Promise<Response> => {
    const headers = new Headers(init.headers);
    if (!headers.has("host")) headers.set("host", "127.0.0.1:4400");
    if (init.json !== undefined) headers.set("content-type", "application/json");
    return viewer.request(`http://127.0.0.1:4400${path}`, {
      ...init,
      headers,
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    });
  };
  return { cfg, store, bus, viewer, raw, call };
}

test("publish, new version, read back", async () => {
  const { call } = setup();
  const res = await call("/api/artifacts", { method: "POST", json: { html: "<h1>eins</h1>", title: "Test", agent: "claude-code" } });
  assert.equal(res.status, 201);
  const a = await res.json();
  assert.equal(a.version, 1);
  assert.equal(a.url, `http://127.0.0.1:4400/a/${a.id}`);

  const res2 = await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "<h1>zwei</h1>", agent: "opencode" } });
  assert.equal((await res2.json()).version, 2);

  const meta = await (await call(`/api/artifacts/${a.id}`)).json();
  assert.equal(meta.title, "Test");
  assert.equal(meta.latest_version, 2);
  assert.equal(meta.latest_agent, "opencode");
  assert.deepEqual(meta.versions.map((v: { version: number }) => v.version), [2, 1]);
  assert.match(meta.versions[0].raw_url, new RegExp(`^http://127\\.0\\.0\\.1:4401/raw/${a.id}/2\\?c=[0-9a-f]{8}$`));

  assert.equal(await (await call(`/api/artifacts/${a.id}/versions/1`)).text(), "<h1>eins</h1>");
  const latest = await call(`/api/artifacts/${a.id}/latest`);
  assert.equal(latest.headers.get("x-artifact-version"), "2");

  const list = await (await call("/api/artifacts")).json();
  assert.equal(list.length, 1);
  assert.equal(list[0].raw_url, meta.versions[0].raw_url);
});

test("title update with new version", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "Alt" } })).json();
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "y", title: "Neu" } });
  assert.equal((await (await call(`/api/artifacts/${a.id}`)).json()).title, "Neu");
});

test("artifacts keep the first project they were published from and can be listed by project", async () => {
  const { call } = setup();
  const publish = async (json: Record<string, unknown>) => (await (await call("/api/artifacts", { method: "POST", json })).json()).id;
  const a = await publish({ html: "a", title: "A", project: "shop" });
  const b = await publish({ html: "b", title: "B", project: "blog" });
  const c = await publish({ html: "c", title: "C" });

  // A later version from another project does not move the artifact; one without a project gets it.
  await call(`/api/artifacts/${a}/versions`, { method: "POST", json: { html: "a2", project: "blog" } });
  await call(`/api/artifacts/${c}/versions`, { method: "POST", json: { html: "c2", project: "shop" } });

  const list = await (await call("/api/artifacts")).json();
  assert.deepEqual(Object.fromEntries(list.map((x: { id: string; project: string | null }) => [x.id, x.project])), { [a]: "shop", [b]: "blog", [c]: "shop" });
  const shop = await (await call("/api/artifacts?project=shop")).json();
  assert.deepEqual(shop.map((x: { id: string }) => x.id).sort(), [a, c].sort());
});

test("full-text search finds parts of words in the visible text, not in markup or scripts", async () => {
  const { call } = setup();
  const publish = async (json: Record<string, unknown>) => (await (await call("/api/artifacts", { method: "POST", json })).json()).id;
  const a = await publish({
    title: "Suche & Projekte",
    project: "web-artefacts",
    html: `<!doctype html><title>Tabtitel</title><style>.geheimklasse{}</style><script>const unsichtbar = 1;</script>
      <!-- kommentarwort --><h1 class="markupwort">Galerie</h1><p>Der Projektfilter zeigt Datenflüsse &amp; mehr.</p>`,
  });
  const b = await publish({ title: "Filter-Konzept", project: "shop", html: "<p>Wie wir Listen sortieren</p>" });
  const search = async (q: string) => (await (await call(`/api/search?q=${encodeURIComponent(q)}`)).json()) as Array<{ id: string; snippet: string; url: string }>;

  // "filter" is inside the compound "Projektfilter"; the title match ranks first.
  assert.deepEqual((await search("filter")).map((h) => h.id), [b, a]);
  // Umlauts match without them, and all terms must match.
  assert.deepEqual((await search("datenfluss galerie")).map((h) => h.id), [a]);
  const [hit] = await search("projektfilter");
  assert.match(hit.snippet, /«Projektfilter»/);
  assert.equal(hit.url, `http://127.0.0.1:4400/a/${a}`);
  // Entities are decoded; markup, styles, scripts and comments are not indexed.
  assert.match((await search("datenflüsse"))[0].snippet, /& mehr/);
  for (const hidden of ["tabtitel", "geheimklasse", "unsichtbar", "kommentarwort", "markupwort"]) assert.deepEqual(await search(hidden), [], hidden);
  // FTS5 syntax in the query is taken literally.
  assert.deepEqual(await search('filter" OR "x'), []);

  assert.deepEqual((await (await call("/api/search?q=filter&project=shop")).json()).map((h: { id: string }) => h.id), [b]);
  assert.equal((await call("/api/search?q=ab")).status, 400);

  // A new version replaces the indexed text and title.
  await call(`/api/artifacts/${b}/versions`, { method: "POST", json: { html: "<p>Kassenbon</p>", title: "Bon" } });
  assert.deepEqual((await search("sortieren")), []);
  assert.deepEqual((await search("kassenbon")).map((h) => h.id), [b]);
});

test("artifacts published before search existed are indexed on startup", async () => {
  const { cfg, store, call } = setup();
  const id = (await (await call("/api/artifacts", { method: "POST", json: { html: "<p>Altbestand</p>", title: "Alt" } })).json()).id;
  const sql = openSql(cfg.dataDir);
  await sql.run("DELETE FROM search_index");
  assert.deepEqual(await store.search("altbestand"), []);
  assert.equal(await store.indexMissing(), 1);
  assert.deepEqual((await store.search("altbestand")).map((h) => h.id), [id]);
  assert.equal(await store.indexMissing(), 0);
});

test("the list has no limit unless one is asked for", async () => {
  const { call } = setup();
  for (let i = 0; i < 120; i++) await call("/api/artifacts", { method: "POST", json: { html: `<p>${i}</p>`, title: `T${i}` } });
  assert.equal((await (await call("/api/artifacts")).json()).length, 120);
  const latest = await (await call("/api/artifacts?limit=5")).json();
  assert.deepEqual(latest.map((x: { title: string }) => x.title), ["T119", "T118", "T117", "T116", "T115"]);
  assert.equal((await (await call("/api/artifacts?limit=abc")).json()).length, 120);
});

test("republishing identical html keeps the latest version", async () => {
  const { call, bus } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "<p>same</p>", title: "T" } })).json();
  const events: unknown[] = [];
  bus.on(a.id, (e) => events.push(e));

  const res = await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "<p>same</p>" } });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).version, 1);
  assert.deepEqual(events, []);

  // A new title is a real change.
  const renamed = await (await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "<p>same</p>", title: "T2" } })).json();
  assert.equal(renamed.version, 2);
});

test("archived artifacts leave the list and search, still open by id and come back with unarchive", async () => {
  const { call } = setup();
  const publish = async (title: string) => (await (await call("/api/artifacts", { method: "POST", json: { html: `<p>Zettel ${title}</p>`, title } })).json()).id;
  const a = await publish("Alpha");
  const b = await publish("Beta");
  const archive = (id: string, archived: unknown) => call(`/api/artifacts/${id}/archive`, { method: "POST", json: { archived } });
  const ids = async (path: string) => (await (await call(path)).json()).map((x: { id: string }) => x.id);

  const res = await archive(a, true);
  assert.equal(res.status, 200);
  const archivedAt = (await res.json()).archived_at;
  assert.ok(archivedAt);
  assert.deepEqual(await ids("/api/artifacts"), [b]);
  assert.deepEqual(await ids("/api/artifacts?archived=true"), [a]);
  assert.deepEqual(await ids("/api/search?q=zettel"), [b]);
  assert.deepEqual(await ids("/api/search?q=zettel&archived=true"), [a]);

  const meta = await (await call(`/api/artifacts/${a}`)).json();
  assert.equal(meta.archived_at, archivedAt);
  assert.equal((await call(`/api/artifacts/${a}/latest`)).status, 200);

  // Archiving again keeps the original time, which prune goes by.
  await new Promise((r) => setTimeout(r, 5));
  assert.equal((await (await archive(a, true)).json()).archived_at, archivedAt);

  assert.equal((await (await archive(a, false)).json()).archived_at, null);
  assert.deepEqual((await ids("/api/artifacts")).sort(), [a, b].sort());
  assert.deepEqual(await ids("/api/artifacts?archived=true"), []);

  assert.equal((await archive(a, "yes")).status, 400);
  assert.equal((await archive("unbekannt123", true)).status, 404);
});

test("a new version unarchives the artifact, identical html does not", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "<p>eins</p>", title: "T" } })).json();
  await call(`/api/artifacts/${a.id}/archive`, { method: "POST", json: { archived: true } });
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "<p>eins</p>" } });
  assert.ok((await (await call(`/api/artifacts/${a.id}`)).json()).archived_at);
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "<p>zwei</p>" } });
  assert.equal((await (await call(`/api/artifacts/${a.id}`)).json()).archived_at, null);
  assert.equal((await (await call("/api/artifacts")).json()).length, 1);
});

test("deleting removes an archived artifact with all its rows and files, active ones are refused", async () => {
  const { cfg, call } = setup();
  const publish = async (title: string) => (await (await call("/api/artifacts", { method: "POST", json: { html: `<p>${title}</p>`, title } })).json()).id;
  const gone = await publish("Weg");
  const kept = await publish("Bleibt");
  for (const id of [gone, kept]) {
    await call(`/api/artifacts/${id}/versions`, { method: "POST", json: { html: `<p>${id} v2</p>` } });
    await call(`/api/artifacts/${id}/comments`, { method: "POST", json: { body: "Hm" } });
    await call(`/api/artifacts/${id}/versions/2/errors`, { method: "POST", json: { messages: ["boom"] } });
  }

  assert.equal((await call(`/api/artifacts/${gone}`, { method: "DELETE" })).status, 409);
  await call(`/api/artifacts/${gone}/archive`, { method: "POST", json: { archived: true } });
  const res = await call(`/api/artifacts/${gone}`, { method: "DELETE" });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { id: gone, versions: 2, bytes: "<p>Weg</p>".length + `<p>${gone} v2</p>`.length });

  const sql = openSql(cfg.dataDir);
  for (const [table, column] of [["artifacts", "id"], ["versions", "artifact_id"], ["comments", "artifact_id"], ["errors", "artifact_id"], ["search_index", "id"]]) {
    const count = async (id: string) => (await sql.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, id))!.n;
    assert.equal(await count(gone), 0, table);
    assert.ok((await count(kept)) > 0, table);
  }
  assert.equal(existsSync(join(cfg.dataDir, "artifacts", gone)), false);
  assert.equal(existsSync(join(cfg.dataDir, "artifacts", kept, "2.html")), true);
  assert.equal((await call(`/api/artifacts/${gone}`)).status, 404);
  assert.equal((await call(`/api/artifacts/${gone}`, { method: "DELETE" })).status, 404);
});

test("concurrent publishes get distinct version numbers", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "start", title: "T" } })).json();
  const results = await Promise.all(
    Array.from({ length: 10 }, (_, i) => call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: String(i) } }).then((r) => r.json())),
  );
  assert.deepEqual(results.map((r) => r.version).sort((x, y) => x - y), [2, 3, 4, 5, 6, 7, 8, 9, 10, 11]);
});

test("validation and not-found", async () => {
  const { call } = setup();
  assert.equal((await call("/api/artifacts", { method: "POST", json: { title: "leer" } })).status, 400);
  assert.equal((await call("/api/artifacts", { method: "POST", body: "kein json", headers: { "content-type": "application/json" } })).status, 400);
  assert.equal((await call("/api/artifacts/unbekannt123/versions", { method: "POST", json: { html: "x" } })).status, 404);
  assert.equal((await call("/api/artifacts/../etc")).status, 404);
  assert.equal((await call("/api/artifacts/UPPER")).status, 404);
});

test("host and origin guards", async () => {
  const { call } = setup();
  // DNS rebinding: foreign Host header is rejected.
  assert.equal((await call("/api/artifacts", { headers: { host: "evil.example:4400" } })).status, 421);
  // CSRF: foreign Origin on POST is rejected, own Origin and no Origin are fine.
  assert.equal((await call("/api/artifacts", { method: "POST", json: { html: "x" }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call("/api/artifacts", { method: "POST", json: { html: "x" }, headers: { origin: "http://127.0.0.1:4400" } })).status, 201);
  assert.equal((await call("/api/artifacts", { method: "POST", json: { html: "x" }, headers: { origin: "http://127.0.0.1:4401" } })).status, 403);
  assert.equal((await call("/api/artifacts", { method: "POST", json: { html: "x" } })).status, 201);
});

test("raw origin serves sandboxed HTML with strict CSP", async () => {
  const { call, raw } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "<p>hi</p>", title: "T" } })).json();
  const res = await raw.request(`http://127.0.0.1:4401/raw/${a.id}/1`, { headers: { host: "127.0.0.1:4401" } });
  assert.equal(res.status, 200);
  assert.equal(await res.text(), `${FRAME_TAG}<p>hi</p>`);
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /script-src [^;]*http:\/\/127\.0\.0\.1:4401\/_wa\/frame\.js/);
  assert.match(csp, /^sandbox allow-scripts/);
  assert.match(csp, /default-src 'none'/);
  assert.match(csp, /form-action 'none'/);
  assert.match(csp, /frame-ancestors http:\/\/127\.0\.0\.1:4400/);
  assert.doesNotMatch(csp, /allow-same-origin/);
  assert.equal(res.headers.get("x-content-type-options"), "nosniff");

  // The API is not reachable on the raw origin, and the viewer does not serve raw HTML.
  assert.equal((await raw.request("http://127.0.0.1:4401/api/artifacts", { headers: { host: "127.0.0.1:4401" } })).status, 404);
  assert.equal((await call(`/raw/${a.id}/1`)).status, 404);
  assert.equal((await raw.request(`http://127.0.0.1:4401/raw/${a.id}/9`, { headers: { host: "127.0.0.1:4401" } })).status, 404);
});

test("raw pages load the frame script right after the doctype, the stored source stays unchanged", async () => {
  const { call, raw } = setup();
  const html = "<!DOCTYPE html>\n<html><body><script>boom()</script></body></html>";
  const a = await (await call("/api/artifacts", { method: "POST", json: { html, title: "T" } })).json();
  const served = await (await raw.request(`http://127.0.0.1:4401/raw/${a.id}/1`, { headers: { host: "127.0.0.1:4401" } })).text();
  // Same line count as the source, so error line numbers still match it.
  assert.equal(served, `<!DOCTYPE html>${FRAME_TAG}\n<html><body><script>boom()</script></body></html>`);
  assert.equal(await (await call(`/api/artifacts/${a.id}/versions/1`)).text(), html);

  const script = await raw.request("http://127.0.0.1:4401/_wa/frame.js", { headers: { host: "127.0.0.1:4401" } });
  assert.equal(script.status, 200);
  assert.match(script.headers.get("content-type")!, /javascript/);
  assert.match(await script.text(), /web-artefacts:error/);
});

test("viewer shell has CSP that only frames the raw origin", async () => {
  const { call } = setup();
  const res = await call("/a/abcdef");
  const csp = res.headers.get("content-security-policy")!;
  assert.match(csp, /frame-src http:\/\/127\.0\.0\.1:4401/);
  assert.match(csp, /default-src 'self'/);
  assert.equal((await call("/static/app.js")).status, 200);
  assert.equal((await call("/static/../package.json")).status, 404);
});

test("comments: add, filter, resolve, agent notes", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const c1 = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Button größer" } })).json();
  assert.equal(c1.version, 1);
  assert.equal(c1.author, "User");
  assert.equal(c1.source, "user");
  assert.equal((await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "  " } })).status, 400);

  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Erledigt", source: "agent", author: "claude-code", resolved: true } });
  let open = (await (await call(`/api/artifacts/${a.id}/comments`)).json()).comments;
  assert.deepEqual(open.map((c: { body: string }) => c.body), ["Button größer"]);

  await call(`/api/artifacts/${a.id}/comments/resolve`, { method: "POST", json: { ids: [c1.id] } });
  open = (await (await call(`/api/artifacts/${a.id}/comments`)).json()).comments;
  assert.equal(open.length, 0);
  const all = (await (await call(`/api/artifacts/${a.id}/comments?include_resolved=true`)).json()).comments;
  assert.equal(all.length, 2);
  assert.equal(all[1].source, "agent");

  const listed = (await (await call("/api/artifacts")).json())[0];
  assert.equal(listed.open_comments, 0);
});

test("an agent's note links the comments it answers", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const c1 = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "eins" } })).json();
  const c2 = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "zwei" } })).json();
  assert.equal(c1.reply_to, null);
  const note = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Done", source: "agent", resolved: true, reply_to: [c1.id, c2.id, "x"] } })).json();
  assert.deepEqual(note.reply_to, [c1.id, c2.id]);
  const meta = await (await call(`/api/artifacts/${a.id}`)).json();
  assert.deepEqual(meta.comments.map((c: { reply_to: number[] | null }) => c.reply_to), [null, null, [c1.id, c2.id]]);
});

test("resolving touches only comments of the artifact and reports unknown ids", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "a", title: "A" } })).json();
  const b = await (await call("/api/artifacts", { method: "POST", json: { html: "b", title: "B" } })).json();
  const ca = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "on a" } })).json();
  const cb = await (await call(`/api/artifacts/${b.id}/comments`, { method: "POST", json: { body: "on b" } })).json();
  const res = await (await call(`/api/artifacts/${a.id}/comments/resolve`, { method: "POST", json: { ids: [ca.id, cb.id, 9999] } })).json();
  assert.deepEqual(res, { ok: true, updated: [ca.id], unknown: [cb.id, 9999] });
  assert.equal((await (await call(`/api/artifacts/${b.id}/comments`)).json()).comments.length, 1);
  assert.equal((await call("/api/artifacts/unbekannt123/comments/resolve", { method: "POST", json: { ids: [ca.id] } })).status, 404);
});

test("comments on versions that do not exist are rejected", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "a", title: "A" } })).json();
  assert.equal((await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "x", version: 2 } })).status, 400);
  assert.equal((await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "x", version: 0 } })).status, 400);
  assert.equal((await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "x", version: 1 } })).status, 201);
});

test("comments keep the element the user pointed at", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const anchor = { selector: "main > section:nth-of-type(2) > h2", text: "Pricing" };
  const c = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Größer", anchor } })).json();
  assert.deepEqual(c.anchor, anchor);
  const plain = await (await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Ohne", anchor: { text: "no selector" } } })).json();
  assert.equal(plain.anchor, null);
  const { comments } = await (await call(`/api/artifacts/${a.id}/comments`)).json();
  assert.deepEqual(comments.map((x: { anchor: unknown }) => x.anchor), [anchor, null]);
});

test("comments carry typed answers keyed by question, also without text", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const post = (json: unknown) => call(`/api/artifacts/${a.id}/comments`, { method: "POST", json });
  const answers = {
    layout: { value: "b", label: "Layout: Draft B" },
    order: { value: ["speed", "price"] },
    budget: { value: 40 },
    review: { value: { intro: { decision: "approve" }, outro: { decision: "reject", comment: "Too long" } } },
  };
  const c = await (await post({ answers })).json();
  assert.equal(c.body, "");
  assert.deepEqual(c.answers, answers);
  const withText = await (await post({ body: "Und dunkler", answers: { layout: { value: "a", label: "  " } } })).json();
  assert.deepEqual(withText.answers, { layout: { value: "a" } });
  assert.equal((await (await post({ body: "Nur Text" })).json()).answers, null);
  const { comments } = await (await call(`/api/artifacts/${a.id}/comments`)).json();
  assert.deepEqual(comments.map((x: { answers: unknown }) => x.answers), [answers, { layout: { value: "a" } }, null]);

  // Neither text nor answers, or malformed and oversized answers, are rejected.
  for (const json of [
    { answers: {} },
    { body: "x", answers: [1] },
    { body: "x", answers: { a: "b" } },
    { body: "x", answers: { a: { label: "no value" } } },
    { body: "x", answers: { a: { value: null } } },
    { body: "x", answers: { a: { value: 1, label: 2 } } },
    { body: "x", answers: { a: { value: "x".repeat(20_000) } } },
    { body: "x", answers: { ["k".repeat(101)]: { value: 1 } } },
    { body: "x", answers: Object.fromEntries(Array.from({ length: 51 }, (_, i) => [`q${i}`, { value: i }])) },
  ]) assert.equal((await post(json)).status, 400, JSON.stringify(json).slice(0, 80));
});

test("browser errors are deduplicated, capped and counted for the latest version", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const report = (version: number, messages: unknown) =>
    call(`/api/artifacts/${a.id}/versions/${version}/errors`, { method: "POST", json: { messages } });
  assert.equal((await report(1, ["TypeError: a is undefined", "TypeError: a is undefined", "Blocked"])).status, 200);
  await report(1, ["Blocked"]);
  let res = await (await call(`/api/artifacts/${a.id}/errors`)).json();
  assert.equal(res.version, 1);
  assert.deepEqual(res.errors.map((e: { message: string; count: number }) => [e.message, e.count]), [["TypeError: a is undefined", 2], ["Blocked", 2]]);
  assert.equal((await (await call("/api/artifacts")).json())[0].latest_errors, 2);

  await report(1, Array.from({ length: 30 }, (_, i) => `error ${i}`));
  res = await (await call(`/api/artifacts/${a.id}/errors?version=1`)).json();
  assert.equal(res.errors.length, 20);
  // At the cap, known messages in the same batch still count.
  await report(1, ["one more new error", "Blocked"]);
  res = await (await call(`/api/artifacts/${a.id}/errors?version=1`)).json();
  assert.equal(res.errors.length, 20);
  assert.equal(res.errors.find((e: { message: string }) => e.message === "Blocked").count, 3);
  assert.equal((await report(1, "not a list")).status, 400);
  assert.equal((await report(7, ["x"])).status, 404);

  // A new version starts without errors.
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "y" } });
  assert.equal((await (await call("/api/artifacts")).json())[0].latest_errors, 0);
});

test("long-poll with errors_after also returns when the latest version reports errors", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  await call(`/api/artifacts/${a.id}/versions/1/errors`, { method: "POST", json: { messages: ["old"] } });
  const { errors: known } = await (await call(`/api/artifacts/${a.id}/errors`)).json();
  const started = Date.now();
  const waiting = call(`/api/artifacts/${a.id}/comments?after=0&wait=5&settle=5&errors_after=${known[0].id}`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 100));
  await call(`/api/artifacts/${a.id}/versions/1/errors`, { method: "POST", json: { messages: ["ReferenceError: x is not defined"] } });
  const res = await waiting;
  assert.ok(Date.now() - started < 2000, "errors do not wait for the settle window");
  assert.deepEqual(res.comments, []);
  assert.deepEqual(res.errors.map((e: { message: string }) => e.message), ["ReferenceError: x is not defined"]);
});

test("long-poll returns as soon as a user comment arrives, ignores agent notes", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const started = Date.now();
  const waiting = call(`/api/artifacts/${a.id}/comments?after=0&wait=5`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 100));
  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Notiz", source: "agent", resolved: true } });
  await new Promise((r) => setTimeout(r, 100));
  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "Farbe dunkler" } });
  const res = await waiting;
  assert.ok(Date.now() - started < 2000);
  assert.deepEqual(res.comments.map((c: { body: string }) => c.body), ["Farbe dunkler"]);
});

test("long-poll with settle waits for the user to pause and returns all comments", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const started = Date.now();
  const waiting = call(`/api/artifacts/${a.id}/comments?after=0&wait=5&settle=1`).then((r) => r.json());
  await new Promise((r) => setTimeout(r, 100));
  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "eins" } });
  await new Promise((r) => setTimeout(r, 500));
  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "zwei" } });
  const res = await waiting;
  const elapsed = Date.now() - started;
  assert.deepEqual(res.comments.map((c: { body: string }) => c.body), ["eins", "zwei"]);
  // Returns one quiet second after the last comment, not at the 5 s deadline.
  assert.ok(elapsed >= 1500 && elapsed < 3000, `elapsed ${elapsed} ms`);
});

test("the settle window exceeds the wait budget by at most one quiet period", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const post = (body: string) => call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body } });
  const started = Date.now();
  const waiting = call(`/api/artifacts/${a.id}/comments?after=0&wait=1&settle=1`).then((r) => r.json());
  // The user keeps commenting every 0.4 s, long past the 1 s budget.
  const timers = [200, 600, 1000, 1400, 1800, 2200, 2600].map((ms, i) => setTimeout(() => post(`c${i}`), ms));
  const res = await waiting;
  const elapsed = Date.now() - started;
  timers.forEach(clearTimeout);
  // First comment at 0.2 s: it may settle until max(1 s budget, 0.2 s + 1 s) = 1.2 s.
  assert.ok(elapsed < 1700, `elapsed ${elapsed} ms`);
  assert.deepEqual(res.comments.map((c: { body: string }) => c.body).slice(0, 3), ["c0", "c1", "c2"]);
});

test("long-poll marks the agent as listening while it waits", async () => {
  const { call, bus } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const events: unknown[] = [];
  bus.on(a.id, (e) => e.type === "listening" && events.push(e));
  const waiting = call(`/api/artifacts/${a.id}/comments?after=0&wait=1`);
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(bus.isListening(a.id), true);
  assert.deepEqual(events, [{ type: "listening", listening: true }]);
  await waiting;
  assert.equal(bus.isListening(a.id), false);
  assert.deepEqual(events, [{ type: "listening", listening: true }, { type: "listening", listening: false }]);
});

test("long-poll times out", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const res = await (await call(`/api/artifacts/${a.id}/comments?after=0&wait=1`)).json();
  assert.equal(res.timed_out, true);
  assert.equal(res.comments.length, 0);
});

test("presence: viewers report version, visibility and drafts; the summary counts them", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const report = (json: Record<string, unknown>) => call(`/api/artifacts/${a.id}/presence`, { method: "POST", json });
  const summary = async () => (await call(`/api/artifacts/${a.id}/presence`)).json();

  assert.deepEqual(await summary(), { viewers: 0, visible: 0, drafts: 0, versions: [] });
  assert.equal((await report({ viewer: "tab-1", version: 1, visible: true, drafts: 2 })).status, 200);
  // A second tab of the same browser shares the drafts, so they are not added up.
  assert.deepEqual(await (await report({ viewer: "tab-2", version: 1, visible: false, drafts: 2 })).json(), { viewers: 2, visible: 1, drafts: 2, versions: [1] });
  // A report replaces the viewer's previous one.
  await report({ viewer: "tab-1", version: 1, visible: true, drafts: 0 });
  assert.deepEqual(await summary(), { viewers: 2, visible: 1, drafts: 2, versions: [1] });
  // Closing the page ends the viewer's presence.
  await report({ viewer: "tab-2", gone: true });
  assert.deepEqual(await summary(), { viewers: 1, visible: 1, drafts: 0, versions: [1] });

  // The comments long-poll carries the summary.
  const polled = await (await call(`/api/artifacts/${a.id}/comments?after=0`)).json();
  assert.deepEqual(polled.presence, { viewers: 1, visible: 1, drafts: 0, versions: [1] });

  assert.equal((await report({ version: 1 })).status, 400);
  assert.equal((await report({ viewer: "a b", version: 1 })).status, 400);
  assert.equal((await call("/api/artifacts/unbekannt123/presence", { method: "POST", json: { viewer: "x" } })).status, 404);
  assert.equal((await call(`/api/artifacts/${a.id}/presence`, { method: "POST", json: { viewer: "x" }, headers: { origin: "https://evil.example" } })).status, 403);
  assert.equal((await call(`/api/artifacts/${a.id}/presence`, { method: "POST", json: { viewer: "x" }, headers: { origin: "http://127.0.0.1:4400" } })).status, 200);
});

test("presence expires without a heartbeat, later for hidden tabs", async () => {
  let now = 1_000_000;
  const { call } = setup({}, new Presence(() => now));
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const report = (json: Record<string, unknown>) => call(`/api/artifacts/${a.id}/presence`, { method: "POST", json });
  const viewers = async () => (await (await call(`/api/artifacts/${a.id}/presence`)).json()).viewers;

  await report({ viewer: "shown", version: 1, visible: true, drafts: 0 });
  await report({ viewer: "background", version: 1, visible: false, drafts: 1 });
  now += 40_000;
  assert.equal(await viewers(), 2);
  // A heartbeat keeps a viewer alive.
  await report({ viewer: "shown", version: 1, visible: true, drafts: 0 });
  now += 40_000;
  assert.equal(await viewers(), 2);
  now += 10_000;
  assert.equal(await viewers(), 1);
  // Browsers throttle timers in background tabs, so those get longer.
  now += 60_000;
  assert.equal(await viewers(), 0);
});

test("SSE announces new versions", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T" } })).json();
  const ac = new AbortController();
  const res = await call(`/api/artifacts/${a.id}/events`, { signal: ac.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const readUntil = async (needle: string) => {
    while (!buf.includes(needle)) buf += decoder.decode((await reader.read()).value);
  };
  await readUntil("event: hello");
  assert.match(buf, /data: \{"listening":false\}/);
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "y" } });
  await readUntil("event: version");
  assert.match(buf, /"version":2/);
  ac.abort();
  await reader.cancel().catch(() => {});
});

test("migrations are versioned and idempotent", async () => {
  const { cfg } = setup();
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(cfg.dataDir, "artifacts.db"));
  assert.equal((db.prepare("PRAGMA user_version").get() as { user_version: number }).user_version, 10);
  db.close();
  openSql(cfg.dataDir); // reopening must not fail or re-run migrations
});

test("list skips artifacts without a stored version", async () => {
  const { cfg, call } = setup();
  const sql = openSql(cfg.dataDir);
  await sql.run("INSERT INTO artifacts (id, title, created_at, updated_at) VALUES ('orphan1', 'kaputt', 'x', 'x')");
  assert.deepEqual(await (await call("/api/artifacts")).json(), []);
});

test("oversized bodies are rejected", async () => {
  const { call } = setup();
  const res = await call("/api/artifacts", { method: "POST", json: { html: "x".repeat(13 * 1024 * 1024), title: "groß" } });
  assert.equal(res.status, 413);
});

test("version comparison", async () => {
  const { compareVersions } = await import("../src/service.ts");
  assert.ok(compareVersions("0.2.0", "0.1.9") > 0);
  assert.ok(compareVersions("0.1.0", "0.1.0") === 0);
  assert.ok(compareVersions("0.1.0", "0.10.0") < 0);
  assert.ok(compareVersions("0", "0.1.0") < 0);
});

test("versions remember the cockpit session; the list filters by it", async () => {
  const { call } = setup();
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "a", title: "A", session: "s1" } })).json();
  await call("/api/artifacts", { method: "POST", json: { html: "b", title: "B" } });
  await call(`/api/artifacts/${a.id}/versions`, { method: "POST", json: { html: "a2", session: "s2" } });

  const meta = await (await call(`/api/artifacts/${a.id}`)).json();
  assert.equal(meta.latest_session, "s2");
  const ids = async (q: string) => (await (await call(`/api/artifacts${q}`)).json()).map((x: { id: string }) => x.id);
  assert.deepEqual(await ids("?session=s1"), [a.id]);
  assert.deepEqual(await ids("?session=s2"), [a.id]);
  assert.deepEqual(await ids("?session=nope"), []);
  assert.equal((await ids("")).length, 2);
});

test("global event stream reports new artifacts, versions, comments and waiting agents", async () => {
  const { call } = setup();
  const ac = new AbortController();
  const res = await call("/api/events", { signal: ac.signal });
  assert.equal(res.headers.get("content-type"), "text/event-stream");
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const readUntil = async (needle: string) => {
    while (!buf.includes(needle)) buf += decoder.decode((await reader.read()).value);
  };
  await readUntil("event: hello");

  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "x", title: "T", session: "s9" } })).json();
  await readUntil("event: created");
  assert.match(buf, new RegExp(`"id":"${a.id}"`));
  assert.match(buf, /"latest_session":"s9"/);
  assert.match(buf, /"url":"http:\/\/127\.0\.0\.1:4400\/a\//);

  const poll = call(`/api/artifacts/${a.id}/comments?wait=5`);
  await readUntil("event: listening");
  assert.match(buf, /"listening":true/);
  await call(`/api/artifacts/${a.id}/comments`, { method: "POST", json: { body: "looks good" } });
  await readUntil("event: comment");
  await poll;
  ac.abort();
  await reader.cancel().catch(() => {});
});

test("frame ancestors: nobody by default, configured origins for viewer and raw pages", async () => {
  const closed = setup();
  assert.match((await closed.call("/a/abcdef")).headers.get("content-security-policy")!, /frame-ancestors 'none'/);

  const { call, raw } = setup({ frameAncestors: ["http://127.0.0.1:7317"] });
  assert.match((await call("/a/abcdef")).headers.get("content-security-policy")!, /frame-ancestors http:\/\/127\.0\.0\.1:7317/);
  const a = await (await call("/api/artifacts", { method: "POST", json: { html: "<p>x</p>", title: "T" } })).json();
  const rawCsp = (await raw.request(`http://127.0.0.1:4401/raw/${a.id}/1`, { headers: { host: "127.0.0.1:4401" } })).headers.get(
    "content-security-policy",
  )!;
  assert.match(rawCsp, /frame-ancestors http:\/\/127\.0\.0\.1:4400 http:\/\/localhost:4400 http:\/\/127\.0\.0\.1:7317/);
});

test("frame ancestor origins are validated", () => {
  assert.deepEqual(parseOrigins("http://127.0.0.1:7317, http://localhost:7317 'self' javascript:x https://[::1]:9"), [
    "http://127.0.0.1:7317",
    "http://localhost:7317",
    "https://[::1]:9",
  ]);
  assert.deepEqual(parseOrigins(undefined), []);
});

test("loopback hosts are recognised", () => {
  for (const host of ["127.0.0.1", "127.1.2.3", "localhost", "::1", "[::1]"]) assert.equal(isLoopback(host), true, host);
  for (const host of ["0.0.0.0", "192.168.1.5", "::", "example.com"]) assert.equal(isLoopback(host), false, host);
});

test("raw URLs change with the CSP-relevant config, so cached pages never keep an old CSP", async () => {
  const rawUrl = async (overrides: Partial<Config>) => {
    const { call, raw } = setup(overrides);
    await call("/api/artifacts", { method: "POST", json: { html: "<p>x</p>", title: "T" } });
    const [a] = await (await call("/api/artifacts")).json();
    // The query does not change what is served.
    const res = await raw.request(a.raw_url, { headers: { host: "127.0.0.1:4401" } });
    assert.equal(res.status, 200);
    assert.match(res.headers.get("cache-control")!, /immutable/);
    return a.raw_url.replace(/\/raw\/[^/]+\//, "/raw/<id>/");
  };
  const plain = await rawUrl({});
  assert.equal(await rawUrl({}), plain);
  assert.notEqual(await rawUrl({ frameAncestors: ["http://127.0.0.1:7317"] }), plain);
});
