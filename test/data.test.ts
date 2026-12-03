// Live data (push_data): storage, API, events, and the page API in public/frame.js.

import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInNewContext } from "node:vm";
import { Bus, createRawApp, createViewerApp } from "../src/app.ts";
import type { Config } from "../src/config.ts";
import { fileBlobs, openSql } from "../src/storage-node.ts";
import { MAX_DATA_BYTES, MAX_DATA_ITEMS, Store } from "../src/store.ts";

function setup() {
  const dataDir = mkdtempSync(join(tmpdir(), "artefacts-data-"));
  const cfg: Config = { host: "127.0.0.1", viewerPort: 4400, rawPort: 4401, dataDir, frameAncestors: [] };
  const store = new Store(openSql(dataDir), fileBlobs(dataDir));
  const bus = new Bus();
  const viewer = createViewerApp(cfg, store, bus);
  const raw = createRawApp(cfg, store);
  const call = (path: string, init: RequestInit & { json?: unknown } = {}) =>
    viewer.request(`http://127.0.0.1:4400${path}`, {
      ...init,
      headers: { host: "127.0.0.1:4400", "content-type": "application/json" },
      body: init.json !== undefined ? JSON.stringify(init.json) : init.body,
    });
  const publish = async () => (await (await call("/api/artifacts", { method: "POST", json: { html: "<p>live</p>", title: "Live" } })).json()).id as string;
  return { cfg, store, bus, raw, call, publish };
}

test("store: replace overwrites, append builds a list, data survives new versions", async () => {
  const { store, publish } = setup();
  const id = await publish();
  assert.deepEqual(await store.data(id), {});
  assert.deepEqual(await store.setData(id, "default", { done: 1 }, "replace"), { done: 1 });
  assert.deepEqual(await store.setData(id, "default", { done: 2 }, "replace"), { done: 2 });
  assert.deepEqual(await store.setData(id, "log", "a", "append"), ["a"]);
  assert.deepEqual(await store.setData(id, "log", ["b"], "append"), ["a", ["b"]]);
  // A value that is not a list starts a new one.
  assert.deepEqual(await store.setData(id, "default", 3, "append"), [3]);

  await store.publish({ id, html: "<p>v2</p>" });
  assert.deepEqual(await store.data(id), { default: [3], log: ["a", ["b"]] });
});

test("store: appending keeps the newest items within the item and size caps", async () => {
  const { store, publish } = setup();
  const id = await publish();
  for (let i = 0; i < MAX_DATA_ITEMS + 5; i++) await store.setData(id, "log", i, "append");
  const log = (await store.data(id)).log as number[];
  assert.equal(log.length, MAX_DATA_ITEMS);
  assert.deepEqual([log[0], log.at(-1)], [5, MAX_DATA_ITEMS + 4]);

  const big = "x".repeat(MAX_DATA_BYTES / 3);
  for (let i = 0; i < 4; i++) await store.setData(id, "big", big, "append");
  const kept = (await store.data(id)).big as string[];
  assert.equal(kept.length, 2);
  assert.ok(JSON.stringify(kept).length <= MAX_DATA_BYTES);
});

test("store: concurrent appends all land", async () => {
  const { store, publish } = setup();
  const id = await publish();
  await Promise.all(Array.from({ length: 20 }, (_, i) => store.setData(id, "log", i, "append")));
  assert.deepEqual(((await store.data(id)).log as number[]).sort((a, b) => a - b), Array.from({ length: 20 }, (_, i) => i));
});

test("API: put and get data, validation, deleting the artifact removes it", async () => {
  const { cfg, call, publish } = setup();
  const id = await publish();
  const put = (key: string, json: unknown) => call(`/api/artifacts/${id}/data/${key}`, { method: "PUT", json });

  let res = await put("progress", { data: { done: 3, total: 10 } });
  assert.equal(res.status, 200);
  assert.deepEqual(await res.json(), { key: "progress", mode: "replace" });
  res = await put("log", { data: "started", mode: "append" });
  assert.deepEqual(await res.json(), { key: "log", mode: "append", items: 1 });
  assert.deepEqual(await (await put("nothing", { data: null })).json(), { key: "nothing", mode: "replace" });

  assert.deepEqual(await (await call(`/api/artifacts/${id}/data`)).json(), { log: ["started"], nothing: null, progress: { done: 3, total: 10 } });
  assert.deepEqual(await (await call(`/api/artifacts/${id}/data/progress`)).json(), { done: 3, total: 10 });
  assert.equal((await call(`/api/artifacts/${id}/data/missing`)).status, 404);
  assert.equal((await call(`/api/artifacts/${id}/data/constructor`)).status, 404);

  assert.equal((await put("x", {})).status, 400); // no data
  assert.equal((await put("x", { data: 1, mode: "merge" })).status, 400);
  assert.equal((await put("bad%20key", { data: 1 })).status, 400);
  assert.equal((await put("x", { data: "x".repeat(MAX_DATA_BYTES) })).status, 413);
  assert.equal((await call("/api/artifacts/unbekannt123/data/x", { method: "PUT", json: { data: 1 } })).status, 404);
  assert.equal((await call("/api/artifacts/unbekannt123/data")).status, 404);

  await call(`/api/artifacts/${id}/archive`, { method: "POST", json: { archived: true } });
  assert.equal((await call(`/api/artifacts/${id}`, { method: "DELETE" })).status, 200);
  assert.equal((await openSql(cfg.dataDir).first<{ n: number }>("SELECT COUNT(*) AS n FROM data"))!.n, 0);
});

test("SSE: the artifact's stream carries data updates, the global stream does not", async () => {
  const { bus, call, publish } = setup();
  const id = await publish();
  const global: string[] = [];
  bus.onAny((_, e) => global.push(e.type));
  const ac = new AbortController();
  const res = await call(`/api/artifacts/${id}/events`, { signal: ac.signal });
  const reader = res.body!.getReader();
  const decoder = new TextDecoder();
  let buf = "";
  const readUntil = async (needle: string) => {
    while (!buf.includes(needle)) buf += decoder.decode((await reader.read()).value);
  };
  await readUntil("event: hello");
  await call(`/api/artifacts/${id}/data/log`, { method: "PUT", json: { data: "one", mode: "append" } });
  await call(`/api/artifacts/${id}/data/log`, { method: "PUT", json: { data: "two", mode: "append" } });
  await readUntil('"value":["one","two"]');
  assert.match(buf, /event: data\ndata: \{"type":"data","key":"log","value":\["one"\]\}/);
  ac.abort();
  await reader.cancel().catch(() => {});

  // The bus has the event, but /api/events drops it.
  const events = await call("/api/events", { signal: new AbortController().signal });
  const globalReader = events.body!.getReader();
  let globalBuf = "";
  while (!globalBuf.includes("event: hello")) globalBuf += decoder.decode((await globalReader.read()).value);
  await call(`/api/artifacts/${id}/data/log`, { method: "PUT", json: { data: "three", mode: "append" } });
  await call(`/api/artifacts/${id}/comments`, { method: "POST", json: { body: "next" } });
  while (!globalBuf.includes("event: comment")) globalBuf += decoder.decode((await globalReader.read()).value);
  assert.doesNotMatch(globalBuf, /event: data/);
  assert.ok(global.includes("data"));
  await globalReader.cancel().catch(() => {});
});

// --- The page API in public/frame.js, run against a minimal fake window ------

const VIEWER = "http://127.0.0.1:4400";

async function frameScript(): Promise<string> {
  const { raw } = setup();
  return (await raw.request("http://127.0.0.1:4401/_wa/frame.js", { headers: { host: "127.0.0.1:4401" } })).text();
}

type Api = { onData(key: unknown, callback?: unknown): () => void; data(key?: string): unknown };

/** Runs the frame script in a fake page; `inViewer: false` is a page opened on its own (↗ Tab). */
function fakePage(script: string, { inViewer = true, seeded }: { inViewer?: boolean; seeded?: unknown } = {}) {
  const listeners: Record<string, Array<(e: unknown) => void>> = {};
  const thrown: unknown[] = [];
  const window: Record<string, unknown> = {
    addEventListener: (type: string, fn: (e: unknown) => void) => (listeners[type] ??= []).push(fn),
    setTimeout: (fn: () => void) => {
      try {
        fn();
      } catch (e) {
        thrown.push(e);
      }
    },
  };
  window.window = window;
  window.parent = inViewer ? { postMessage() {} } : window;
  window.document = { addEventListener() {} };
  if (seeded !== undefined) window.__webArtefactsData = seeded;
  runInNewContext(script, window);
  const message = (data: unknown, { source = window.parent, origin = VIEWER } = {}) => {
    for (const fn of listeners.message ?? []) fn({ data, source, origin });
  };
  return { api: window.webArtefacts as Api, message, thrown };
}

test("frame.js: the served script knows the viewer's origins", async () => {
  const script = await frameScript();
  assert.match(script, /const VIEWER_ORIGINS = \["http:\/\/127\.0\.0\.1:4400","http:\/\/localhost:4400"\];/);
});

test("frame.js: onData gets the current value at once and every update, data reads the latest", async () => {
  const { api, message } = fakePage(await frameScript());
  const early: unknown[] = [];
  api.onData("progress", (v: unknown) => early.push(v));
  assert.equal(api.data("progress"), undefined);

  message({ type: "web-artefacts:data", values: { progress: 1, log: ["a"] } });
  message({ type: "web-artefacts:data", values: { progress: 2 } });
  assert.deepEqual(early, [1, 2]);
  assert.equal(api.data("progress"), 2);

  // Registered after the data arrived: called at once with the current value.
  const late: unknown[] = [];
  const stop = api.onData("log", (v: unknown) => late.push(v));
  assert.deepEqual(late, [["a"]]);
  stop();
  message({ type: "web-artefacts:data", values: { log: ["a", "b"] } });
  assert.deepEqual(late, [["a"]]);

  // Without a key: the "default" channel.
  const plain: unknown[] = [];
  api.onData((v: unknown) => plain.push(v));
  message({ type: "web-artefacts:data", values: { default: "hi" } });
  assert.deepEqual(plain, ["hi"]);
  assert.equal(api.data(), "hi");
  assert.throws(() => api.onData("x", "not a function"), { name: "TypeError" });
});

test("frame.js: data only comes from the viewer that embeds the page", async () => {
  const { api, message } = fakePage(await frameScript());
  const got: unknown[] = [];
  api.onData("k", (v: unknown) => got.push(v));
  message({ type: "web-artefacts:data", values: { k: "foreign origin" } }, { origin: "http://127.0.0.1:4401" });
  message({ type: "web-artefacts:data", values: { k: "opaque origin" } }, { origin: "null" });
  message({ type: "web-artefacts:data", values: { k: "other source" } }, { source: {} as never });
  message({ type: "web-artefacts:other", values: { k: "other type" } });
  message({ type: "web-artefacts:data", values: null });
  assert.deepEqual(got, []);
  message({ type: "web-artefacts:data", values: { k: "viewer" } }, { origin: "http://localhost:4400" });
  assert.deepEqual(got, ["viewer"]);
});

test("frame.js: a failing callback does not stop the others and is rethrown", async () => {
  const { api, message, thrown } = fakePage(await frameScript());
  const got: unknown[] = [];
  api.onData("k", () => {
    throw new Error("page bug");
  });
  api.onData("k", (v: unknown) => got.push(v));
  message({ type: "web-artefacts:data", values: { k: 1 } });
  assert.deepEqual(got, [1]);
  assert.equal((thrown[0] as Error).message, "page bug");
});

test("frame.js: opened on its own, the page API exists but gets no data", async () => {
  const { api, message } = fakePage(await frameScript(), { inViewer: false });
  const got: unknown[] = [];
  api.onData("k", (v: unknown) => got.push(v));
  message({ type: "web-artefacts:data", values: { k: 1 } });
  assert.deepEqual(got, []);
  assert.equal(api.data("k"), undefined);
});

test("frame.js: a page rendered for a screenshot starts with the data the screenshotter seeded", async () => {
  const script = await frameScript();
  const { api } = fakePage(script, { inViewer: false, seeded: { log: ["a", "b"], default: 1 } });
  const got: unknown[] = [];
  api.onData("log", (v: unknown) => got.push(v));
  assert.deepEqual(got, [["a", "b"]]);
  assert.equal(api.data(), 1);
  // Only a page on its own reads the seed; in the viewer, data comes from the viewer alone.
  const embedded = fakePage(script, { seeded: { log: ["forged"] } });
  assert.equal(embedded.api.data("log"), undefined);
  assert.equal(fakePage(script, { inViewer: false, seeded: "nonsense" }).api.data(), undefined);
});
