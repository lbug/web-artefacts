// Screenshots of artifact pages in headless Chrome, so an agent can see the
// layout it published and the shapes a user drew over it.
//
// Chrome is driven over the DevTools protocol through a pipe
// (--remote-debugging-pipe) rather than a WebSocket port: no npm dependency,
// and no debugging port that other local users could connect to. One Chrome
// process serves all captures; it starts on the first capture, captures run
// one at a time, and it quits after a few idle minutes and on shutdown.

import { spawn, type ChildProcess } from "node:child_process";
import { accessSync, constants, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import type { Readable, Writable } from "node:stream";
import type { Shape } from "./store.ts";

/** Desktop and mobile viewports. Mobile is plain 390 px, like the viewer's Mobile preview. */
export const DESKTOP = { width: 1280, height: 800 };
export const MOBILE = { width: 390, height: 844 };
/** Full-page captures stop at this height. */
export const MAX_FULL_HEIGHT = 4000;
/**
 * Full-page captures are scaled down to at most this height: vision models
 * downscale longer images anyway (Claude to a long edge of 1568 px), and
 * Chrome does it better and keeps the file small.
 */
const MAX_IMAGE_EDGE = 1568;
/** JPEG quality steps: the first one that yields at most MAX_BYTES wins. */
const QUALITIES = [70, 55, 40, 25];
const MAX_BYTES = 150 * 1024;
/** After the load event: fonts, then this much time for scripts and transitions. */
const SETTLE_MS = 300;
const LOAD_TIMEOUT_MS = 10_000;
const CAPTURE_TIMEOUT_MS = 30_000;
const IDLE_MS = 5 * 60_000;
const CACHE_ENTRIES = 64;
/** The colour of shapes users draw (the viewer draws them in the same one). */
export const SHAPE_COLOR = "#e5484d";

export const NO_CHROME =
  "Screenshots need Chrome or Chromium on the machine the service runs on, and none was found. Install one, or set ARTIFACTS_CHROME to its path.";


export interface CaptureOptions {
  url: string;
  width: number;
  height: number;
  /** The whole page, up to MAX_FULL_HEIGHT, instead of the viewport. */
  full?: boolean;
  scroll?: { x: number; y: number };
  /** Drawn on top of the page before capturing. */
  shapes?: Shape[];
  /** Live data (push_data) the page starts with, as webArtefacts.onData delivers it in the viewer. */
  data?: Record<string, unknown>;
}

// --- Finding Chrome ---------------------------------------------------------

const MAC_PATHS = ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"];
const WINDOWS_PATHS = ["C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe", "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe"];
const NAMES = ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser", "chrome"];

function isExecutable(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/**
 * The Chrome or Chromium binary to use: ARTIFACTS_CHROME (a path or a name on
 * PATH; "0" turns screenshots off), else the usual install paths and names.
 * Null when there is none.
 */
export function findChrome(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform, exists = isExecutable): string | null {
  const onPath = (name: string) => (env.PATH ?? "").split(delimiter).filter(Boolean).map((dir) => join(dir, name)).find(exists) ?? null;
  const wanted = env.ARTIFACTS_CHROME?.trim();
  if (wanted === "0") return null;
  if (wanted) return wanted.includes("/") || wanted.includes("\\") ? (exists(wanted) ? wanted : null) : onPath(wanted);
  const paths = platform === "darwin" ? MAC_PATHS : platform === "win32" ? WINDOWS_PATHS : [];
  return paths.find(exists) ?? NAMES.map(onPath).find((p) => p !== null) ?? null;
}

// --- DevTools protocol over a pipe -------------------------------------------

type Params = Record<string, unknown>;

class Cdp {
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: Params) => void; reject: (e: Error) => void }>();
  private listeners = new Set<(method: string, params: Params, sessionId?: string) => void>();
  private buffer = "";
  private input: Writable;
  closed = false;

  constructor(input: Writable, output: Readable) {
    this.input = input;
    output.setEncoding("utf8");
    // Messages are JSON, each terminated by a NUL byte.
    output.on("data", (chunk: string) => {
      this.buffer += chunk;
      let end;
      while ((end = this.buffer.indexOf("\0")) >= 0) {
        const message = JSON.parse(this.buffer.slice(0, end));
        this.buffer = this.buffer.slice(end + 1);
        if (message.id !== undefined) {
          const call = this.pending.get(message.id);
          this.pending.delete(message.id);
          if (message.error) call?.reject(new Error(message.error.message));
          else call?.resolve(message.result);
        } else for (const fn of this.listeners) fn(message.method, message.params, message.sessionId);
      }
    });
    output.on("close", () => this.close(new Error("Chrome exited")));
    input.on("error", () => {});
  }

  send(method: string, params: Params = {}, sessionId?: string): Promise<Params> {
    if (this.closed) return Promise.reject(new Error("Chrome exited"));
    const id = this.nextId++;
    this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    return new Promise((resolve, reject) => this.pending.set(id, { resolve, reject }));
  }

  /** Resolves with the first event `method` of the session, or after `ms` with null. */
  once(method: string, sessionId: string, ms: number): Promise<Params | null> {
    return new Promise((resolve) => {
      const done = (value: Params | null) => {
        clearTimeout(timer);
        this.listeners.delete(listener);
        resolve(value);
      };
      const listener = (m: string, params: Params, sid?: string) => m === method && sid === sessionId && done(params);
      const timer = setTimeout(() => done(null), ms);
      this.listeners.add(listener);
    });
  }

  close(error: Error) {
    this.closed = true;
    for (const call of this.pending.values()) call.reject(error);
    this.pending.clear();
  }
}

// --- Overlay ----------------------------------------------------------------

/** Runs in the page: draws the shapes over the viewport (the viewer draws them alike, see public/app.js). */
function drawShapes(shapes: Shape[], color: string) {
  const ns = "http://www.w3.org/2000/svg";
  const w = window.innerWidth, hgt = window.innerHeight;
  const el = (tag: string, attrs: Record<string, string | number>) => {
    const node = document.createElementNS(ns, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    return node;
  };
  const svg = el("svg", { width: w, height: hgt, viewBox: `0 0 ${w} ${hgt}` });
  svg.style.cssText = "all: initial; position: fixed; left: 0; top: 0; z-index: 2147483647; pointer-events: none;";
  const marker = el("marker", { id: "wa-head", viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: "auto-start-reverse" });
  marker.append(el("path", { d: "M0 0L10 5L0 10z", fill: color }));
  const defs = el("defs", {});
  defs.append(marker);
  svg.append(defs);
  const stroke = { fill: "none", stroke: color, "stroke-width": 3, "stroke-linecap": "round" };
  for (const s of shapes) {
    svg.append(s.type === "rect"
      ? el("rect", { ...stroke, x: s.x * w, y: s.y * hgt, width: s.w * w, height: s.h * hgt, rx: 4 })
      : el("line", { ...stroke, x1: s.x1 * w, y1: s.y1 * hgt, x2: s.x2 * w, y2: s.y2 * hgt, "marker-end": "url(#wa-head)" }));
  }
  document.documentElement.append(svg);
}

// --- Screenshots ------------------------------------------------------------

export class Screenshots {
  private chrome: { process: ChildProcess; cdp: Cdp } | null = null;
  private queue: Promise<unknown> = Promise.resolve();
  private cache = new Map<string, Buffer>();
  private idleTimer: NodeJS.Timeout | undefined;
  readonly chromePath: string | null;
  private profileDir: string | undefined;

  /**
   * `profileDir`: Chrome's profile, emptied on every start, so a service
   * that was killed leaves nothing behind for long. Without one, each Chrome
   * gets a temporary directory that goes when it exits.
   */
  constructor(chromePath = findChrome(), profileDir?: string) {
    this.chromePath = chromePath;
    this.profileDir = profileDir;
  }

  get available(): boolean {
    return this.chromePath !== null;
  }

  /**
   * A JPEG of the page. Captures run one at a time; with `cacheKey`, the
   * result is kept (versions never change, so neither do their screenshots).
   */
  capture(opts: CaptureOptions, cacheKey?: string): Promise<Buffer> {
    if (!this.chromePath) return Promise.reject(new Error(NO_CHROME));
    const cached = cacheKey && this.cache.get(cacheKey);
    if (cached) return Promise.resolve(cached);
    const run = this.queue.then(async () => {
      clearTimeout(this.idleTimer);
      try {
        const image = await withTimeout(this.captureNow(opts), CAPTURE_TIMEOUT_MS, () => this.close());
        if (cacheKey) {
          this.cache.set(cacheKey, image);
          if (this.cache.size > CACHE_ENTRIES) this.cache.delete(this.cache.keys().next().value!);
        }
        return image;
      } finally {
        this.idleTimer = setTimeout(() => this.close(), IDLE_MS).unref();
      }
    });
    this.queue = run.catch(() => {});
    return run;
  }

  /** Quits Chrome; the next capture starts it again. */
  close() {
    clearTimeout(this.idleTimer);
    const chrome = this.chrome;
    this.chrome = null;
    if (!chrome) return;
    chrome.cdp.close(new Error("Chrome was closed"));
    chrome.process.kill();
  }

  private start(): Cdp {
    if (this.chrome && !this.chrome.cdp.closed) return this.chrome.cdp;
    this.close();
    if (this.profileDir) rmSync(this.profileDir, { recursive: true, force: true });
    const profile = this.profileDir ?? mkdtempSync(join(tmpdir(), "web-artefacts-chrome-"));
    const args = [
      "--headless=new",
      "--remote-debugging-pipe",
      `--user-data-dir=${profile}`,
      "--no-first-run",
      "--no-default-browser-check",
      "--disable-gpu",
      "--disable-extensions",
      "--disable-sync",
      "--disable-background-networking",
      "--disable-component-update",
      "--hide-scrollbars",
      "--mute-audio",
      // Chrome refuses to run its sandbox as root (e.g. in containers).
      ...(process.getuid?.() === 0 ? ["--no-sandbox"] : []),
      "about:blank",
    ];
    // fd 3: commands to Chrome, fd 4: its replies.
    const child = spawn(this.chromePath!, args, { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"] });
    const cdp = new Cdp(child.stdio[3] as Writable, child.stdio[4] as Readable);
    child.on("error", (e) => cdp.close(e));
    child.on("exit", () => {
      cdp.close(new Error("Chrome exited"));
      if (this.chrome?.process === child) this.close();
      if (!this.profileDir) rmSync(profile, { recursive: true, force: true });
    });
    this.chrome = { process: child, cdp };
    return cdp;
  }

  private async captureNow({ url, width, height, full, scroll, shapes, data: live }: CaptureOptions): Promise<Buffer> {
    const cdp = this.start();
    const { targetId } = (await cdp.send("Target.createTarget", { url: "about:blank" })) as { targetId: string };
    try {
      const { sessionId } = (await cdp.send("Target.attachToTarget", { targetId, flatten: true })) as { sessionId: string };
      const send = (method: string, params?: Params) => cdp.send(method, params, sessionId);
      await send("Page.enable");
      await send("Emulation.setDeviceMetricsOverride", { width, height, deviceScaleFactor: 1, mobile: false });
      // Runs before the frame script, which picks the data up (public/frame.js).
      if (live) await send("Page.addScriptToEvaluateOnNewDocument", { source: `window.__webArtefactsData = ${JSON.stringify(live)};` });
      const loaded = cdp.once("Page.loadEventFired", sessionId, LOAD_TIMEOUT_MS);
      await send("Page.navigate", { url });
      await loaded; // a page that never finishes loading is captured as it is
      const evaluate = (expression: string) => send("Runtime.evaluate", { expression, awaitPromise: true, returnByValue: true });
      await evaluate(`document.fonts.ready.then(() => new Promise((r) => setTimeout(r, ${SETTLE_MS})))`);
      if (scroll && (scroll.x || scroll.y)) {
        await evaluate(`window.scrollTo(${Number(scroll.x)}, ${Number(scroll.y)}); new Promise((r) => requestAnimationFrame(() => r()))`);
      }
      if (shapes?.length) await evaluate(`(${drawShapes})(${JSON.stringify(shapes)}, ${JSON.stringify(SHAPE_COLOR)})`);
      let clip;
      if (full) {
        const { result } = (await evaluate("Math.max(document.documentElement.scrollHeight, document.body?.scrollHeight ?? 0)")) as { result: { value: number } };
        const pageHeight = Math.min(Math.max(result.value, height), MAX_FULL_HEIGHT);
        clip = { x: 0, y: 0, width, height: pageHeight, scale: Math.min(1, MAX_IMAGE_EDGE / pageHeight) };
      }
      let data = "";
      for (const quality of QUALITIES) {
        ({ data } = (await send("Page.captureScreenshot", { format: "jpeg", quality, ...(clip ? { clip, captureBeyondViewport: true } : {}) })) as { data: string });
        if (data.length * 0.75 <= MAX_BYTES) break;
      }
      return Buffer.from(data, "base64");
    } finally {
      await cdp.send("Target.closeTarget", { targetId }).catch(() => {});
    }
  }
}

/** Rejects after `ms`, calling `onTimeout` first, so a hung Chrome gets restarted. */
function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout: () => void): Promise<T> {
  let timer: NodeJS.Timeout;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout();
      reject(new Error(`Screenshot timed out after ${ms / 1000} s`));
    }, ms);
  });
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
}
