// MCP tool definitions, shared by the stdio server (mcp/stdio.ts) and the
// Streamable HTTP endpoint (/mcp). Tools talk to the artifact service through
// its HTTP API, so the same code works in and out of process.

import { constants } from "node:fs";
import { open, readFile, realpath, writeFile } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import { McpServer, type ServerContext } from "@modelcontextprotocol/server";
import { z } from "zod";
import { MAX_HTML_BYTES } from "../src/config.ts";
import { parseId, type Annotation } from "../src/store.ts";
import { VERSION } from "../src/version.ts";
import { askPage, checkQuestions, QuestionSchema } from "./ask.ts";
import { pageKit } from "./kit.ts";
import { checkResources } from "./resources.ts";

export type Fetch = (path: string, init?: RequestInit) => Promise<Response>;

export const SERVER_INSTRUCTIONS = `web-artefacts publishes self-contained HTML pages to a local viewer, where the user looks at them in the browser and can leave comments.

HTML: inline CSS/JS. External scripts, styles and images only from cdnjs.cloudflare.com, cdn.jsdelivr.net, unpkg.com or esm.sh; fonts from Google Fonts; your own images as data: URLs or inline SVG. fetch() to other hosts, form targets, cookies and localStorage are blocked. Use library versions you know exist rather than guessing; publish_artifact checks CDN URLs and warns about missing files and blocked hosts. Links to other pages open in a new tab after the user confirms.

Page kit: for a consistent look with fewer tokens, start explanation and design-discussion pages from page_kit: a base page plus recipes (comparison cards, tabs, diagrams, charts, annotated code, decision matrix, walkthrough …). A walkthrough posts the current step as an answer, so the user's comment says which step it is about.

Saving tokens: write the page to a local file, revise it with small edits and publish it with path. A new version then costs only your edit, not the whole page. Pass html only for one-off pages. Call read_artifact only when you have no local file (e.g. in another session), and pass save_to with an absolute path: the source then goes to that file instead of into your context, and you continue with path.

Two ways to use it – pick one based on the request:
A) Show (default): the user wants something explained, visualized or summarized. → publish_artifact, give the URL, done. Do not wait for comments; follow-up questions come through the chat.
B) Feedback loop: you present alternatives or a draft for a decision, or the user explicitly wants to iterate in the viewer. → publish_artifact, give the URL, say that you are waiting for comments in the viewer (replying in the chat works too), then wait_for_comments. Apply the comments, republish with the same id, call resolve_comments with a short note, wait again – until the user is satisfied or continues in the chat.
If the user explicitly says otherwise ("just show it", "wait for my feedback"), follow that.

Comments can carry an anchor { selector, text }: the element the user pointed at in the version the comment was written on.

While the viewer shows a page, it reports JavaScript errors, failed loads and requests blocked by the CSP. They end wait_for_comments, show up in notes and in read_artifact. Fix them in a new version; the user may not notice them.

When the service has Chrome, publish_artifact returns a screenshot of the page: look at it and fix visual problems (overlapping or cut-off content, broken layout, unreadable contrast) in a new version before you hand the page to the user. Comments can carry a drawing, boxes and arrows the user drew over the page; you then also get the page with the drawing on it.

Asking for decisions or values (pick one of several drafts, rank options, set a number, approve or reject items): use ask_user, then wait_for_comments; comments carry the answers as JSON keyed by question id. Custom pages can send answers too: parent.postMessage({ type: "web-artefacts:answer", key: "draft", value: "b", label: "Draft B" }, "*") – value is any JSON value, a new answer with the same key replaces the earlier one, and answers go out with the user's next comment.

Live data: for pages that change while you work (progress of a running job, test results coming in, a graph filling up), publish the page once, then send updates with push_data instead of republishing. Open viewers update at once; the latest value per key is stored, so a reload shows it too. The page reads it with:
  <ul id="log"></ul>
  <script>webArtefacts.onData("log", (items) => { log.replaceChildren(...items.map((t) => Object.assign(document.createElement("li"), { textContent: t }))); });</script>
and you call push_data({ id, key: "log", data: "step 3 done", mode: "append" }). Opened on its own in a tab, a page gets no live data.

Rules:
- After EVERY publish – including new versions – state the URL and the version number in your reply.
- Always publish revisions with the same id: the URL stays the same and open viewers reload live.
- When the user refers to an artifact (URL, title or a reference copied from the viewer): the id is the last path segment of the URL (…/a/<id>); otherwise find it with search_artifacts (words from its title or content). Then read_comments first.
- Tool results may end with a note about open comments. Address it before you continue working on that artifact.
- Talk to the user in their language; the viewer is language-neutral.`;

/** wait_for_comments returns once the user has not written a new comment for this long. */
const SETTLE_SECONDS = 5;

/** read_artifact returns at most this much source, to protect the agent's context. */
const MAX_READ_CHARS = 200_000;

/** list_artifacts returns this many artifacts unless asked for more, up to MAX_LIST. */
const DEFAULT_LIST = 20;
const MAX_LIST = 100;

/** Without a project, notes only cover artifacts updated or commented on within this many hours. */
const HINT_WINDOW_HOURS = 24;

/** search_artifacts returns at most this many hits. */
const MAX_HITS = 10;

/** At most this many drawings come as images with one read_comments or wait_for_comments result. */
const MAX_DRAWING_IMAGES = 4;

type TextContent = { type: "text"; text: string };
type ImageContent = { type: "image"; data: string; mimeType: string };

type ToolResult = {
  content: Array<TextContent | ImageContent>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
};

const text = (value: string, structuredContent?: Record<string, unknown>): ToolResult => ({
  content: [{ type: "text", text: value }],
  ...(structuredContent ? { structuredContent } : {}),
});

const fail = (message: string): ToolResult => ({ content: [{ type: "text", text: message }], isError: true });

async function api<T>(fetchApi: Fetch, path: string, init?: RequestInit): Promise<T> {
  const res = await fetchApi(path, {
    ...init,
    headers: { "content-type": "application/json", ...(init?.headers ?? {}) },
  });
  const body = await res.text();
  if (!res.ok) {
    let message = body;
    try {
      message = JSON.parse(body).error ?? body;
    } catch {}
    throw new Error(`${res.status}: ${message}`);
  }
  return (res.headers.get("content-type")?.includes("json") ? JSON.parse(body) : body) as T;
}

/** A screenshot from the service; `unavailable` when it has no Chrome (501). */
async function fetchScreenshot(fetchApi: Fetch, path: string): Promise<{ image: ImageContent } | { error: string; unavailable: boolean }> {
  const res = await fetchApi(path);
  if (!res.ok) {
    const error = ((await res.json().catch(() => ({}))) as { error?: string }).error ?? `HTTP ${res.status}`;
    return { error, unavailable: res.status === 501 };
  }
  const data = Buffer.from(await res.arrayBuffer()).toString("base64");
  return { image: { type: "image", data, mimeType: res.headers.get("content-type")?.split(";")[0] ?? "image/jpeg" } };
}

const SCREENSHOT_WIDTHS = { desktop: [1280], mobile: [390], both: [1280, 390], none: [] } as const;

const screenshotParams = {
  screenshot: z.enum(["none", "desktop", "mobile", "both"]).optional()
    .describe("Screenshot(s) of the rendered page: desktop is 1280 px wide, mobile 390 px. Each image costs context (about 1,500 tokens); \"none\" skips them"),
  full_page: z.boolean().optional().describe("Capture the whole page (up to 4000 px high) instead of the first screen"),
};

interface Comment {
  id: number;
  version: number;
  author: string;
  source: "user" | "agent";
  body: string;
  created_at: string;
  resolved_at: string | null;
  anchor: { selector: string; text: string } | null;
  reply_to: number[] | null;
  answers: Record<string, { value: unknown; label?: string }> | null;
  annotation: Annotation | null;
}

/** A drawing for the agent: the shapes in page pixels (scroll included), with the element each one points at. */
function formatDrawing({ width, height, scroll, shapes }: Annotation) {
  const x = (n: number) => Math.round(n * width + scroll.x);
  const y = (n: number) => Math.round(n * height + scroll.y);
  return {
    viewport: `${width}x${height}`,
    shapes: shapes.map((s) => ({
      ...(s.type === "rect"
        ? { rect: [x(s.x), y(s.y), Math.round(s.w * width), Math.round(s.h * height)] }
        : { arrow: [x(s.x1), y(s.y1), x(s.x2), y(s.y2)] }),
      ...(s.element ? { element: s.element } : {}),
    })),
  };
}

interface BrowserError {
  id: number;
  version: number;
  message: string;
  count: number;
}

/** Who has the artifact open in the viewer (see src/presence.ts). */
interface Presence {
  viewers: number;
  visible: number;
  drafts: number;
  versions: number[];
}

const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? "" : "s"}`;

/** "open in 1 viewer (v3, visible) with 2 unsent drafts", or null when nobody has the page open. */
function presenceStatus(p: Presence): string | null {
  if (p.viewers === 0) return null;
  const versions = p.versions.map((v) => `v${v}`).join(", ");
  const visibility = p.viewers === 1 ? (p.visible ? "visible" : "in a background tab") : `${p.visible} visible`;
  const drafts = p.drafts > 0 ? `with ${plural(p.drafts, "unsent draft")}` : "with no unsent drafts";
  return `open in ${plural(p.viewers, "viewer")} (${versions}, ${visibility}) ${drafts}`;
}

/** What a timed-out wait_for_comments tells the agent about the page and what to do next. */
function presenceAdvice(p: Presence): string {
  const status = presenceStatus(p);
  if (!status) return "The page is not open in the viewer – give the user the URL or ask them in the chat.";
  if (p.drafts > 0 || p.visible > 0) return `The page is ${status} – wait again.`;
  return `The page is ${status} – the user may be busy elsewhere: wait again or ask them in the chat.`;
}

const formatErrors = (errors: BrowserError[]) => errors.map((e) => `- ${e.message}${e.count > 1 ? ` (×${e.count})` : ""}`).join("\n");

interface ArtifactSummary {
  id: string;
  title: string;
  project: string | null;
  latest_version: number;
  updated_at: string;
  latest_agent: string | null;
  open_comments: number;
  last_comment_at: string | null;
  latest_errors: number;
  url: string;
}

const idParam = z.string().describe("Artifact id (the last path segment of the viewer URL …/a/<id>) or the viewer URL itself");

// Some clients (e.g. Claude Code) show the model only structuredContent when a
// tool declares an outputSchema. publish_artifact and ask_user declare none, so
// their screenshots in content reach the model; structuredContent still repeats
// every instruction of the text result as `next_step` / `note`.
const PublishedSchema = z.object({
  id: z.string(),
  version: z.number().int(),
  title: z.string(),
  url: z.string(),
  next_step: z.string(),
  warnings: z.array(z.string()).optional().describe("Resources the page will fail to load; fix them in a new version"),
  note: z.string().optional(),
});

const SearchSchema = z.object({
  hits: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      project: z.string().nullable(),
      updated_at: z.string(),
      url: z.string(),
      snippet: z.string().describe("Text around the matches, which are marked «like this»"),
    }),
  ),
  project: z.string().optional().describe("The project the search is limited to; absent when it searched all artifacts"),
  note: z.string().optional(),
});

const isHtmlFile = (path: string) => /\.html?$/i.test(path);

// Over HTTP, any client that reaches the port picks the path, so publishing
// must not read arbitrary files: only regular .html/.htm files (also after
// resolving symlinks) up to the size the service accepts.
async function readHtmlFile(path: string): Promise<string> {
  if (!isHtmlFile(path)) throw new Error("path must point to an .html or .htm file.");
  const real = await realpath(path);
  if (!isHtmlFile(real)) throw new Error("path must point to an .html or .htm file (also after resolving symlinks).");
  // O_NONBLOCK: opening a FIFO must not hang; the checks below reject it.
  const file = await open(real, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile()) throw new Error("path must point to a regular file.");
    if (info.size > MAX_HTML_BYTES) throw new Error("The file is larger than 10 MB.");
    return await file.readFile("utf8");
  } finally {
    await file.close();
  }
}

// Every tool here only touches the local artifact service.
const LOCAL = { openWorldHint: false } as const;

export function createMcpServer(opts: {
  fetchApi: Fetch;
  cwd?: string;
  project?: string;
  /** Cockpit session id (COCKPIT_SESSION), stored with each published version. */
  session?: string;
  fallbackAgent?: string;
}): McpServer {
  const { fetchApi } = opts;
  const server = new McpServer({ name: "web-artefacts", version: VERSION }, { instructions: SERVER_INSTRUCTIONS });
  // 2026-07-28 connections carry the client's identity per request; 2025-era
  // connections only announce it once, in the initialize handshake.
  const agentName = (ctx: ServerContext): string | undefined => {
    const envelope = ctx.mcpReq.envelope as Record<string, { name?: string } | undefined> | undefined;
    return envelope?.["io.modelcontextprotocol/clientInfo"]?.name ?? server.server.getClientVersion()?.name ?? opts.fallbackAgent;
  };

  // Tools cannot push to the agent, so every tool response carries a note
  // about open user comments and browser errors. `skip` excludes the artifact
  // whose comments and errors the tool has just returned. The note covers the
  // agent's project; without one (HTTP), the artifacts active in the last day.
  async function openCommentsHint(skip?: string): Promise<string> {
    try {
      const since = new Date(Date.now() - HINT_WINDOW_HOURS * 3600_000).toISOString();
      const all = await api<ArtifactSummary[]>(fetchApi, `/api/artifacts${opts.project ? `?project=${encodeURIComponent(opts.project)}` : ""}`);
      const list = all.filter((a) => a.id !== skip && (opts.project || a.updated_at >= since || (a.last_comment_at ?? "") >= since));
      const items = (artifacts: ArtifactSummary[], label: (a: ArtifactSummary) => string) => {
        const shown = artifacts.slice(0, 5).map(label);
        if (artifacts.length > 5) shown.push(`and ${artifacts.length - 5} more`);
        return shown.join("; ");
      };
      const notes: string[] = [];
      const open = list.filter((a) => a.open_comments > 0);
      if (open.length > 0) {
        notes.push(`Note: open user comments – ${items(open, (a) => `"${a.title}" (id ${a.id}): ${a.open_comments}`)}. Read them with read_comments before you continue working on these artifacts.`);
      }
      const broken = list.filter((a) => a.latest_errors > 0);
      if (broken.length > 0) {
        notes.push(`Note: browser errors on the latest version – ${items(broken, (a) => `"${a.title}" (id ${a.id}) v${a.latest_version}: ${a.latest_errors}`)}. Read them with read_artifact and fix them in a new version.`);
      }
      return notes.length ? `\n\n---\n${notes.join("\n")}` : "";
    } catch {
      return "";
    }
  }

  /** Publishes a page and returns the result of publish_artifact and ask_user, with `nextStep` for a new version. */
  async function publish(
    content: string,
    title: string | undefined,
    id: string | undefined,
    ctx: ServerContext,
    nextStep: (res: { id: string; version: number }) => string,
  ): Promise<ToolResult> {
    // Runs while the version is saved, so it adds little or no latency.
    const checking = checkResources(content);
    const res = await api<z.infer<typeof PublishedSchema> & { unchanged?: boolean }>(
      fetchApi,
      id ? `/api/artifacts/${encodeURIComponent(id)}/versions` : "/api/artifacts",
      { method: "POST", body: JSON.stringify({ html: content, title, agent: agentName(ctx), project: opts.project, session: opts.session }) },
    );
    const warnings = await checking;
    const next_step = res.unchanged
      ? `Unchanged: the HTML and title are identical to v${res.version}, so no new version was created. Change the content before publishing again with id "${res.id}".`
      : nextStep(res);
    const published = { id: res.id, version: res.version, title: res.title, url: res.url, next_step, ...(warnings.length ? { warnings } : {}) };
    const heading = res.unchanged ? "Unchanged" : "Published";
    const warningText = warnings.length ? `\n\nWarnings:\n${warnings.map((w) => `- ${w}`).join("\n")}` : "";
    return text(`${heading}: "${res.title}" v${res.version}\nURL: ${res.url}\nid: ${res.id}\n\n${next_step}${warningText}`, published);
  }

  function tool<A>(
    fn: (args: A, ctx: ServerContext) => Promise<ToolResult>,
    hint: "all" | "except-self" | "none" = "all",
  ) {
    return async (args: A, ctx: ServerContext): Promise<ToolResult> => {
      try {
        // Every id parameter also accepts the viewer URL.
        const { id } = args as { id?: string };
        if (id) args = { ...args, id: parseId(id) ?? id };
        const result = await fn(args, ctx);
        if (hint !== "none") {
          const skip = hint === "except-self" ? (args as { id?: string }).id : undefined;
          const note = await openCommentsHint(skip);
          if (result.content[0].type === "text") result.content[0].text += note;
          if (note && result.structuredContent) result.structuredContent.note = note.replace(/^\s*---\s*/, "");
        }
        return result;
      } catch (e) {
        return fail(e instanceof Error ? e.message : String(e));
      }
    };
  }

  // Screenshots of a version, each after a caption. Without Chrome there are
  // none, with a note only when the agent asked for them explicitly.
  async function screenshotContent(id: string, version: number, requested: keyof typeof SCREENSHOT_WIDTHS | undefined, fallback: keyof typeof SCREENSHOT_WIDTHS, full = false) {
    const content: ToolResult["content"] = [];
    for (const width of SCREENSHOT_WIDTHS[requested ?? fallback]) {
      const shot = await fetchScreenshot(fetchApi, `/api/artifacts/${encodeURIComponent(id)}/versions/${version}/screenshot?width=${width}${full ? "&full=true" : ""}`);
      if ("image" in shot) {
        content.push({ type: "text", text: `Screenshot of v${version}, ${width} px wide${full ? ", whole page" : ""}:` }, shot.image);
        continue;
      }
      if (requested || !shot.unavailable) content.push({ type: "text", text: shot.error });
      break;
    }
    return content;
  }

  server.registerTool(
    "publish_artifact",
    {
      title: "Publish artifact",
      description:
        "Publishes an HTML page to the artifact viewer and returns its URL. Without id a new artifact is created; with id a new version of the same URL is published (open viewers reload it live). Pass either path (a local .html or .htm file; preferred, so revisions only need small edits to the file) or html. Warns about CDN files that do not exist and resources on hosts the viewer blocks. When the service has Chrome, the result includes a desktop screenshot of the page to check its layout; images cost context, screenshot \"none\" skips them.",
      inputSchema: z.object({
        path: z.string().optional().describe("Path to a local .html or .htm file (absolute, or relative to the working directory)"),
        html: z.string().optional().describe("HTML content, if there is no file"),
        title: z.string().optional().describe("Title, 2–5 words. Required for new artifacts, optional for new versions"),
        id: z.string().optional().describe("Id of an existing artifact (last path segment of its URL …/a/<id>, or the URL itself) to publish a new version"),
        ...screenshotParams,
      }),
      annotations: { ...LOCAL, readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    tool(async ({ path, html, title, id, screenshot, full_page }, ctx) => {
      if (!!path === !!html) return fail("Pass exactly one of path or html.");
      let content = html!;
      if (path) {
        if (!isAbsolute(path) && !opts.cwd) return fail("path must be absolute.");
        content = await readHtmlFile(isAbsolute(path) ? path : resolve(opts.cwd!, path));
      }
      if (!id && !title?.trim()) return fail("A new artifact needs a title (2–5 words).");
      const result = await publish(content, title, id, ctx, (res) => `Give the user this URL in your reply (also for new versions). For revisions call publish_artifact with id "${res.id}".`);
      const { id: published, version } = result.structuredContent as { id: string; version: number };
      result.content.push(...(await screenshotContent(published, version, screenshot, "desktop", full_page)));
      return result;
    }),
  );

  server.registerTool(
    "ask_user",
    {
      title: "Ask the user",
      description:
        "Publishes a page of structured questions and returns its URL; the user answers in the viewer and you receive the answers as JSON keyed by question id through wait_for_comments. Use it when you need a decision or values: pick one of several drafts (choice, with an HTML preview per option shown side by side), order options (rank), set a number (scale), short or long text (text), approve or reject each of several items (review). With id, publishes a new version of an existing artifact.",
      inputSchema: z.object({
        title: z.string().min(1).describe("Heading of the page and title of the artifact, 2–5 words"),
        questions: z.array(QuestionSchema).min(1).max(30),
        intro_html: z.string().optional().describe("HTML above the questions: context the user needs to answer"),
        id: z.string().optional().describe("Id of an existing artifact (or its URL) to publish the questions as its new version"),
      }),
      annotations: { ...LOCAL, readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    tool(async ({ title, questions, intro_html, id }, ctx) => {
      const problem = checkQuestions(questions);
      if (problem) return fail(problem);
      return publish(askPage({ title, questions, intro_html }), title, id, ctx, (res) =>
        `Give the user this URL in your reply, then call wait_for_comments with id "${res.id}". The answers arrive as "answers" (JSON keyed by question id) on the user's comment, with any text they wrote.`);
    }),
  );

  server.registerTool(
    "push_data",
    {
      title: "Push live data",
      description:
        'Sends JSON data to a published page without republishing it: open viewers pass it on at once, and the page reads it with webArtefacts.onData(key, callback). Use it for progress, results coming in or a graph filling up – publish the page once, then push updates. The latest value per key is stored with the artifact, so a reload or a later viewer gets it, also after new versions. mode "append" adds data to a list under the key (for logs and events; keeps the last 1000 items). Max 1 MB per call.',
      inputSchema: z.object({
        id: idParam,
        data: z.unknown().describe("Any JSON value: object, list, string, number …"),
        key: z.string().optional().describe('Channel name, so a page can have several. Default "default"'),
        mode: z.enum(["replace", "append"]).optional().describe('"replace" (default) sets the value; "append" adds data to the list under key'),
      }),
      annotations: { ...LOCAL, readOnlyHint: false, destructiveHint: false, idempotentHint: false },
    },
    tool(async ({ id, data, key = "default", mode = "replace" }) => {
      const res = await api<{ key: string; mode: string; items?: number }>(
        fetchApi,
        `/api/artifacts/${encodeURIComponent(id)}/data/${encodeURIComponent(key)}`,
        { method: "PUT", body: JSON.stringify({ data, mode }) },
      );
      return text(res.items === undefined ? `Pushed "${res.key}".` : `Appended to "${res.key}" (${res.items} items).`);
    }),
  );

  server.registerTool(
    "page_kit",
    {
      title: "Page kit",
      description:
        "Building blocks for good-looking pages with few tokens: Basecoat (the shadcn/ui look as plain CSS classes) plus Mermaid, Chart.js and highlight.js from allowed CDNs, pinned to versions that exist. Without recipes: a base page and the list of recipes (cards, tabs, diagram, chart, code, before-after, decision-matrix, timeline, walkthrough, live), one line each. With recipes: those HTML snippets, to paste into the base page and adapt.",
      inputSchema: z.object({
        recipes: z.array(z.string()).optional().describe('Names of recipes to return, e.g. ["cards", "diagram"]'),
      }),
      annotations: { ...LOCAL, readOnlyHint: true },
    },
    tool(async ({ recipes }) => {
      const kit = pageKit(recipes);
      return "error" in kit ? fail(kit.error) : text(kit.text);
    }, "none"),
  );

  server.registerTool(
    "list_artifacts",
    {
      title: "List artifacts",
      description:
        `Lists artifacts, most recently updated first, one line each: id, title, project, latest version, last update, and open comments and browser errors when there are any. By default only those of the current project (your git repository or working directory); all_projects lists those of every project.`,
      inputSchema: z.object({
        all_projects: z.boolean().optional().describe("List the artifacts of all projects, not just the current one"),
        limit: z.number().int().min(1).max(MAX_LIST).optional().describe(`How many to list. Default ${DEFAULT_LIST}, max ${MAX_LIST}`),
      }),
      annotations: { ...LOCAL, readOnlyHint: true },
    },
    tool(async ({ all_projects, limit = DEFAULT_LIST }) => {
      const project = all_projects ? undefined : opts.project;
      // One more than shown tells whether the list was cut off.
      const query = `limit=${limit + 1}${project ? `&project=${encodeURIComponent(project)}` : ""}`;
      const list = await api<ArtifactSummary[]>(fetchApi, `/api/artifacts?${query}`);
      if (list.length === 0) return text(project ? `No artifacts in project "${project}". Pass all_projects: true to list all.` : "No artifacts yet.");
      const lines = list.slice(0, limit).map((a) => {
        const counts = [a.open_comments && `${a.open_comments} open comment(s)`, a.latest_errors && `${a.latest_errors} browser error(s)`].filter(Boolean);
        return `${a.id} "${a.title}" ${a.project ?? "(no project)"} v${a.latest_version} updated ${a.updated_at.slice(0, 16).replace("T", " ")}${counts.length ? ` – ${counts.join(", ")}` : ""}`;
      });
      const heading = `${project ? `Artifacts of project "${project}"` : "Artifacts of all projects"}, most recently updated first (UTC). URL: ${list[0].url.replace(/[^/]+$/, "<id>")}`;
      const cut = list.length > limit
        ? `\nOnly the ${limit} most recently updated are listed.${limit < MAX_LIST ? ` Pass limit (max ${MAX_LIST}) for more, or` : ""} Find older ones with search_artifacts.`
        : "";
      return text(`${heading}\n${lines.join("\n")}${cut}`);
    }, "none"),
  );

  server.registerTool(
    "search_artifacts",
    {
      title: "Search artifacts",
      description: `Full-text search over the titles and visible page text of artifacts; returns the ${MAX_HITS} best matches with a snippet. Every term must match, also inside longer words ("filter" finds "Projektfilter"); terms need at least 3 characters. By default only the current project (your git repository or working directory); all_projects searches every project. Prefer it over list_artifacts to find an artifact the user describes.`,
      inputSchema: z.object({
        query: z.string().describe("Words from the artifact's title or content, e.g. \"architecture diagram\""),
        all_projects: z.boolean().optional().describe("Search the artifacts of all projects, not just the current one"),
      }),
      outputSchema: SearchSchema,
      annotations: { ...LOCAL, readOnlyHint: true },
    },
    tool(async ({ query, all_projects }) => {
      const project = all_projects ? undefined : opts.project;
      const params = new URLSearchParams({ q: query, limit: String(MAX_HITS) });
      if (project) params.set("project", project);
      const found = await api<Array<z.infer<typeof SearchSchema>["hits"][number]>>(fetchApi, `/api/search?${params}`);
      const hits = found.map(({ id, title, project, updated_at, url, snippet }) => ({ id, title, project, updated_at, url, snippet }));
      const note = hits.length === 0
        ? `No artifacts match "${query}"${project ? ` in project "${project}". Pass all_projects: true to search all projects, or` : "."} Try fewer or other words.`
        : undefined;
      return text(note ?? JSON.stringify(hits, null, 2), { hits, ...(project ? { project } : {}), ...(note ? { note } : {}) });
    }, "none"),
  );

  server.registerTool(
    "read_artifact",
    {
      title: "Read artifact",
      description: "Returns the HTML source of a version (default: latest) plus metadata and the browser errors the viewer reported for it. The full source can be large: prefer your local file if you have one, else pass save_to to get the source as a file instead of in the result. When the service has Chrome, the result includes a desktop screenshot of the rendered page, like publish_artifact; images cost context, screenshot \"none\" skips them.",
      inputSchema: z.object({
        id: idParam,
        version: z.number().int().positive().optional(),
        save_to: z.string().optional().describe("Absolute path of a new file: writes the full source there and returns only metadata, then continue with publish_artifact(path). Refuses to overwrite a file with other content. Not available over HTTP"),
        ...screenshotParams,
      }),
      annotations: { ...LOCAL, readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    tool(async ({ id, version, save_to, screenshot, full_page }) => {
      if (save_to && !opts.cwd) return fail("save_to is only available over stdio, where the file is written on your machine.");
      if (save_to && !isAbsolute(save_to)) return fail("save_to must be an absolute path.");
      const meta = await api<ArtifactSummary>(fetchApi, `/api/artifacts/${encodeURIComponent(id)}`);
      const v = version ?? meta.latest_version;
      const withScreenshots = async (result: ToolResult) => {
        result.content.push(...(await screenshotContent(id, v, screenshot, "desktop", full_page)));
        return result;
      };
      let html = await api<string>(fetchApi, `/api/artifacts/${encodeURIComponent(id)}/versions/${v}`);
      const { errors } = await api<{ errors: BrowserError[] }>(fetchApi, `/api/artifacts/${encodeURIComponent(id)}/errors?version=${v}`);
      const errorSection = errors.length ? `\nBrowser errors the viewer reported for this version:\n${formatErrors(errors)}\n` : "";
      const heading = `# ${meta.title} — version ${v} of ${meta.latest_version}\nURL: ${meta.url}\n${errorSection}`;
      if (save_to) {
        const existing = await readFile(save_to, "utf8").catch((e: NodeJS.ErrnoException) => {
          if (e.code === "ENOENT") return null;
          throw e;
        });
        if (existing !== null && existing !== html) return fail(`${save_to} already exists with other content. Pass another path.`);
        if (existing === null) await writeFile(save_to, html, { flag: "wx" });
        return withScreenshots(text(`${heading}\nSaved the source (${html.length} characters) to ${save_to}. Edit that file and publish it with path and id "${id}".`));
      }
      if (html.length > MAX_READ_CHARS) {
        html = `${html.slice(0, MAX_READ_CHARS)}\n\n[… truncated: ${html.length - MAX_READ_CHARS} of ${html.length} characters omitted; pass save_to for the full source]`;
      }
      return withScreenshots(text(`${heading}\n${html}`));
    }),
  );

  // Answers (from ask_user or web-artefacts:answer) as { <question id>: <value> }; their labels are for the viewer.
  const formatComments = (comments: Comment[]) =>
    JSON.stringify(
      comments.map(({ id, version, author, body, created_at, resolved_at, anchor, answers, annotation }) => ({
        id, version, author, body, created_at, ...(resolved_at ? { resolved_at } : {}), ...(anchor ? { anchor } : {}),
        ...(answers ? { answers: Object.fromEntries(Object.entries(answers).map(([key, a]) => [key, a.value])) } : {}),
        ...(annotation ? { drawing: formatDrawing(annotation) } : {}),
      })),
      null,
      2,
    );

  // Comments as JSON, followed by the drawings of the last few as images: the
  // version at the user's width and scroll position, with the shapes on top.
  // Without Chrome the shapes in the JSON have to do.
  async function commentsResult(id: string, comments: Comment[], extra = ""): Promise<ToolResult> {
    const result = text(formatComments(comments) + extra);
    for (const c of comments.filter((c) => c.annotation).slice(-MAX_DRAWING_IMAGES)) {
      const shot = await fetchScreenshot(fetchApi, `/api/artifacts/${encodeURIComponent(id)}/comments/${c.id}/screenshot`);
      if ("image" in shot) result.content.push({ type: "text", text: `Comment ${c.id}: the user's drawing on v${c.version}` }, shot.image);
      else if (shot.unavailable) break;
      else result.content.push({ type: "text", text: `Comment ${c.id}: ${shot.error}` });
    }
    return result;
  }

  server.registerTool(
    "read_comments",
    {
      title: "Read comments",
      description: "Reads the user's comments on an artifact. Default: only open (unresolved) ones. A comment with a drawing lists its shapes in page pixels; when the service has Chrome, the page with the drawing on it follows as an image.",
      inputSchema: z.object({
        id: idParam,
        include_resolved: z.boolean().optional(),
      }),
      annotations: { ...LOCAL, readOnlyHint: true },
    },
    tool(async ({ id, include_resolved }) => {
      const { comments } = await api<{ comments: Comment[] }>(
        fetchApi,
        `/api/artifacts/${encodeURIComponent(id)}/comments?include_resolved=${include_resolved ? "true" : "false"}`,
      );
      return comments.length ? commentsResult(id, comments) : text("No open comments.");
    }, "except-self"),
  );

  server.registerTool(
    "wait_for_comments",
    {
      title: "Wait for feedback",
      description:
        "Waits until the user writes new comments in the viewer and returns them; after the first comment it waits until the user pauses for a few seconds, so comments written in a row arrive together. It also returns early when the page reports browser errors in the viewer. Only use it in the feedback loop, after you published a version and asked the user for feedback. On timeout it says whether the page is open in the viewer and has unsent drafts, and whether to wait again or ask the user in the chat.",
      inputSchema: z.object({
        id: idParam,
        after_comment_id: z.number().int().optional().describe("Only comments with a greater id. Default: the open user comments if there are any (returned at once, also those written before this call), else only comments written from now on"),
        timeout_seconds: z.number().int().min(1).max(600).optional().describe("Default 300. Once a comment arrived, the call may run up to 5 s longer to collect the user's next comments"),
      }),
      annotations: { ...LOCAL, readOnlyHint: true },
    },
    tool(async ({ id, after_comment_id, timeout_seconds }, ctx) => {
      const base = `/api/artifacts/${encodeURIComponent(id)}/comments`;
      const signal = ctx.mcpReq.signal;
      let after = after_comment_id;
      if (after === undefined) {
        // Open user comments written before this call (e.g. while the agent
        // applied the previous batch) are still unanswered: return them at once.
        const { comments } = await api<{ comments: Comment[] }>(fetchApi, `${base}?include_resolved=true`, { signal });
        const open = comments.filter((c) => !c.resolved_at && c.source !== "agent");
        if (open.length > 0) return commentsResult(id, open);
        after = comments.at(-1)?.id ?? 0;
      }
      // Only errors reported from now on end the wait; known ones are in the notes.
      const known = await api<{ errors: BrowserError[] }>(fetchApi, `/api/artifacts/${encodeURIComponent(id)}/errors`, { signal });
      const errorsAfter = Math.max(0, ...known.errors.map((e) => e.id));

      // Long-poll in short chunks: that keeps us responsive to cancellation,
      // lets clients that asked for progress see a heartbeat (which also
      // resets their timeout), and stays below fetch's 300 s header timeout.
      const total = timeout_seconds ?? 300;
      const started = Date.now();
      const deadline = started + total * 1000;
      const progressToken = ctx.mcpReq._meta?.progressToken;
      let comments: Comment[] = [];
      let errors: BrowserError[] = [];
      let presence: Presence = { viewers: 0, visible: 0, drafts: 0, versions: [] };
      while (comments.length === 0 && errors.length === 0 && Date.now() < deadline && !signal.aborted) {
        const chunk = Math.max(1, Math.min(30, Math.round((deadline - Date.now()) / 1000)));
        ({ comments, errors, presence } = await api<{ comments: Comment[]; errors: BrowserError[]; presence: Presence }>(
          fetchApi,
          `${base}?after=${after}&wait=${chunk}&settle=${SETTLE_SECONDS}&errors_after=${errorsAfter}`,
          { signal },
        ));
        if (comments.length === 0 && errors.length === 0 && progressToken !== undefined) {
          const elapsed = Math.round((Date.now() - started) / 1000);
          const status = presenceStatus(presence) ?? "page not open in the viewer";
          await ctx.mcpReq
            .notify({
              method: "notifications/progress",
              params: { progressToken, progress: elapsed, total, message: `Waiting for comments in the viewer (${elapsed}/${total} s) – ${status}` },
            })
            .catch(() => {});
        }
      }
      const errorNote = errors.length
        ? `The page reported errors in the viewer on v${errors[0].version}:\n${formatErrors(errors)}\nFix them in a new version.`
        : "";
      if (comments.length > 0) return commentsResult(id, comments, errorNote ? `\n\n${errorNote}` : "");
      if (errorNote) return text(`No new comment yet, but ${errorNote.charAt(0).toLowerCase()}${errorNote.slice(1)}`);
      return text(`No new comment within ${total} s (after_comment_id=${after}). ${presenceAdvice(presence)}`);
    }, "except-self"),
  );

  server.registerTool(
    "resolve_comments",
    {
      title: "Resolve comments",
      description:
        "Marks comments as resolved after you addressed them in a new version. With note you leave a visible reply in the viewer (e.g. \"Done in v4: …\").",
      inputSchema: z.object({
        id: idParam,
        comment_ids: z.array(z.number().int()).min(1),
        note: z.string().optional(),
      }),
      annotations: { ...LOCAL, readOnlyHint: false, destructiveHint: false, idempotentHint: true },
    },
    tool(async ({ id, comment_ids, note }, ctx) => {
      const base = `/api/artifacts/${encodeURIComponent(id)}/comments`;
      const { updated, unknown } = await api<{ updated: number[]; unknown: number[] }>(fetchApi, `${base}/resolve`, {
        method: "POST",
        body: JSON.stringify({ ids: comment_ids }),
      });
      const unknownText = `Unknown comment ids on artifact ${id}: ${unknown.join(", ")}. Check them with read_comments.`;
      if (updated.length === 0) return fail(`Nothing resolved. ${unknownText}`);
      if (note) {
        // The agent's note is informational, so it is created already resolved.
        // The viewer shows it with the comments it answers.
        await api(fetchApi, base, {
          method: "POST",
          body: JSON.stringify({ body: note, author: agentName(ctx) ?? "Agent", source: "agent", resolved: true, reply_to: updated }),
        });
      }
      return text(`Resolved ${updated.length} comment(s): ${updated.join(", ")}.${unknown.length ? `\n${unknownText}` : ""}`);
    }, "except-self"),
  );

  return server;
}
