import { after, test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { fileURLToPath } from "node:url";
import { StdioClientTransport } from "@modelcontextprotocol/client/stdio";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";

// Random high ports so the test never touches a running instance.
const port = 20000 + Math.floor(Math.random() * 20000);
const dataDir = mkdtempSync(join(tmpdir(), "artefacts-mcp-"));
const env = {
  ...(process.env as Record<string, string>),
  ARTIFACTS_PORT: String(port),
  ARTIFACTS_DATA_DIR: dataDir,
  // As inside an agent cockpit session.
  COCKPIT_SESSION: "c0ffee42",
  NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
};
const base = `http://127.0.0.1:${port}`;

after(async () => {
  // The stdio server autostarted the service detached; stop it.
  const { pid } = await (await fetch(`${base}/healthz`)).json();
  process.kill(pid);
});

type TextResult = { content: Array<{ type: string; text: string }>; isError?: boolean };
const textOf = (r: unknown) => (r as TextResult).content[0].text;
const parsePublished = (t: string) => ({
  id: t.match(/^id: (\S+)$/m)![1],
  version: Number(t.match(/ v(\d+)$/m)![1]),
});

test("stdio MCP: autostart, publish, revise, comment loop", async (t) => {
  const client = new Client({ name: "test-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "mcp"], env, cwd: dataDir, stderr: "pipe" }),
  );

  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
  const listed = (await client.listTools()).tools;
  assert.deepEqual(listed.map((t) => t.name).sort(), ["ask_user", "list_artifacts", "page_kit", "publish_artifact", "push_data", "read_artifact", "read_comments", "resolve_comments", "search_artifacts", "wait_for_comments"]);
  for (const t of listed) assert.equal(t.annotations?.openWorldHint, false, t.name);
  // Every session pays for the instructions and tool schemas (about 4 characters a token):
  // a budget, so new features do not make them grow unnoticed.
  const fixed = (client.getInstructions() ?? "").length + JSON.stringify(listed).length;
  assert.ok(fixed < 18_000, `instructions and tool schemas are ${fixed} characters`);
  assert.equal(listed.find((t) => t.name === "read_comments")!.annotations?.readOnlyHint, true);
  // No outputSchema: some clients would then show the model only structuredContent, without the screenshots.
  for (const name of ["publish_artifact", "ask_user"]) assert.equal(listed.find((t) => t.name === name)!.outputSchema, undefined, name);
  assert.equal(listed.find((t) => t.name === "page_kit")!.annotations?.readOnlyHint, true);
  assert.match(textOf(await client.callTool({ name: "page_kit", arguments: {} })), /^- walkthrough: /m);
  const kitError = (await client.callTool({ name: "page_kit", arguments: { recipes: ["nope"] } })) as TextResult;
  assert.equal(kitError.isError, true);

  // Relative path resolves against the agent's working directory.
  writeFileSync(join(dataDir, "page.html"), "<h1>v1</h1>");
  const publishedResult = await client.callTool({ name: "publish_artifact", arguments: { path: "page.html", title: "Demo" } });
  const publishedText = textOf(publishedResult);
  const structured = publishedResult.structuredContent as { id: string; version: number; url: string; next_step: string };
  assert.equal(structured.version, 1);
  assert.match(structured.next_step, /Give the user this URL/);
  assert.equal(structured.url, `${base}/a/${structured.id}`);
  const published = parsePublished(publishedText);
  assert.equal(published.version, 1);
  assert.match(publishedText, new RegExp(`URL: ${base}/a/${published.id}`));
  assert.match(publishedText, /Give the user this URL/);

  const meta = await (await fetch(`${base}/api/artifacts/${published.id}`)).json();
  assert.equal(meta.versions[0].agent, "test-agent");
  assert.equal(meta.latest_session, "c0ffee42");

  const bad = (await client.callTool({ name: "publish_artifact", arguments: { title: "x" } })) as TextResult;
  assert.equal(bad.isError, true);
  const missing = (await client.callTool({ name: "publish_artifact", arguments: { path: "/nope.html" } })) as TextResult;
  assert.equal(missing.isError, true);
  writeFileSync(join(dataDir, "notes.txt"), "<h1>not a page</h1>");
  const txt = (await client.callTool({ name: "publish_artifact", arguments: { path: "notes.txt", title: "x" } })) as TextResult;
  assert.equal(txt.isError, true);
  assert.match(txt.content[0].text, /\.html/);

  // The user comments while the agent waits.
  const waiting = client.callTool({ name: "wait_for_comments", arguments: { id: published.id, timeout_seconds: 10 } });
  await new Promise((r) => setTimeout(r, 300));
  await fetch(`${base}/api/artifacts/${published.id}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "Make the heading red", author: "Lukas" }),
  });
  // A second comment shortly after arrives in the same result.
  await new Promise((r) => setTimeout(r, 300));
  await fetch(`${base}/api/artifacts/${published.id}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "And a bit larger", author: "Lukas" }),
  });
  const feedbackText = textOf(await waiting);
  // wait_for_comments does not repeat its own artifact in the hint.
  assert.doesNotMatch(feedbackText, /open user comments/);
  const feedback = JSON.parse(feedbackText);
  assert.deepEqual(feedback.map((c: { body: string }) => c.body), ["Make the heading red", "And a bit larger"]);

  const v2Result = await client.callTool({ name: "publish_artifact", arguments: { id: published.id, html: "<h1 style=color:red>v2</h1>" } });
  const v2Text = textOf(v2Result);
  // The note must also reach clients that only show structuredContent.
  assert.match((v2Result.structuredContent as { note?: string }).note ?? "", /^Note: open user comments/);
  const v2 = parsePublished(v2Text);
  // The comment is still open, so the response points the agent to it.
  assert.match(v2Text, /Note: open user comments – "Demo" \(id \w+\): 2/);
  assert.equal(v2.version, 2);
  assert.equal(v2.id, published.id);

  const sameResult = await client.callTool({ name: "publish_artifact", arguments: { id: published.id, html: "<h1 style=color:red>v2</h1>" } });
  assert.match(textOf(sameResult), /^Unchanged: "Demo" v2$/m);
  assert.match((sameResult.structuredContent as { next_step: string }).next_step, /no new version was created/);

  await client.callTool({ name: "resolve_comments", arguments: { id: published.id, comment_ids: feedback.map((c: { id: number }) => c.id), note: "Made it red in v2" } });
  assert.equal(textOf(await client.callTool({ name: "read_comments", arguments: { id: published.id } })), "No open comments.");
  const all = JSON.parse(textOf(await client.callTool({ name: "read_comments", arguments: { id: published.id, include_resolved: true } })));
  assert.equal(all.length, 3);
  assert.equal(all[2].body, "Made it red in v2");
  // The viewer shows the note with the comments it answers.
  const withNote = await (await fetch(`${base}/api/artifacts/${published.id}`)).json();
  assert.deepEqual(withNote.comments[2].reply_to, feedback.map((c: { id: number }) => c.id));

  const read = textOf(await client.callTool({ name: "read_artifact", arguments: { id: published.id, version: 1 } }));
  assert.doesNotMatch(read, /open user comments/);
  assert.match(read, /version 1 of 2/);
  assert.match(read, /<h1>v1<\/h1>/);

  // save_to writes the full source to a file and keeps it out of the result.
  const saveTo = join(dataDir, "saved.html");
  const saved = textOf(await client.callTool({ name: "read_artifact", arguments: { id: published.id, version: 1, save_to: saveTo } }));
  assert.match(saved, /version 1 of 2/);
  assert.match(saved, /Saved the source \(11 characters\)/);
  assert.doesNotMatch(saved, /<h1>/);
  assert.equal(readFileSync(saveTo, "utf8"), "<h1>v1</h1>");
  // The same content again is fine, other content is never overwritten.
  assert.equal(((await client.callTool({ name: "read_artifact", arguments: { id: published.id, version: 1, save_to: saveTo } })) as TextResult).isError, undefined);
  const clash = (await client.callTool({ name: "read_artifact", arguments: { id: published.id, version: 2, save_to: saveTo } })) as TextResult;
  assert.equal(clash.isError, true);
  assert.match(clash.content[0].text, /already exists with other content/);
  assert.equal(readFileSync(saveTo, "utf8"), "<h1>v1</h1>");
  assert.equal(((await client.callTool({ name: "read_artifact", arguments: { id: published.id, save_to: "rel.html" } })) as TextResult).isError, true);
  // Large pages are truncated in the result, but saved in full.
  const bigHtml = `<p>${"x".repeat(250_000)}</p>`;
  const big = await (await fetch(`${base}/api/artifacts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: bigHtml, title: "Big" }) })).json();
  assert.match(textOf(await client.callTool({ name: "read_artifact", arguments: { id: big.id } })), /truncated: 50007 of 250007 characters omitted; pass save_to/);
  await client.callTool({ name: "read_artifact", arguments: { id: big.id, save_to: join(dataDir, "big.html") } });
  assert.equal(readFileSync(join(dataDir, "big.html"), "utf8"), bigHtml);

  // One compact line per artifact instead of JSON.
  const listResult = await client.callTool({ name: "list_artifacts", arguments: {} });
  assert.equal(listResult.structuredContent, undefined);
  assert.match(textOf(listResult), new RegExp(`^Artifacts of project "${basename(dataDir)}", most recently updated first \\(UTC\\)\\. URL: ${base}/a/<id>$`, "m"));
  assert.match(textOf(listResult), new RegExp(`^${published.id} "Demo" ${basename(dataDir)} v2 updated \\d{4}-\\d\\d-\\d\\d \\d\\d:\\d\\d$`, "m"));

  // Errors the viewer reports for the latest version wake a waiting agent.
  const waitingForErrors = client.callTool({ name: "wait_for_comments", arguments: { id: published.id, timeout_seconds: 10 } });
  await new Promise((r) => setTimeout(r, 300));
  await fetch(`${base}/api/artifacts/${published.id}/versions/2/errors`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ messages: ["ReferenceError: chart is not defined (page:12)"] }),
  });
  const errorsText = textOf(await waitingForErrors);
  assert.match(errorsText, /reported errors in the viewer on v2/);
  assert.match(errorsText, /ReferenceError: chart is not defined/);
  assert.match(textOf(await client.callTool({ name: "read_artifact", arguments: { id: published.id } })), /Browser errors[^]*ReferenceError/);
  // Other tools point the agent to them.
  const other = textOf(await client.callTool({ name: "publish_artifact", arguments: { html: "<p>other</p>", title: "Other" } }));
  assert.match(other, /browser errors on the latest version – "Demo" \(id \w+\) v2: 1/);

  // publish_artifact warns about resources the viewer's CSP will block (checked offline).
  const warned = await client.callTool({
    name: "publish_artifact",
    arguments: { id: published.id, html: `<h1 style=color:red>v2</h1><script>fetch("https://api.example.com/data")</script>` },
  });
  assert.match(textOf(warned), /Warnings:\n- Blocked by the viewer's CSP \(host not allowed\): https:\/\/api\.example\.com\/data/);
  assert.deepEqual((warned.structuredContent as { warnings?: string[] }).warnings, ["Blocked by the viewer's CSP (host not allowed): https://api.example.com/data"]);

  // Comments carry the element the user pointed at.
  await fetch(`${base}/api/artifacts/${published.id}/comments`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ body: "Smaller", anchor: { selector: "h1", text: "v2" } }),
  });
  const anchored = JSON.parse(textOf(await client.callTool({ name: "read_comments", arguments: { id: published.id } })));
  assert.deepEqual(anchored[0].anchor, { selector: "h1", text: "v2" });

  // An open comment written before the call (e.g. while the agent applied the previous batch) returns at once.
  const early = JSON.parse(textOf(await client.callTool({ name: "wait_for_comments", arguments: { id: published.id, timeout_seconds: 5 } })));
  assert.deepEqual(early.map((c: { body: string }) => c.body), ["Smaller"]);
  // With after_comment_id only newer comments count.
  const timeout = textOf(await client.callTool({ name: "wait_for_comments", arguments: { id: published.id, after_comment_id: early[0].id, timeout_seconds: 1 } }));
  assert.match(timeout, /No new comment/);

  // Bad input is reported, not silently accepted.
  const untitled = (await client.callTool({ name: "publish_artifact", arguments: { html: "<p>x</p>" } })) as TextResult;
  assert.equal(untitled.isError, true);
  assert.match(untitled.content[0].text, /needs a title/);
  const otherId = parsePublished(other).id;
  const foreign = await fetch(`${base}/api/artifacts/${otherId}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "elsewhere" }) });
  const foreignId = (await foreign.json()).id;
  const partly = textOf(await client.callTool({ name: "resolve_comments", arguments: { id: published.id, comment_ids: [early[0].id, foreignId, 99999] } }));
  assert.match(partly, new RegExp(`^Resolved 1 comment\\(s\\): ${early[0].id}\\.\nUnknown comment ids on artifact ${published.id}: ${foreignId}, 99999\\.`));
  const none = (await client.callTool({ name: "resolve_comments", arguments: { id: published.id, comment_ids: [foreignId] } })) as TextResult;
  assert.equal(none.isError, true);
  assert.match(none.content[0].text, /Nothing resolved/);
  const unknownArtifact = (await client.callTool({ name: "resolve_comments", arguments: { id: "unbekannt123", comment_ids: [1] } })) as TextResult;
  assert.equal(unknownArtifact.isError, true);
  assert.match(unknownArtifact.content[0].text, /404: Artifact unbekannt123 not found/);
  // Viewer URLs work as ids.
  const byUrl = textOf(await client.callTool({ name: "read_comments", arguments: { id: `${base}/a/${otherId}?v=1` } }));
  assert.match(byUrl, /elsewhere/);

  await client.close();
});

test("stdio MCP serves 2025-era clients too", async (t) => {
  const client = new Client({ name: "legacy-agent", version: "1.0.0" }); // default: plain initialize handshake
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "mcp"], env, cwd: dataDir, stderr: "pipe" }),
  );
  assert.match(client.getNegotiatedProtocolVersion() ?? "", /^2025-/);
  const res = await client.callTool({ name: "publish_artifact", arguments: { html: "<p>alt</p>", title: "Legacy" } });
  const { id } = res.structuredContent as { id: string };
  const meta = await (await fetch(`${base}/api/artifacts/${id}`)).json();
  assert.equal(meta.versions[0].agent, "legacy-agent");
  await client.close();
});

test("stdio MCP files artifacts under the agent's git repository and lists that project by default", async (t) => {
  const repo = join(dataDir, "shop");
  mkdirSync(join(repo, ".git"), { recursive: true });
  mkdirSync(join(repo, "src"));
  const client = new Client({ name: "repo-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(
    new StdioClientTransport({ command: process.execPath, args: [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), "mcp"], env, cwd: join(repo, "src"), stderr: "pipe" }),
  );
  const list = async (args = {}) => textOf(await client.callTool({ name: "list_artifacts", arguments: args }));
  // [title, project] of each listed artifact.
  const listed = (t: string) => [...t.matchAll(/^\w+ "([^"]*)" (\S+) v\d+ /gm)].map((m) => [m[1], m[2]]);

  assert.match(await list(), /^No artifacts in project "shop"\. Pass all_projects: true/);

  const cartText = textOf(await client.callTool({ name: "publish_artifact", arguments: { html: "<p>cart</p>", title: "Cart" } }));
  // Open comments and errors of "Demo" belong to another project: no note here.
  assert.doesNotMatch(cartText, /Note:/);
  const cartId = parsePublished(cartText).id;
  assert.deepEqual(listed(await list()), [["Cart", "shop"]]);
  await fetch(`${base}/api/artifacts/${cartId}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "Cheaper" }) });
  const noted = textOf(await client.callTool({ name: "read_artifact", arguments: { id: cartId } }));
  assert.match(noted, /open user comments – "Cart" \(id \w+\): 1\./);
  assert.doesNotMatch(noted, /Demo/);
  const all = await list({ all_projects: true });
  assert.match(all, /^Artifacts of all projects/);
  assert.match(all, /^\w+ "Cart" shop v1 updated [\d-]+ [\d:]+ – 1 open comment\(s\)$/m);
  assert.ok(listed(all).some(([title, project]) => title === "Demo" && project === basename(dataDir)));

  // Archived artifacts leave the notes, the list and search, but still open by id.
  const archive = (archived: boolean) =>
    fetch(`${base}/api/artifacts/${cartId}/archive`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ archived }) });
  await archive(true);
  const archivedRead = textOf(await client.callTool({ name: "read_artifact", arguments: { id: cartId } }));
  assert.match(archivedRead, /^# Cart/);
  assert.doesNotMatch(archivedRead, /Note:/);
  assert.match(await list(), /^No artifacts in project "shop"/);
  assert.doesNotMatch(await list({ all_projects: true }), /"Cart"/);
  const archivedSearch = (await client.callTool({ name: "search_artifacts", arguments: { query: "cart" } })).structuredContent as { hits: unknown[] };
  assert.deepEqual(archivedSearch.hits, []);
  await archive(false);

  // The list is cut off to protect the agent's context, and says so.
  for (let i = 0; i < 100; i++) {
    await fetch(`${base}/api/artifacts`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ html: `<p>${i}</p>`, title: `Bulk ${i}`, project: "shop" }) });
  }
  const first = await list();
  assert.equal(listed(first).length, 20);
  assert.match(first, /Only the 20 most recently updated are listed\. Pass limit \(max 100\) for more/);
  const long = await list({ limit: 100 });
  assert.equal(listed(long).length, 100);
  assert.match(long, /Only the 100 most recently updated are listed\. Find older ones with search_artifacts\.$/);
  assert.equal(((await client.callTool({ name: "list_artifacts", arguments: { limit: 101 } })) as TextResult).isError, true);

  // Search finds the old artifact again, limited to the project unless asked otherwise.
  type Searched = { hits: Array<{ title: string; snippet: string; url: string }>; project?: string; note?: string };
  const search = async (args: Record<string, unknown>) => (await client.callTool({ name: "search_artifacts", arguments: args })).structuredContent as Searched;
  const cart = await search({ query: "cart" });
  assert.equal(cart.project, "shop");
  assert.deepEqual(cart.hits.map((h) => h.title), ["Cart"]);
  assert.match(cart.hits[0].snippet, /«Cart»/);
  assert.deepEqual((await search({ query: "Bulk" })).hits.length, 10);
  const other = await search({ query: "other" });
  assert.deepEqual(other.hits, []);
  assert.match(other.note ?? "", /all_projects: true/);
  assert.deepEqual((await search({ query: "other", all_projects: true })).hits.map((h) => h.title), ["Other"]);
  const short = (await client.callTool({ name: "search_artifacts", arguments: { query: "ab" } })) as TextResult;
  assert.equal(short.isError, true);
  assert.match(short.content[0].text, /at least 3 characters/);
  await client.close();
});

test("HTTP MCP endpoint (2026-07-28 client)", async (t) => {
  const client = new Client({ name: "http-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  assert.equal(client.getNegotiatedProtocolVersion(), "2026-07-28");
  const res = parsePublished(textOf(await client.callTool({ name: "publish_artifact", arguments: { html: "<p>über HTTP</p>", title: "HTTP" } })));
  assert.equal(res.version, 1);
  const rel = (await client.callTool({ name: "publish_artifact", arguments: { path: "relativ.html" } })) as TextResult;
  assert.equal(rel.isError, true);
  assert.match(rel.content[0].text, /absolute/);

  // Over HTTP, path must not turn into a way to read arbitrary local files.
  writeFileSync(join(dataDir, "secret.txt"), "token=abc");
  symlinkSync(join(dataDir, "secret.txt"), join(dataDir, "secret-link.html"));
  mkdirSync(join(dataDir, "folder.html"));
  writeFileSync(join(dataDir, "huge.html"), Buffer.alloc(10 * 1024 * 1024 + 1, "a"));
  for (const path of ["secret.txt", "secret-link.html", "folder.html", "huge.html"]) {
    const res = (await client.callTool({ name: "publish_artifact", arguments: { path: join(dataDir, path), title: "Leak" } })) as TextResult;
    assert.equal(res.isError, true, path);
    assert.doesNotMatch(res.content[0].text, /token=abc/);
  }
  const page = parsePublished(textOf(await client.callTool({ name: "publish_artifact", arguments: { path: join(dataDir, "page.html"), title: "File" } })));
  assert.equal(page.version, 1);
  const save = (await client.callTool({ name: "read_artifact", arguments: { id: res.id, save_to: join(dataDir, "http.html") } })) as TextResult;
  assert.equal(save.isError, true);
  assert.match(save.content[0].text, /only available over stdio/);

  // Without a project, notes cover artifacts updated or commented on in the last 24 hours.
  const demo = (await (await fetch(`${base}/api/artifacts`)).json()).find((a: { title: string }) => a.title === "Demo");
  await fetch(`${base}/api/artifacts/${demo.id}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "Darker" }) });
  const hinted = () => client.callTool({ name: "read_comments", arguments: { id: res.id } }).then(textOf);
  assert.match(await hinted(), new RegExp(`"Demo" \\(id ${demo.id}\\)`));
  const { DatabaseSync } = await import("node:sqlite");
  const db = new DatabaseSync(join(dataDir, "artifacts.db"));
  db.prepare("UPDATE artifacts SET updated_at = '2020-01-01T00:00:00.000Z' WHERE id = ?").run(demo.id);
  db.prepare("UPDATE comments SET created_at = '2020-01-01T00:00:00.000Z' WHERE artifact_id = ?").run(demo.id);
  db.close();
  assert.doesNotMatch(await hinted(), /"Demo"/);
  await client.close();
});

test("wait_for_comments says on timeout whether the page is open and holds drafts", async (t) => {
  const client = new Client({ name: "http-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const { id } = parsePublished(textOf(await client.callTool({ name: "publish_artifact", arguments: { html: "<p>Entwurf</p>", title: "Presence" } })));
  const wait = async () => textOf(await client.callTool({ name: "wait_for_comments", arguments: { id, timeout_seconds: 1 } }));
  const report = (json: Record<string, unknown>) =>
    fetch(`${base}/api/artifacts/${id}/presence`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });

  assert.match(await wait(), /^No new comment within 1 s \(after_comment_id=0\)\. The page is not open in the viewer – give the user the URL or ask them in the chat\.$/m);

  await report({ viewer: "tab-1", version: 1, visible: true, drafts: 2 });
  assert.match(await wait(), /The page is open in 1 viewer \(v1, visible\) with 2 unsent drafts – wait again\./);

  await report({ viewer: "tab-1", version: 1, visible: false, drafts: 0 });
  assert.match(await wait(), /The page is open in 1 viewer \(v1, in a background tab\) with no unsent drafts – the user may be busy elsewhere: wait again or ask them in the chat\./);

  // The progress heartbeat carries the same short status.
  const messages: string[] = [];
  await client.callTool({ name: "wait_for_comments", arguments: { id, timeout_seconds: 2 } }, { onprogress: (p) => messages.push(p.message ?? "") });
  assert.match(messages[0], /^Waiting for comments in the viewer \(\d+\/2 s\) – open in 1 viewer \(v1, in a background tab\) with no unsent drafts$/);
  await client.close();
});

test("ask_user publishes a question page; wait_for_comments and read_comments return the answers as JSON", async (t) => {
  const client = new Client({ name: "http-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const questions = [
    { type: "choice", id: "layout", label: "Which layout?", required: true, options: [{ label: "Draft A", value: "a", html: "<h1>A</h1>" }, { label: "Draft B", value: "b" }] },
    { type: "rank", id: "prio", label: "Priorities", options: [{ label: "Speed" }, { label: "Price" }] },
    { type: "scale", id: "budget", label: "Budget", min: 0, max: 100, step: 10 },
  ];
  const asked = await client.callTool({ name: "ask_user", arguments: { title: "Landing page", questions, intro_html: "<p>Two drafts</p>" } });
  const { id, version, url, next_step } = asked.structuredContent as { id: string; version: number; url: string; next_step: string };
  assert.equal(version, 1);
  assert.match(textOf(asked), new RegExp(`^Published: "Landing page" v1\\nURL: ${url}`));
  assert.match(next_step, new RegExp(`call wait_for_comments with id "${id}"`));
  const html = await (await fetch(`${base}/api/artifacts/${id}/latest`)).text();
  assert.match(html, /<h1>Landing page<\/h1>\n<div class="intro"><p>Two drafts<\/p><\/div>/);
  assert.match(html, /name="q-layout" value="b"/);

  // The user answers in the page and adds a comment; the viewer sends both at once.
  const waiting = client.callTool({ name: "wait_for_comments", arguments: { id, timeout_seconds: 10 } });
  await new Promise((r) => setTimeout(r, 300));
  const answers = {
    layout: { value: "b", label: "Which layout? Draft B" },
    prio: { value: ["Price", "Speed"], label: "Priorities: 1. Price  2. Speed" },
    budget: { value: 40 },
  };
  await fetch(`${base}/api/artifacts/${id}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ body: "B, but darker", answers }) });
  // Without a project (HTTP), the result may end with notes about other artifacts.
  const comments = (result: unknown) => JSON.parse(textOf(result).split("\n\n---\n")[0]);
  const [comment] = comments(await waiting);
  assert.equal(comment.body, "B, but darker");
  assert.deepEqual(comment.answers, { layout: "b", prio: ["Price", "Speed"], budget: 40 });
  const [read] = comments(await client.callTool({ name: "read_comments", arguments: { id } }));
  assert.deepEqual(read.answers, comment.answers);

  // A choice from a custom page arrives the same way, as its text.
  await fetch(`${base}/api/artifacts/${id}/comments`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ answers: { draft: { value: "Draft B", label: "Draft B" } } }) });
  const [, choice] = comments(await client.callTool({ name: "read_comments", arguments: { id } }));
  assert.deepEqual(choice.answers, { draft: "Draft B" });

  // With id, a new version of the same page; invalid questions are reported.
  const again = await client.callTool({ name: "ask_user", arguments: { id: url, title: "Landing page", questions: questions.slice(1) } });
  assert.equal((again.structuredContent as { version: number }).version, 2);
  const twice = (await client.callTool({ name: "ask_user", arguments: { title: "Twice", questions: [questions[1], questions[1]] } })) as TextResult;
  assert.equal(twice.isError, true);
  assert.match(twice.content[0].text, /"prio" is used twice/);
  const badType = (await client.callTool({ name: "ask_user", arguments: { title: "Bad", questions: [{ type: "dropdown", id: "x", label: "X" }] } })) as TextResult;
  assert.equal(badType.isError, true);
  // The declared schema is flat; each question is still checked against its type.
  const noOptions = (await client.callTool({ name: "ask_user", arguments: { title: "Bad", questions: [{ type: "choice", id: "x", label: "X" }] } })) as TextResult;
  assert.equal(noOptions.isError, true);
  assert.match(noOptions.content[0].text, /Question 1 \("x"\): options/);
  const noRange = (await client.callTool({ name: "ask_user", arguments: { title: "Bad", questions: [{ type: "text", id: "a", label: "A" }, { type: "scale", id: "s", label: "S", max: 5 }] } })) as TextResult;
  assert.match(noRange.content[0].text, /Question 2 \("s"\): min/);
  const badId = (await client.callTool({ name: "ask_user", arguments: { title: "Bad", questions: [{ type: "text", id: 'a"b', label: "A" }] } })) as TextResult;
  assert.equal(badId.isError, true);
  // Every session pays for the schema: keep it small.
  const askTool = (await client.listTools()).tools.find((x) => x.name === "ask_user")!;
  assert.ok(JSON.stringify(askTool).length < 3000, `ask_user schema is ${JSON.stringify(askTool).length} characters`);
  await client.close();
});

test("HTTP MCP endpoint serves 2025-era clients (initialize handshake)", async () => {
  const post = (body: unknown) =>
    fetch(`${base}/mcp`, {
      method: "POST",
      headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
      body: JSON.stringify(body),
    });
  const init = await post({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "legacy", version: "1" } },
  });
  assert.equal(init.status, 200);
  const initBody = await init.text();
  assert.match(initBody, /"protocolVersion":"2025-06-18"/);
  assert.match(initBody, /Two ways to use it/);
  const list = await (await post({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} })).text();
  assert.match(list, /publish_artifact/);
});

test("HTTP MCP endpoint rejects foreign origins", async () => {
  const res = await fetch(`${base}/mcp`, {
    method: "POST",
    headers: { "content-type": "application/json", origin: "https://evil.example" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} }),
  });
  assert.equal(res.status, 403);
});

test("push_data sends live data to a page, replaces or appends, and answers briefly", async (t) => {
  const client = new Client({ name: "data-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
  t.after(() => client.close());
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`)));
  const tool = (await client.listTools()).tools.find((x) => x.name === "push_data")!;
  assert.deepEqual(tool.inputSchema.required, ["id", "data"]);

  const { id } = parsePublished(textOf(await client.callTool({ name: "publish_artifact", arguments: { html: "<ul id=log></ul>", title: "Live" } })));
  const push = (args: Record<string, unknown>) => client.callTool({ name: "push_data", arguments: { id, ...args } }) as Promise<TextResult>;
  assert.match(textOf(await push({ data: { done: 3, total: 10 } })), /^Pushed "default"\./);
  assert.match(textOf(await push({ key: "log", data: "step 1", mode: "append" })), /^Appended to "log" \(1 items\)\./);
  assert.match(textOf(await push({ key: "log", data: "step 2", mode: "append" })), /^Appended to "log" \(2 items\)\./);
  assert.deepEqual(await (await fetch(`${base}/api/artifacts/${id}/data`)).json(), { default: { done: 3, total: 10 }, log: ["step 1", "step 2"] });

  const missing = await push({ key: "x" });
  assert.equal(missing.isError, true);
  assert.match(textOf(missing), /data/);
  const badKey = await push({ key: "no spaces", data: 1 });
  assert.equal(badKey.isError, true);
  assert.match(textOf(badKey), /Invalid data key/);
  const tooLarge = await push({ data: "x".repeat(1024 * 1024) });
  assert.equal(tooLarge.isError, true);
  assert.match(textOf(tooLarge), /413: Data is larger than 1 MB/);
  // Viewer URLs work as ids.
  assert.match(textOf(await client.callTool({ name: "push_data", arguments: { id: `${base}/a/${id}`, data: 0 } })), /^Pushed/);
  await client.close();
});
