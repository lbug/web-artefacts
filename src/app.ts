// HTTP layer: one Hono app for the viewer + API, one for raw artifact HTML.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { Hono, type Context } from "hono";
import { bodyLimit } from "hono/body-limit";
import { HTTPException } from "hono/http-exception";
import { streamSSE } from "hono/streaming";
import { createMcpHandler } from "@modelcontextprotocol/server";
import { createMcpServer } from "../mcp/tools.ts";
import { VERSION } from "./version.ts";
import { CDN_ORIGINS as CDNS, FONT_FILE_ORIGIN, FONT_STYLE_ORIGIN } from "./allowed-origins.ts";
import { MAX_HTML_BYTES, rawOrigin, viewerOrigin, type Config } from "./config.ts";
import { Presence } from "./presence.ts";
import { DESKTOP, MOBILE, NO_CHROME, Screenshots } from "./screenshots.ts";
import { isValidDataKey, isValidId, MAX_DATA_BYTES, MIN_TERM_LENGTH, NotArchived, NotFound, searchTerms, type Anchor, type Annotation, type Answers, type Shape, type Store } from "./store.ts";

const MAX_WAIT_SECONDS = 600;
const MAX_SETTLE_SECONDS = 30;

// Answers sent with a comment (public/answers.js applies the same limits in the viewer).
const MAX_ANSWERS = 50;
const MAX_ANSWER_KEY = 100;
const MAX_ANSWER_JSON = 20_000;
const MAX_ANSWER_LABEL = 2000;

// Artifact HTML may load scripts, styles and fonts only from the allowed
// origins. Everything else (including arbitrary fetch targets) is blocked, so
// artifact code cannot send data anywhere.

export const RAW_CSP = [
  // Applies the sandbox even when the raw URL is opened directly in a tab.
  "sandbox allow-scripts allow-modals allow-downloads",
  "default-src 'none'",
  `script-src 'unsafe-inline' 'unsafe-eval' blob: ${CDNS.join(" ")}`,
  `style-src 'unsafe-inline' ${FONT_STYLE_ORIGIN} ${CDNS.join(" ")}`,
  `font-src data: ${FONT_FILE_ORIGIN} ${CDNS.join(" ")}`,
  `img-src data: blob: ${CDNS.join(" ")}`,
  "media-src data: blob:",
  `connect-src ${CDNS.join(" ")}`,
  "worker-src blob:",
  "form-action 'none'",
  "base-uri 'none'",
].join("; ");

/** CSP frame-ancestors: who may embed a page, besides the viewer itself where noted. */
export function frameAncestors(cfg: Config, own: string[] = []): string {
  const all = [...own, ...cfg.frameAncestors];
  return `frame-ancestors ${all.length ? all.join(" ") : "'none'"}`;
}

// Hosts the raw origin answers to.
const rawHosts = (cfg: Config) => [`127.0.0.1:${cfg.rawPort}`, `localhost:${cfg.rawPort}`, `${cfg.host}:${cfg.rawPort}`];

/** The full CSP of raw artifact pages. */
function rawPageCsp(cfg: Config): string {
  // The CSP names the frame script by its full URL, so artifacts still cannot
  // load anything else from this origin.
  const frameScriptSources = [...new Set(rawHosts(cfg))].map((host) => `http://${host}${FRAME_SCRIPT_PATH}`).join(" ");
  const csp = RAW_CSP.replace(/script-src ([^;]*)/, `script-src $1 ${frameScriptSources}`);
  // Every ancestor in the chain must be allowed: the viewer, and whoever
  // embeds the viewer.
  return `${csp}; ${frameAncestors(cfg, [viewerOrigin(cfg), `http://localhost:${cfg.viewerPort}`])}`;
}

/**
 * URL of one version on the raw origin. Browsers cache raw pages as
 * immutable, CSP included, so the query carries a hash of the CSP and the
 * package version: a new release or config yields new URLs.
 */
function rawUrlFor(cfg: Config): (id: string, version: number) => string {
  const tag = createHash("sha256").update(`${VERSION}\n${rawPageCsp(cfg)}`).digest("hex").slice(0, 8);
  return (id, version) => `${rawOrigin(cfg)}/raw/${id}/${version}?c=${tag}`;
}

// --- Change notifications (SSE for viewers, long-poll for agents) ----------

export type ChangeEvent =
  | { type: "created" }
  | { type: "version"; version: number }
  | { type: "comment"; commentId: number }
  | { type: "resolved" }
  | { type: "listening"; listening: boolean }
  | { type: "errors"; version: number }
  | { type: "data"; key: string; value: unknown };
type Listener = (e: ChangeEvent) => void;
type AnyListener = (id: string, e: ChangeEvent) => void;

export class Bus {
  private listeners = new Map<string, Set<Listener>>();
  private anyListeners = new Set<AnyListener>();
  /** Listens to events of all artifacts (the global event stream). */
  onAny(fn: AnyListener): () => void {
    this.anyListeners.add(fn);
    return () => void this.anyListeners.delete(fn);
  }
  on(id: string, fn: Listener): () => void {
    let set = this.listeners.get(id);
    if (!set) this.listeners.set(id, (set = new Set()));
    set.add(fn);
    return () => {
      set.delete(fn);
      if (set.size === 0) this.listeners.delete(id);
    };
  }
  emit(id: string, e: ChangeEvent) {
    for (const fn of this.listeners.get(id) ?? []) fn(e);
    for (const fn of this.anyListeners) fn(id, e);
  }

  // How many agents currently long-poll for comments, per artifact. Viewers
  // show it, so the user knows whether a comment is read right away.
  private waiting = new Map<string, number>();
  /** Marks an agent as waiting for comments on `id` until the returned function is called. */
  listen(id: string): () => void {
    const n = this.waiting.get(id) ?? 0;
    this.waiting.set(id, n + 1);
    if (n === 0) this.emit(id, { type: "listening", listening: true });
    return () => {
      const left = this.waiting.get(id)! - 1;
      if (left > 0) return void this.waiting.set(id, left);
      this.waiting.delete(id);
      this.emit(id, { type: "listening", listening: false });
    };
  }
  isListening(id: string): boolean {
    return this.waiting.has(id);
  }
}

// --- Helpers ----------------------------------------------------------------

function paramId(c: Context): string {
  const id = c.req.param("id") ?? "";
  if (!isValidId(id)) throw new HTTPException(404, { message: "Unknown artifact id" });
  return id;
}

function paramVersion(c: Context): number {
  const v = Number(c.req.param("version"));
  if (!Number.isInteger(v) || v < 1) throw new HTTPException(404, { message: "Invalid version" });
  return v;
}

function paramKey(c: Context): string {
  const key = c.req.param("key") ?? "";
  if (!isValidDataKey(key)) throw new HTTPException(400, { message: "Invalid data key: use 1-64 letters, digits, '_', '-' or '.'" });
  return key;
}

async function jsonBody(c: Context): Promise<Record<string, unknown>> {
  try {
    const body = await c.req.json();
    if (body && typeof body === "object" && !Array.isArray(body)) return body;
  } catch {}
  throw new HTTPException(400, { message: "Expected a JSON object" });
}

function requireHtml(body: Record<string, unknown>): string {
  const html = body.html;
  if (typeof html !== "string" || html.trim() === "") throw new HTTPException(400, { message: "Field 'html' is missing" });
  if (new TextEncoder().encode(html).byteLength > MAX_HTML_BYTES) throw new HTTPException(413, { message: "HTML is larger than 10 MB" });
  return html;
}

const optString = (v: unknown, max = 200) => (typeof v === "string" && v.trim() ? v.trim().slice(0, max) : undefined);

function optAnchor(v: unknown): Anchor | null {
  if (!v || typeof v !== "object") return null;
  const { selector, text } = v as Record<string, unknown>;
  const sel = optString(selector, 500);
  return sel ? { selector: sel, text: optString(text, 200) ?? "" } : null;
}

/** `{ key: { value, label? } }`; null when absent or empty. Throws 400 for anything malformed or too large. */
function optAnswers(v: unknown): Answers | null {
  if (v == null) return null;
  const bad = (message: string) => new HTTPException(400, { message: `Field 'answers': ${message}` });
  if (typeof v !== "object" || Array.isArray(v)) throw bad("expected an object keyed by question");
  const entries = Object.entries(v);
  if (entries.length > MAX_ANSWERS) throw bad(`at most ${MAX_ANSWERS} answers`);
  const answers: Answers = {};
  for (const [key, answer] of entries) {
    if (!key || key.length > MAX_ANSWER_KEY) throw bad(`keys need 1 to ${MAX_ANSWER_KEY} characters`);
    if (!answer || typeof answer !== "object" || !("value" in answer)) throw bad(`"${key}" needs a value`);
    const { value, label } = answer as { value: unknown; label?: unknown };
    const json = JSON.stringify(value);
    if (json === undefined || value === null) throw bad(`"${key}" needs a JSON value other than null`);
    if (json.length > MAX_ANSWER_JSON) throw bad(`"${key}" is larger than ${MAX_ANSWER_JSON} characters as JSON`);
    if (label !== undefined && typeof label !== "string") throw bad(`the label of "${key}" must be text`);
    const text = optString(label, MAX_ANSWER_LABEL);
    answers[key] = { value: JSON.parse(json), ...(text ? { label: text } : {}) };
  }
  return entries.length ? answers : null;
}

const MAX_SHAPES = 20;
/** Screenshot widths the API accepts, and the tallest viewport of a drawing it renders. */
const MIN_SHOT_WIDTH = 200, MAX_SHOT_WIDTH = 2560, MAX_SHOT_HEIGHT = 2000;

/** What the user drew over the preview (see Annotation in store.ts); null when there is nothing usable. */
function optAnnotation(v: unknown): Annotation | null {
  if (!v || typeof v !== "object") return null;
  const { width, height, scroll, shapes } = v as Record<string, unknown>;
  const num = (n: unknown) => (typeof n === "number" && Number.isFinite(n) ? n : 0);
  const px = (n: unknown, max: number) => Math.round(Math.min(Math.max(num(n), 0), max));
  // Shapes may start a little outside the viewport; 4 decimals are finer than a pixel.
  const unit = (n: unknown) => Math.round(Math.min(Math.max(num(n), -0.5), 1.5) * 1e4) / 1e4;
  const w = px(width, MAX_SHOT_WIDTH), h = px(height, MAX_SHOT_HEIGHT);
  if (w < MIN_SHOT_WIDTH || h < 100 || !Array.isArray(shapes)) return null;
  const parsed = shapes.slice(0, MAX_SHAPES).flatMap((s): Annotation["shapes"] => {
    if (!s || typeof s !== "object") return [];
    const element = optAnchor((s as Record<string, unknown>).element);
    const shape: Shape | null = s.type === "rect"
      ? { type: "rect", x: unit(s.x), y: unit(s.y), w: unit(s.w), h: unit(s.h) }
      : s.type === "arrow" ? { type: "arrow", x1: unit(s.x1), y1: unit(s.y1), x2: unit(s.x2), y2: unit(s.y2) } : null;
    return shape ? [{ ...shape, ...(element ? { element } : {}) }] : [];
  });
  if (parsed.length === 0) return null;
  const { x, y } = (scroll && typeof scroll === "object" ? scroll : {}) as Record<string, unknown>;
  return { width: w, height: h, scroll: { x: px(x, 1e6), y: px(y, 1e6) }, shapes: parsed };
}

function onError(err: Error, c: Context) {
  if (err instanceof HTTPException) return c.json({ error: err.message }, err.status);
  if (err instanceof NotFound) return c.json({ error: err.message }, 404);
  if (err instanceof NotArchived) return c.json({ error: err.message }, 409);
  console.error(err);
  return c.json({ error: "Internal error" }, 500);
}

// --- Viewer + API -----------------------------------------------------------

const PUBLIC_FILES: Record<string, string> = {
  "app.js": "text/javascript; charset=utf-8",
  "app.css": "text/css; charset=utf-8",
  "diff.js": "text/javascript; charset=utf-8",
  "answers.js": "text/javascript; charset=utf-8",
};

export function createViewerApp(cfg: Config, store: Store, bus: Bus, presence = new Presence(), screenshots = new Screenshots()) {
  const app = new Hono();
  const origin = viewerOrigin(cfg);
  const allowedHosts = new Set([`127.0.0.1:${cfg.viewerPort}`, `localhost:${cfg.viewerPort}`, `${cfg.host}:${cfg.viewerPort}`]);

  app.onError(onError);

  // Guard against DNS rebinding (foreign Host header) and CSRF from other
  // sites (foreign Origin on state-changing requests). Agents and curl send
  // no Origin header at all.
  app.use("*", async (c, next) => {
    if (!allowedHosts.has(c.req.header("host") ?? "")) return c.text("Unknown host", 421);
    const reqOrigin = c.req.header("origin");
    if (c.req.method !== "GET" && c.req.method !== "HEAD" && reqOrigin && reqOrigin !== origin && reqOrigin !== origin.replace(cfg.host, "localhost")) {
      return c.json({ error: "Foreign origin" }, 403);
    }
    await next();
  });

  const tooLarge = (c: Context) => c.json({ error: "Request too large" }, 413);
  app.use("/api/*", bodyLimit({ maxSize: Math.ceil(MAX_HTML_BYTES * 1.2), onError: tooLarge }));
  app.use("/mcp", bodyLimit({ maxSize: Math.ceil(MAX_HTML_BYTES * 1.2), onError: tooLarge }));

  const shell = (c: Context) => {
    c.header(
      "Content-Security-Policy",
      [
        "default-src 'self'",
        `frame-src ${rawOrigin(cfg)}`,
        "img-src 'self' data:",
        "style-src 'self'",
        "base-uri 'none'",
        "form-action 'none'",
        frameAncestors(cfg),
      ].join("; "),
    );
    c.header("Referrer-Policy", "no-referrer");
    return c.html(`<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Artifacts</title>
<link rel="icon" href="data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 16 16'%3E%3Crect x='1' y='1' width='14' height='14' rx='3' fill='%234f6bed'/%3E%3C/svg%3E">
<link rel="stylesheet" href="/static/app.css">
<script type="module" src="/static/app.js"></script>
</head>
<body><div id="app"></div></body>
</html>`);
  };

  app.get("/", shell);
  app.get("/a/:id", shell);

  app.get("/static/:file", async (c) => {
    const file = c.req.param("file");
    const type = PUBLIC_FILES[file];
    if (!type) return c.notFound();
    const body = await readFile(new URL(`../public/${file}`, import.meta.url), "utf8");
    return c.body(body, 200, { "Content-Type": type, "Cache-Control": "no-cache" });
  });

  app.get("/healthz", (c) => c.json({ ok: true, service: "web-artefacts", version: VERSION, pid: process.pid }));

  // --- API ---

  const withUrls = <T extends { id: string }>(a: T) => ({ ...a, url: `${origin}/a/${a.id}` });
  const rawUrl = rawUrlFor(cfg);

  // `project` limits the list to one project, `limit` to the most recently updated artifacts.
  // Archived artifacts are left out; `archived=true` lists only those.
  app.get("/api/artifacts", async (c) => {
    const limit = Number(c.req.query("limit"));
    const list = await store.list({
      project: c.req.query("project"),
      session: c.req.query("session"),
      limit: Number.isInteger(limit) && limit > 0 ? limit : undefined,
      archived: c.req.query("archived") === "true",
    });
    return c.json(list.map((a) => ({ ...withUrls(a), raw_url: rawUrl(a.id, a.latest_version) })));
  });

  // Full-text search over titles and page text; `project`, `limit` and `archived` as for the list.
  app.get("/api/search", async (c) => {
    const q = c.req.query("q") ?? "";
    if (searchTerms(q).length === 0) throw new HTTPException(400, { message: `Search terms need at least ${MIN_TERM_LENGTH} characters` });
    const limit = Number(c.req.query("limit"));
    const hits = await store.search(q, {
      project: c.req.query("project"),
      limit: Number.isInteger(limit) && limit > 0 ? Math.min(limit, 100) : undefined,
      archived: c.req.query("archived") === "true",
    });
    return c.json(hits.map(withUrls));
  });

  const publishInput = (body: Record<string, unknown>) => ({
    html: requireHtml(body),
    title: optString(body.title),
    agent: optString(body.agent, 80),
    project: optString(body.project, 120),
    session: optString(body.session, 64),
  });

  app.post("/api/artifacts", async (c) => {
    const res = await store.publish(publishInput(await jsonBody(c)));
    bus.emit(res.id, { type: "created" });
    return c.json(withUrls(res), 201);
  });

  app.post("/api/artifacts/:id/versions", async (c) => {
    const id = paramId(c);
    const res = await store.publish({ id, ...publishInput(await jsonBody(c)) });
    if (res.unchanged) return c.json(withUrls(res), 200);
    bus.emit(id, { type: "version", version: res.version });
    return c.json(withUrls(res), 201);
  });

  app.get("/api/artifacts/:id", async (c) => {
    const id = paramId(c);
    const [artifact, versions, comments] = await Promise.all([store.get(id), store.versions(id), store.comments(id)]);
    return c.json({
      ...withUrls(artifact),
      versions: versions.map((v) => ({ ...v, raw_url: rawUrl(id, v.version) })),
      comments,
    });
  });

  // Archived artifacts leave the gallery, lists, search and the agents' notes,
  // but still open by id. A new version unarchives them.
  app.post("/api/artifacts/:id/archive", async (c) => {
    const id = paramId(c);
    const body = await jsonBody(c);
    if (typeof body.archived !== "boolean") throw new HTTPException(400, { message: "Field 'archived' must be true or false" });
    return c.json(withUrls(await store.setArchived(id, body.archived)));
  });

  // Deletes an archived artifact for good (`web-artefacts prune`); active ones get 409.
  app.delete("/api/artifacts/:id", async (c) => {
    const id = paramId(c);
    return c.json({ id, ...(await store.delete(id)) });
  });

  // Source of one version as plain text (used by the diff view and read_artifact).
  app.get("/api/artifacts/:id/versions/:version", async (c) => {
    const { html } = await store.html(paramId(c), paramVersion(c));
    return c.body(html, 200, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff" });
  });

  app.get("/api/artifacts/:id/latest", async (c) => {
    const { html, version } = await store.html(paramId(c));
    return c.body(html, 200, { "Content-Type": "text/plain; charset=utf-8", "X-Content-Type-Options": "nosniff", "X-Artifact-Version": String(version) });
  });

  // Screenshots, rendered from the raw URL in headless Chrome (src/screenshots.ts),
  // so the page's real CSP applies. 501 when there is no Chrome. Chrome runs
  // on this machine, so a wildcard listen address is reached over loopback.
  const shotUrl = (id: string, version: number) =>
    /^(0\.0\.0\.0|::|\[::\])$/.test(cfg.host) ? rawUrl(id, version).replace(`//${cfg.host}:`, "//127.0.0.1:") : rawUrl(id, version);
  const screenshot = async (c: Context, capture: () => Promise<Buffer>) => {
    if (!screenshots.available) return c.json({ error: NO_CHROME }, 501);
    let image: Buffer;
    try {
      image = await capture();
    } catch (e) {
      throw new HTTPException(502, { message: `Screenshot failed: ${e instanceof Error ? e.message : e}` });
    }
    return c.body(new Uint8Array(image), 200, { "Content-Type": "image/jpeg", "Cache-Control": "private, max-age=3600" });
  };

  // The page's live data (push_data), so the picture matches what the viewer
  // shows, and a cache key part that changes with it.
  const liveData = async (id: string) => {
    const data = await store.data(id);
    if (Object.keys(data).length === 0) return { data: undefined, key: "" };
    return { data, key: `/${createHash("sha256").update(JSON.stringify(data)).digest("hex").slice(0, 12)}` };
  };

  // `width` in CSS pixels (default 1280; up to 600 gets a phone-high viewport),
  // `full=true` for the whole page instead of the viewport.
  app.get("/api/artifacts/:id/versions/:version/screenshot", async (c) => {
    const id = paramId(c);
    const version = paramVersion(c);
    await store.html(id, version);
    const width = Math.min(Math.max(Math.round(Number(c.req.query("width"))) || DESKTOP.width, MIN_SHOT_WIDTH), MAX_SHOT_WIDTH);
    const full = c.req.query("full") === "true" || c.req.query("full") === "1";
    const height = width <= 600 ? MOBILE.height : DESKTOP.height;
    const live = await liveData(id);
    return screenshot(c, () => screenshots.capture({ url: shotUrl(id, version), width, height, full, ...(live.data ? { data: live.data } : {}) }, `${id}/${version}/${width}/${full}${live.key}`));
  });

  // The version a comment was written on, at the width and scroll position the
  // user drew at, with the drawing on top. 404 for comments without one.
  app.get("/api/artifacts/:id/comments/:comment/screenshot", async (c) => {
    const id = paramId(c);
    const comment = await store.comment(id, Number(c.req.param("comment")));
    const a = comment.annotation;
    if (!a) throw new HTTPException(404, { message: `Comment ${comment.id} has no drawing` });
    const shapes = a.shapes.map(({ element: _, ...shape }) => shape);
    const live = await liveData(id);
    return screenshot(c, () =>
      screenshots.capture({ url: shotUrl(id, comment.version), width: a.width, height: a.height, scroll: a.scroll, shapes, ...(live.data ? { data: live.data } : {}) }, `comment/${id}/${comment.id}${live.key}`));
  });

  // Comments. `after` returns only newer comments; `wait` (seconds) long-polls
  // until at least one arrives, which lets an agent block on user feedback.
  // `settle` (seconds) then keeps waiting until no new comment arrived for that
  // long, because users often write several comments in a row. It runs until
  // the `wait` budget is used up, but always allows one quiet period after the
  // first comment, so a request lasts at most `wait` + `settle` seconds.
  app.get("/api/artifacts/:id/comments", async (c) => {
    const id = paramId(c);
    await store.get(id);
    const includeResolved = c.req.query("include_resolved") === "true";
    const after = Number(c.req.query("after") ?? 0) || 0;
    const seconds = (name: string, max: number) => Math.min(Math.max(Number(c.req.query(name) ?? 0) || 0, 0), max);
    const wait = seconds("wait", MAX_WAIT_SECONDS);
    const settle = seconds("settle", MAX_SETTLE_SECONDS);
    // With `errors_after`, browser errors on the latest version newer than
    // that id also end the wait, so an agent learns that its page is broken.
    const errorsAfter = c.req.query("errors_after") === undefined ? null : Number(c.req.query("errors_after")) || 0;
    const signal = c.req.raw.signal;

    // Resolves true when an event of one of `types` arrives within `ms`, false on timeout or abort.
    const nextEvent = (ms: number, types: ChangeEvent["type"][]) =>
      new Promise<boolean>((resolve) => {
        const done = (arrived: boolean) => {
          off();
          clearTimeout(timer);
          signal.removeEventListener("abort", aborted);
          resolve(arrived);
        };
        const aborted = () => done(false);
        const off = bus.on(id, (e) => types.includes(e.type) && done(true));
        const timer = setTimeout(() => done(false), ms);
        signal.addEventListener("abort", aborted);
      });

    const fetchNew = async () => (await store.comments(id, includeResolved)).filter((cm) => cm.id > after);
    const fetchErrors = async () =>
      errorsAfter === null ? [] : (await store.errors(id, (await store.get(id)).latest_version)).filter((e) => e.id > errorsAfter);
    const stopListening = wait > 0 ? bus.listen(id) : () => {};
    try {
      let comments = await fetchNew();
      let errors = await fetchErrors();
      const deadline = Date.now() + wait * 1000;
      while (comments.length === 0 && errors.length === 0 && Date.now() < deadline && !signal.aborted) {
        await nextEvent(deadline - Date.now(), ["comment", "errors"]);
        [comments, errors] = await Promise.all([fetchNew(), fetchErrors()]);
      }
      if (comments.length > 0 && wait > 0 && settle > 0) {
        const settleDeadline = Math.max(deadline, Date.now() + settle * 1000);
        while (Date.now() < settleDeadline && (await nextEvent(Math.min(settle * 1000, settleDeadline - Date.now()), ["comment"])));
        [comments, errors] = await Promise.all([fetchNew(), fetchErrors()]);
      }
      return c.json({
        comments,
        ...(errorsAfter === null ? {} : { errors }),
        timed_out: comments.length === 0 && errors.length === 0 && wait > 0,
        presence: presence.summary(id),
      });
    } finally {
      stopListening();
    }
  });

  app.post("/api/artifacts/:id/comments", async (c) => {
    const id = paramId(c);
    const body = await jsonBody(c);
    const text = typeof body.body === "string" ? body.body.trim() : "";
    // Answers from the page (web-artefacts:answer) and drawings may come without any text.
    const answers = optAnswers(body.answers);
    const annotation = optAnnotation(body.annotation);
    if (!text && !answers && !annotation) throw new HTTPException(400, { message: "Comment is empty" });
    if (text.length > 20_000) throw new HTTPException(413, { message: "Comment is too long" });
    const artifact = await store.get(id);
    const version = Number.isInteger(body.version) ? (body.version as number) : artifact.latest_version;
    if (version < 1 || version > artifact.latest_version) throw new HTTPException(400, { message: `Version ${version} does not exist` });
    const source = body.source === "agent" ? "agent" : "user";
    const comment = await store.addComment(id, {
      version,
      author: optString(body.author, 80) ?? (source === "agent" ? "Agent" : "User"),
      body: text,
      source,
      resolved: body.resolved === true,
      anchor: optAnchor(body.anchor),
      // The comments an agent's note answers (resolve_comments).
      replyTo: Array.isArray(body.reply_to) ? body.reply_to.filter((x): x is number => Number.isInteger(x)) : null,
      answers,
      annotation,
    });
    bus.emit(id, { type: "comment", commentId: comment.id });
    return c.json(comment, 201);
  });

  app.post("/api/artifacts/:id/comments/resolve", async (c) => {
    const id = paramId(c);
    const body = await jsonBody(c);
    const ids = Array.isArray(body.ids) ? body.ids.filter((x): x is number => Number.isInteger(x)) : [];
    // `updated`: the ids found on this artifact; `unknown`: all others.
    const updated = await store.setResolved(id, ids, body.resolved !== false);
    if (updated.length) bus.emit(id, { type: "resolved" });
    return c.json({ ok: true, updated, unknown: ids.filter((x) => !updated.includes(x)) });
  });

  // Browser errors the viewer saw while showing a version (reported by the
  // frame script, see public/frame.js).
  app.post("/api/artifacts/:id/versions/:version/errors", async (c) => {
    const id = paramId(c);
    const version = paramVersion(c);
    const body = await jsonBody(c);
    if (!Array.isArray(body.messages)) throw new HTTPException(400, { message: "Field 'messages' must be a list" });
    // Repeated messages are repeated occurrences: the store counts them.
    const messages = body.messages.slice(0, 100).map((m) => optString(m, 500)).filter((m): m is string => !!m);
    await store.addErrors(id, version, messages);
    bus.emit(id, { type: "errors", version });
    return c.json({ ok: true });
  });

  app.get("/api/artifacts/:id/errors", async (c) => {
    const id = paramId(c);
    const version = Number(c.req.query("version")) || (await store.get(id)).latest_version;
    return c.json({ version, errors: await store.errors(id, version) });
  });

  // Live data an agent pushes to a page (push_data). The latest value per
  // key belongs to the artifact, not a version; open viewers get each update
  // over SSE and pass it on to the page (see public/frame.js).
  app.get("/api/artifacts/:id/data", async (c) => c.json(await store.data(paramId(c))));

  app.get("/api/artifacts/:id/data/:key", async (c) => {
    const id = paramId(c);
    const key = paramKey(c);
    const data = await store.data(id);
    if (!Object.hasOwn(data, key)) throw new HTTPException(404, { message: `No data under key "${key}"` });
    return c.json(data[key]);
  });

  // Body: { data, mode? }. mode "replace" (default) or "append" (adds data to a list).
  app.put("/api/artifacts/:id/data/:key", async (c) => {
    const id = paramId(c);
    const key = paramKey(c);
    const body = await jsonBody(c);
    if (!("data" in body)) throw new HTTPException(400, { message: "Field 'data' is missing" });
    const mode = body.mode ?? "replace";
    if (mode !== "replace" && mode !== "append") throw new HTTPException(400, { message: "Field 'mode' must be \"replace\" or \"append\"" });
    if (new TextEncoder().encode(JSON.stringify(body.data)).byteLength > MAX_DATA_BYTES) throw new HTTPException(413, { message: "Data is larger than 1 MB" });
    const value = await store.setData(id, key, body.data, mode);
    bus.emit(id, { type: "data", key, value });
    return c.json({ key, mode, ...(mode === "append" ? { items: (value as unknown[]).length } : {}) });
  });

  // Open viewers report which version they show, whether their tab is
  // visible and how many unsent drafts they hold (see src/presence.ts), so a
  // waiting agent knows whether anyone is looking. `gone` ends a viewer's
  // presence when its page closes.
  app.post("/api/artifacts/:id/presence", async (c) => {
    const id = paramId(c);
    const body = await jsonBody(c);
    const viewer = typeof body.viewer === "string" && /^[\w-]{1,64}$/.test(body.viewer) ? body.viewer : null;
    if (!viewer) throw new HTTPException(400, { message: "Field 'viewer' is missing" });
    await store.get(id);
    if (body.gone === true) presence.leave(id, viewer);
    else {
      const count = (v: unknown) => (Number.isInteger(v) && (v as number) > 0 ? (v as number) : 0);
      presence.report(id, viewer, { version: count(body.version), visible: body.visible === true, drafts: count(body.drafts) });
    }
    return c.json(presence.summary(id));
  });

  app.get("/api/artifacts/:id/presence", async (c) => {
    const id = paramId(c);
    await store.get(id);
    return c.json(presence.summary(id));
  });

  // Live updates for open viewers.
  app.get("/api/artifacts/:id/events", async (c) => {
    const id = paramId(c);
    await store.get(id);
    return streamSSE(c, async (stream) => {
      const queue: ChangeEvent[] = [];
      let wake: (() => void) | null = null;
      const off = bus.on(id, (e) => {
        queue.push(e);
        wake?.();
      });
      stream.onAbort(() => {
        off();
        wake?.();
      });
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ listening: bus.isListening(id) }) });
      while (!stream.aborted) {
        const e = queue.shift();
        if (e) {
          await stream.writeSSE({ event: e.type, data: JSON.stringify(e) });
          continue;
        }
        // Wait for the next event or send a keep-alive every 25 s.
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 25_000);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
        if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      off();
    });
  });

  // Events of all artifacts, for tools that show artifacts next to their
  // agents (e.g. a terminal cockpit). Each event carries the artifact's
  // current state; `listening` says whether an agent waits for comments.
  app.get("/api/events", (c) =>
    streamSSE(c, async (stream) => {
      const queue: { id: string; e: ChangeEvent }[] = [];
      let wake: (() => void) | null = null;
      const off = bus.onAny((id, e) => {
        if (e.type === "data") return; // live page data is for the artifact's own viewers only
        queue.push({ id, e });
        wake?.();
      });
      stream.onAbort(() => {
        off();
        wake?.();
      });
      await stream.writeSSE({ event: "hello", data: JSON.stringify({ version: VERSION }) });
      while (!stream.aborted) {
        const next = queue.shift();
        if (next) {
          const artifact = await store.get(next.id).catch(() => null);
          if (artifact) {
            const data = { ...next.e, artifact: { ...withUrls(artifact), listening: bus.isListening(next.id) } };
            await stream.writeSSE({ event: next.e.type, data: JSON.stringify(data) });
          }
          continue;
        }
        await new Promise<void>((resolve) => {
          const t = setTimeout(resolve, 25_000);
          wake = () => {
            clearTimeout(t);
            resolve();
          };
        });
        wake = null;
        if (queue.length === 0 && !stream.aborted) await stream.writeSSE({ event: "ping", data: "{}" });
      }
      off();
    }),
  );

  // MCP over Streamable HTTP for agents that prefer a URL over spawning a
  // process. Serves protocol 2026-07-28 and falls back to stateless 2025-era
  // serving for older clients. Host/Origin are validated by the guard above;
  // tools call the API in-process.
  const host = `127.0.0.1:${cfg.viewerPort}`;
  const mcp = createMcpHandler(() =>
    createMcpServer({
      fetchApi: async (path, init) => app.request(`http://${host}${path}`, { ...init, headers: { ...(init?.headers as Record<string, string>), host } }),
      fallbackAgent: "mcp-http",
    }),
  );
  app.all("/mcp", (c) => mcp.fetch(c.req.raw));

  return app;
}

// --- Raw artifact origin ----------------------------------------------------

// Every artifact page loads this script first (public/frame.js): it reports
// errors to the viewer and lets the user point at elements. It is a separate
// file rather than inline code so line numbers in error messages still match
// the artifact's source.
export const FRAME_SCRIPT_PATH = "/_wa/frame.js";
const FRAME_TAG = `<script src="${FRAME_SCRIPT_PATH}"></script>`;

/** Inserts the frame script tag right after the doctype (or at the very start), without adding a line. */
export function withFrameScript(html: string): string {
  const doctype = /^\uFEFF?\s*<!doctype[^>]*>/i.exec(html);
  return doctype ? doctype[0] + FRAME_TAG + html.slice(doctype[0].length) : FRAME_TAG + html;
}

export function createRawApp(cfg: Config, store: Store) {
  const app = new Hono();
  const allowedHosts = new Set(rawHosts(cfg));
  app.onError(onError);
  app.use("*", async (c, next) => {
    if (!allowedHosts.has(c.req.header("host") ?? "")) return c.text("Unknown host", 421);
    await next();
  });

  const csp = rawPageCsp(cfg);

  // The frame script takes live data only from the viewer, so it gets the viewer's origins.
  const viewerOrigins = JSON.stringify([...new Set([viewerOrigin(cfg), `http://localhost:${cfg.viewerPort}`, `http://127.0.0.1:${cfg.viewerPort}`])]);

  app.get(FRAME_SCRIPT_PATH, async (c) => {
    const script = await readFile(new URL("../public/frame.js", import.meta.url), "utf8");
    const body = script.replace("/*VIEWER_ORIGINS*/[]", viewerOrigins);
    return c.body(body, 200, { "Content-Type": "text/javascript; charset=utf-8", "Cache-Control": "no-cache", "X-Content-Type-Options": "nosniff" });
  });

  app.get("/raw/:id/:version", async (c) => {
    const { html } = await store.html(paramId(c), paramVersion(c));
    return c.body(withFrameScript(html), 200, {
      "Content-Type": "text/html; charset=utf-8",
      "Content-Security-Policy": csp,
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      // Versions are immutable. The CSP is cached with them, which is why
      // raw URLs carry a hash of it (see rawUrlFor).
      "Cache-Control": "private, max-age=31536000, immutable",
    });
  });

  app.notFound((c) => c.text("Not found", 404));
  return app;
}
