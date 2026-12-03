import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { serve } from "@hono/node-server";
import { Client, StreamableHTTPClientTransport } from "@modelcontextprotocol/client";
import { Bus, createRawApp, createViewerApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { Presence } from "../src/presence.ts";
import { findChrome, NO_CHROME, Screenshots, type CaptureOptions } from "../src/screenshots.ts";
import { fileBlobs, openSql } from "../src/storage-node.ts";
import { Store } from "../src/store.ts";

/** Stands in for Chrome: returns a fixed "JPEG" and records what it was asked for. */
class FakeScreenshots extends Screenshots {
  calls: CaptureOptions[] = [];
  keys: Array<string | undefined> = [];
  constructor() {
    super("/fake/chrome");
  }
  override async capture(opts: CaptureOptions, cacheKey?: string): Promise<Buffer> {
    this.calls.push(opts);
    this.keys.push(cacheKey);
    return Buffer.from([0xff, 0xd8, 0xff, 0xe0, this.calls.length]);
  }
}

function setup(screenshots: Screenshots, overrides: Partial<Config> = {}) {
  const dataDir = mkdtempSync(join(tmpdir(), "artefacts-shots-"));
  const cfg: Config = { host: "127.0.0.1", viewerPort: 4400, rawPort: 4401, dataDir, frameAncestors: [], ...overrides };
  const store = new Store(openSql(dataDir), fileBlobs(dataDir));
  const viewer = createViewerApp(cfg, store, new Bus(), new Presence(), screenshots);
  const raw = createRawApp(cfg, store);
  const host = `127.0.0.1:${cfg.viewerPort}`;
  const request = async (url: string | URL | Request, init?: RequestInit) => {
    const req = new Request(url, init);
    req.headers.set("host", host);
    return viewer.request(req);
  };
  const call = (path: string, json?: unknown) =>
    request(`http://${host}${path}`, json === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) });
  const mcp = async () => {
    const client = new Client({ name: "test-agent", version: "1.0.0" }, { versionNegotiation: { mode: "auto" } });
    await client.connect(new StreamableHTTPClientTransport(new URL(`http://${host}/mcp`), { fetch: request }));
    return client;
  };
  return { cfg, store, viewer, raw, call, mcp };
}

type Content = Array<{ type: string; text?: string; data?: string; mimeType?: string }>;
const contentOf = (r: unknown) => (r as { content: Content }).content;
const images = (r: unknown) => contentOf(r).filter((c) => c.type === "image");

// A rectangle around the heading and an arrow pointing at it, drawn at 390 × 700 after scrolling 50 px.
const drawing = {
  width: 390,
  height: 700,
  scroll: { x: 0, y: 50 },
  shapes: [
    { type: "rect", x: 0.1, y: 0.1, w: 0.5, h: 0.2, element: { selector: "h1", text: "Hello" } },
    { type: "arrow", x1: 0.9, y1: 0.9, x2: 0.6, y2: 0.25 },
  ],
};

test("findChrome: ARTIFACTS_CHROME, then the usual paths and names on PATH", () => {
  const files = (...paths: string[]) => (p: string) => paths.includes(p);
  assert.equal(findChrome({ ARTIFACTS_CHROME: "/opt/chrome/chrome" }, "linux", files("/opt/chrome/chrome")), "/opt/chrome/chrome");
  // An explicit choice that does not exist is not replaced by another browser.
  assert.equal(findChrome({ ARTIFACTS_CHROME: "/opt/missing", PATH: "/usr/bin" }, "linux", files("/usr/bin/chromium")), null);
  assert.equal(findChrome({ ARTIFACTS_CHROME: "0", PATH: "/usr/bin" }, "linux", files("/usr/bin/chromium")), null);
  assert.equal(findChrome({ ARTIFACTS_CHROME: "brave", PATH: "/bin:/usr/bin" }, "linux", files("/usr/bin/brave")), "/usr/bin/brave");
  // Names in order of preference, each looked up along PATH.
  assert.equal(findChrome({ PATH: "/snap/bin:/usr/bin" }, "linux", files("/usr/bin/chromium", "/snap/bin/chromium-browser")), "/usr/bin/chromium");
  assert.equal(findChrome({ PATH: "/snap/bin:/usr/bin" }, "linux", files("/usr/bin/google-chrome", "/usr/bin/chromium")), "/usr/bin/google-chrome");
  const mac = "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  assert.equal(findChrome({ PATH: "/usr/bin" }, "darwin", files(mac, "/usr/bin/chromium")), mac);
  assert.equal(findChrome({ PATH: "/usr/bin" }, "darwin", files("/usr/bin/chromium")), "/usr/bin/chromium");
  assert.equal(findChrome({ PATH: "/usr/bin" }, "linux", files()), null);
  assert.equal(findChrome({}, "linux", files("/usr/bin/chromium")), null);
});

test("without Chrome the API answers 501 and the tools leave screenshots out", async (t) => {
  const shots = new Screenshots(null);
  assert.equal(shots.available, false);
  await assert.rejects(shots.capture({ url: "about:blank", width: 1280, height: 800 }), { message: NO_CHROME });

  const { call, mcp } = setup(shots);
  const a = await (await call("/api/artifacts", { html: "<h1>Hello</h1>", title: "Plain" })).json();
  const res = await call(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.equal(res.status, 501);
  assert.equal((await res.json()).error, NO_CHROME);
  assert.equal((await call(`/api/artifacts/${a.id}/versions/7/screenshot`)).status, 404);

  const client = await mcp();
  t.after(() => client.close());
  // By default, nothing is said about screenshots; asked for one, the agent learns why there is none.
  const published = await client.callTool({ name: "publish_artifact", arguments: { id: a.id, html: "<h1>Hi</h1>" } });
  assert.deepEqual(contentOf(published).map((c) => c.type), ["text"]);
  assert.doesNotMatch(contentOf(published)[0].text!, /Chrome/);
  const asked = await client.callTool({ name: "read_artifact", arguments: { id: a.id, screenshot: "both" } });
  assert.deepEqual(contentOf(asked).map((c) => c.type), ["text", "text"]);
  assert.equal(contentOf(asked)[1].text, NO_CHROME);

  // A drawing comes as shapes in page pixels, with the element under each one.
  await call(`/api/artifacts/${a.id}/comments`, { body: "This", version: 1, annotation: drawing });
  const read = await client.callTool({ name: "read_comments", arguments: { id: a.id } });
  assert.equal(images(read).length, 0);
  const [comment] = JSON.parse(contentOf(read)[0].text!.split("\n\n---")[0]);
  assert.deepEqual(comment.drawing, {
    viewport: "390x700",
    shapes: [
      { rect: [39, 120, 195, 140], element: { selector: "h1", text: "Hello" } },
      { arrow: [351, 680, 234, 225] },
    ],
  });
});

test("drawings are stored with the comment, cleaned up and validated", async () => {
  const { call } = setup(new FakeScreenshots());
  const a = await (await call("/api/artifacts", { html: "<h1>Hello</h1>", title: "Drawn" })).json();
  const post = async (annotation: unknown) => (await (await call(`/api/artifacts/${a.id}/comments`, { body: "x", annotation })).json()).annotation;

  assert.deepEqual(await post(drawing), drawing);
  // Out-of-range numbers are clamped, unknown shapes and fields dropped, coordinates rounded.
  const cleaned = await post({
    width: 99999, height: 640.4, scroll: { x: -5, y: 12.7 }, extra: true,
    shapes: [{ type: "rect", x: 0.123456789, y: -3, w: 9, h: 0.2, color: "blue" }, { type: "circle", r: 1 }, null],
  });
  assert.deepEqual(cleaned, { width: 2560, height: 640, scroll: { x: 0, y: 13 }, shapes: [{ type: "rect", x: 0.1235, y: -0.5, w: 1.5, h: 0.2 }] });
  // Without usable shapes or a viewport there is no drawing.
  assert.equal(await post({ width: 1280, height: 800, scroll: { x: 0, y: 0 }, shapes: [] }), null);
  assert.equal(await post({ width: 10, height: 800, shapes: drawing.shapes }), null);
  assert.equal(await post("rect"), null);
  // At most 20 shapes.
  assert.equal((await post({ ...drawing, shapes: Array(30).fill(drawing.shapes[1]) })).shapes.length, 20);

  const meta = await (await call(`/api/artifacts/${a.id}`)).json();
  assert.deepEqual(meta.comments[0].annotation, drawing);
  assert.equal(meta.comments[3].annotation, null);
  // A comment without a drawing has no drawing screenshot; nor does one of another artifact.
  const plain = await (await call(`/api/artifacts/${a.id}/comments`, { body: "plain" })).json();
  assert.equal((await call(`/api/artifacts/${a.id}/comments/${plain.id}/screenshot`)).status, 404);
  const b = await (await call("/api/artifacts", { html: "<p>b</p>", title: "Other" })).json();
  assert.equal((await call(`/api/artifacts/${b.id}/comments/${meta.comments[0].id}/screenshot`)).status, 404);
});

test("a drawing needs no text", async () => {
  const { call } = setup(new FakeScreenshots());
  const a = await (await call("/api/artifacts", { html: "<h1>Hello</h1>", title: "Drawn" })).json();
  const res = await call(`/api/artifacts/${a.id}/comments`, { body: "", annotation: drawing });
  assert.equal(res.status, 201);
  assert.deepEqual((await res.json()).annotation, drawing);
  // Without text, answers or a usable drawing, a comment is still empty.
  assert.equal((await call(`/api/artifacts/${a.id}/comments`, { body: "", annotation: { ...drawing, shapes: [] } })).status, 400);
});

test("screenshots show the page with its live data", async () => {
  const shots = new FakeScreenshots();
  const { call, viewer } = setup(shots);
  const a = await (await call("/api/artifacts", { html: "<ul id=log></ul>", title: "Live" })).json();
  const put = (key: string, data: unknown) =>
    viewer.request(`http://127.0.0.1:4400/api/artifacts/${a.id}/data/${key}`, { method: "PUT", headers: { host: "127.0.0.1:4400", "content-type": "application/json" }, body: JSON.stringify({ data }) });

  // Without data the page is rendered as it is.
  await call(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.equal(shots.calls[0].data, undefined);

  assert.equal((await put("log", ["built"])).status, 200);
  await put("progress", 0.5);
  await call(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.deepEqual(shots.calls[1].data, { log: ["built"], progress: 0.5 });
  // New data means a new picture: the cache key changes with the data.
  assert.notEqual(shots.keys[1], shots.keys[0]);
  await call(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.equal(shots.keys[2], shots.keys[1]);
  await put("log", ["built", "tested"]);
  await call(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.notEqual(shots.keys[3], shots.keys[2]);
});

test("a service listening on all addresses renders its pages over loopback", async () => {
  const shots = new FakeScreenshots();
  const { call } = setup(shots, { host: "0.0.0.0" });
  const a = await (await call("/api/artifacts", { html: "<h1>Hello</h1>", title: "Wide" })).json();
  assert.equal((await call(`/api/artifacts/${a.id}/versions/1/screenshot`)).status, 200);
  assert.match(shots.calls[0].url, new RegExp(`^http://127\\.0\\.0\\.1:4401/raw/${a.id}/1\\?c=`));
});

test("MCP results carry screenshots and drawings as image content", async (t) => {
  const shots = new FakeScreenshots();
  const { call, mcp, cfg } = setup(shots);
  const client = await mcp();
  t.after(() => client.close());
  const tools = (await client.listTools()).tools;
  assert.match(tools.find((x) => x.name === "publish_artifact")!.description!, /images cost context, screenshot "none" skips them/);

  // publish_artifact: a desktop screenshot by default, of the raw URL, so the page's CSP applies.
  const published = await client.callTool({ name: "publish_artifact", arguments: { html: "<h1>Hello</h1>", title: "Shot" } });
  const id = (published.structuredContent as { id: string }).id;
  assert.deepEqual(contentOf(published).map((c) => c.type), ["text", "text", "image"]);
  assert.equal(contentOf(published)[1].text, "Screenshot of v1, 1280 px wide:");
  assert.deepEqual(images(published)[0], { type: "image", mimeType: "image/jpeg", data: Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1]).toString("base64") });
  assert.match(shots.calls[0].url, new RegExp(`^http://127\\.0\\.0\\.1:${cfg.rawPort}/raw/${id}/1\\?c=`));
  assert.deepEqual({ ...shots.calls[0], url: "" }, { url: "", width: 1280, height: 800, full: false });

  const v2 = await client.callTool({ name: "publish_artifact", arguments: { id, html: "<h1>Hello again</h1>", screenshot: "both", full_page: true } });
  assert.equal(images(v2).length, 2);
  assert.deepEqual(shots.calls.slice(1).map(({ width, height, full }) => [width, height, full]), [[1280, 800, true], [390, 844, true]]);
  const none = await client.callTool({ name: "publish_artifact", arguments: { id, html: "<h1>Third</h1>", screenshot: "none" } });
  assert.equal(images(none).length, 0);

  // read_artifact: a desktop screenshot by default too, none when asked for none.
  assert.equal(images(await client.callTool({ name: "read_artifact", arguments: { id } })).length, 1);
  assert.equal(images(await client.callTool({ name: "read_artifact", arguments: { id, screenshot: "none" } })).length, 0);
  const mobile = await client.callTool({ name: "read_artifact", arguments: { id, version: 2, screenshot: "mobile" } });
  assert.equal(images(mobile).length, 1);
  assert.equal(contentOf(mobile).at(-2)!.text, "Screenshot of v2, 390 px wide:");

  // A comment with a drawing comes back with the version it was drawn on, at
  // the user's width and scroll position, with the shapes (no elements) on top.
  await call(`/api/artifacts/${id}/comments`, { body: "Not like this", version: 2, annotation: drawing });
  await call(`/api/artifacts/${id}/comments`, { body: "And no drawing here" });
  shots.calls = [];
  const waited = await client.callTool({ name: "wait_for_comments", arguments: { id, timeout_seconds: 1 } });
  assert.deepEqual(contentOf(waited).map((c) => c.type), ["text", "text", "image"]);
  assert.match(contentOf(waited)[1].text!, /^Comment \d+: the user's drawing on v2$/);
  assert.equal(shots.calls.length, 1);
  assert.match(shots.calls[0].url, new RegExp(`/raw/${id}/2\\?c=`));
  assert.deepEqual({ ...shots.calls[0], url: "" }, {
    url: "", width: 390, height: 700, scroll: { x: 0, y: 50 },
    shapes: [{ type: "rect", x: 0.1, y: 0.1, w: 0.5, h: 0.2 }, { type: "arrow", x1: 0.9, y1: 0.9, x2: 0.6, y2: 0.25 }],
  });
  assert.equal(images(await client.callTool({ name: "read_comments", arguments: { id } })).length, 1);
});

/** Width and height of a baseline or progressive JPEG, from its SOF segment. */
function jpegSize(buf: Buffer): { width: number; height: number } {
  assert.equal(buf.readUInt16BE(0), 0xffd8, "not a JPEG");
  for (let i = 2; i < buf.length; ) {
    const marker = buf.readUInt16BE(i);
    if (marker === 0xffc0 || marker === 0xffc2) return { height: buf.readUInt16BE(i + 5), width: buf.readUInt16BE(i + 7) };
    i += 2 + buf.readUInt16BE(i + 2);
  }
  throw new Error("no SOF segment");
}

const chrome = findChrome();
test("real Chrome renders versions and drawings", { skip: chrome ? false : "no Chrome or Chromium found", timeout: 90_000 }, async (t) => {
  const port = 20000 + Math.floor(Math.random() * 20000);
  const shots = new Screenshots(chrome);
  const { viewer, raw, cfg } = setup(shots, { viewerPort: port, rawPort: port + 1 });
  const servers = [serve({ fetch: viewer.fetch, port: cfg.viewerPort, hostname: "127.0.0.1" }), serve({ fetch: raw.fetch, port: cfg.rawPort, hostname: "127.0.0.1" })];
  t.after(() => {
    shots.close();
    for (const s of servers) s.close();
  });
  const base = `http://127.0.0.1:${port}`;
  const post = async (path: string, json: unknown) =>
    (await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) })).json();
  const shot = async (path: string) => {
    const res = await fetch(`${base}${path}`);
    assert.equal(res.status, 200, await res.clone().text());
    assert.equal(res.headers.get("content-type"), "image/jpeg");
    return Buffer.from(await res.arrayBuffer());
  };

  const html = `<!doctype html><meta name="viewport" content="width=device-width">
    <style>body { margin: 0; font: 18px/1.5 system-ui; } section { box-sizing: border-box; height: 640px; overflow: hidden; padding: 40px; } section:nth-child(odd) { background: #eef; }</style>
    ${Array.from({ length: 6 }, (_, i) => `<section><h2>Section ${i + 1}</h2><p>${"Some text to render. ".repeat(40)}</p></section>`).join("")}`;
  const a = await post("/api/artifacts", { html, title: "Tall page" });

  const desktop = await shot(`/api/artifacts/${a.id}/versions/1/screenshot`);
  assert.deepEqual(jpegSize(desktop), { width: 1280, height: 800 });
  assert.ok(desktop.length < 150 * 1024, `desktop screenshot is ${desktop.length} bytes`);
  assert.deepEqual(jpegSize(await shot(`/api/artifacts/${a.id}/versions/1/screenshot?width=390`)), { width: 390, height: 844 });
  // The whole page, scaled down to 1568 px high when it is longer.
  const full = await shot(`/api/artifacts/${a.id}/versions/1/screenshot?full=true`);
  const fullSize = jpegSize(full);
  assert.ok(fullSize.height > 800 && fullSize.height <= 1568, `full page is ${fullSize.height} px high`);
  assert.ok(fullSize.width <= 1280 && Math.abs(fullSize.width / fullSize.height - 1280 / 3840) < 0.01, `full page is ${fullSize.width}x${fullSize.height}`);
  assert.ok(full.length < 150 * 1024, `full-page screenshot is ${full.length} bytes`);
  // Versions never change, so the second request comes from the cache.
  assert.ok(desktop.equals(await shot(`/api/artifacts/${a.id}/versions/1/screenshot?width=1280`)));

  const c = await post(`/api/artifacts/${a.id}/comments`, { body: "Here", annotation: { ...drawing, scroll: { x: 0, y: 900 } } });
  const drawn = await shot(`/api/artifacts/${a.id}/comments/${c.id}/screenshot`);
  assert.deepEqual(jpegSize(drawn), { width: 390, height: 700 });
});
