// ask_user: generates a page of structured questions from a small schema, so
// agents do not hand-write forms. The page sends each answer to the viewer
// as web-artefacts:answer (see public/answers.js) and "Send answers" asks the
// viewer to send them with the user's comments (web-artefacts:send).

import { z } from "zod";

const KEY = /^[A-Za-z0-9_-]{1,64}$/;

const common = {
  id: z.string().regex(KEY).describe("Key of the answer: letters, digits, _ and -, unique per page"),
  label: z.string().min(1).describe("The question"),
  description: z.string().optional().describe("One or two sentences of context"),
  required: z.boolean().optional().describe("The user cannot send without answering it"),
};

const Option = z.object({
  label: z.string().min(1),
  value: z.string().optional().describe("What you receive; default: the label"),
  description: z.string().optional(),
});

const Preview = z.string().optional().describe("HTML preview (e.g. a draft), shown in an isolated frame: inline CSS works, scripts do not run");

export const QuestionSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("choice"),
    ...common,
    options: z.array(Option.extend({ html: Preview })).min(1).max(30).describe("Shown as cards side by side, so the user can compare drafts"),
    multiple: z.boolean().optional().describe("Several options may be picked; the answer is then a list"),
    default: z.union([z.string(), z.array(z.string())]).optional().describe("Value(s) picked at the start"),
  }),
  z.object({
    type: z.literal("rank"),
    ...common,
    options: z.array(Option).min(2).max(30).describe("Starts in this order; the answer is the list of values, first = best"),
  }),
  z.object({
    type: z.literal("scale"),
    ...common,
    min: z.number(),
    max: z.number(),
    step: z.number().positive().optional().describe("Default 1"),
    min_label: z.string().optional().describe("Text at the low end, e.g. \"Calm\""),
    max_label: z.string().optional(),
    default: z.number().optional().describe("Without a default the slider starts unset"),
  }),
  z.object({
    type: z.literal("text"),
    ...common,
    multiline: z.boolean().optional().describe("A text area instead of a single line"),
    placeholder: z.string().optional(),
    default: z.string().optional(),
  }),
  z.object({
    type: z.literal("review"),
    ...common,
    items: z
      .array(z.object({ id: z.string().regex(KEY), label: z.string().min(1), description: z.string().optional(), html: Preview }))
      .min(1)
      .max(30)
      .describe("Each one gets approve / reject and a comment; the answer is { <item id>: { decision?, comment? } }"),
    default: z.record(z.string(), z.enum(["approve", "reject"])).optional().describe("Decisions per item id at the start"),
  }),
]);

export type Question = z.infer<typeof QuestionSchema>;

/**
 * What ask_user declares to the agent: one flat object, so each field is
 * described once instead of once per type (every session pays for the
 * schema). The tool checks each question against QuestionSchema.
 */
export const QuestionInput = z.object({
  type: z.enum(["choice", "rank", "scale", "text", "review"]),
  id: z.string().describe("Answer key (letters, digits, _ -), unique"),
  label: z.string(),
  description: z.string().optional(),
  required: z.boolean().optional(),
  options: z
    .array(z.object({ label: z.string(), value: z.string().optional(), description: z.string().optional(), html: z.string().optional() }))
    .optional()
    .describe("choice, rank. html: preview of a draft (inline CSS, no scripts)"),
  multiple: z.boolean().optional().describe("choice"),
  min: z.number().optional().describe("scale; also max, step, min_label, max_label"),
  max: z.number().optional(),
  step: z.number().optional(),
  min_label: z.string().optional(),
  max_label: z.string().optional(),
  multiline: z.boolean().optional().describe("text; also placeholder"),
  placeholder: z.string().optional(),
  items: z
    .array(z.object({ id: z.string(), label: z.string(), description: z.string().optional(), html: z.string().optional() }))
    .optional()
    .describe("review: each gets approve/reject and a comment"),
  default: z.unknown().optional().describe("Initial answer"),
});

/** Checks the agent's questions against their types: the questions, or the first problem as text. */
export function parseQuestions(input: unknown[]): Question[] | string {
  const questions: Question[] = [];
  for (const [i, raw] of input.entries()) {
    const parsed = QuestionSchema.safeParse(raw);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      const id = (raw as { id?: unknown })?.id;
      return `Question ${i + 1}${typeof id === "string" ? ` ("${id}")` : ""}: ${issue.path.join(".") || "type"} – ${issue.message}`;
    }
    questions.push(parsed.data);
  }
  return checkQuestions(questions) ?? questions;
}

const optionValue = (o: { label: string; value?: string }) => o.value ?? o.label;

/** What is wrong with the questions beyond their schema, or null. */
export function checkQuestions(questions: Question[]): string | null {
  const ids = new Set<string>();
  for (const q of questions) {
    if (ids.has(q.id)) return `Question id "${q.id}" is used twice.`;
    ids.add(q.id);
    if (q.type === "choice" || q.type === "rank") {
      const values = q.options.map(optionValue);
      if (new Set(values).size !== values.length) return `Question "${q.id}": option values must be unique.`;
      if (q.type === "choice" && q.default !== undefined) {
        const defaults = [q.default].flat();
        if (Array.isArray(q.default) && !q.multiple) return `Question "${q.id}": a list as default needs multiple: true.`;
        const unknown = defaults.find((d) => !values.includes(d));
        if (unknown !== undefined) return `Question "${q.id}": default "${unknown}" is not an option value.`;
      }
    }
    if (q.type === "scale") {
      if (!(q.min < q.max)) return `Question "${q.id}": min must be less than max.`;
      if ((q.step ?? 1) > q.max - q.min) return `Question "${q.id}": step must not exceed max - min.`;
      if (q.default !== undefined && (q.default < q.min || q.default > q.max)) return `Question "${q.id}": default must lie between min and max.`;
    }
    if (q.type === "review") {
      const itemIds = q.items.map((i) => i.id);
      if (new Set(itemIds).size !== itemIds.length) return `Question "${q.id}": item ids must be unique.`;
      const unknown = Object.keys(q.default ?? {}).find((k) => !itemIds.includes(k));
      if (unknown !== undefined) return `Question "${q.id}": default for unknown item "${unknown}".`;
    }
  }
  return null;
}

const ESCAPES: Record<string, string> = { "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" };
const esc = (s: string) => s.replace(/[&<>"']/g, (c) => ESCAPES[c]);

// Option and item previews run in sandboxed srcdoc frames without scripts:
// their CSS cannot touch the form or each other, and they cannot talk to the
// viewer. They inherit the page's CSP (srcdoc needs no frame-src).
const preview = (html: string, label: string) =>
  `<iframe class="preview" sandbox="" srcdoc="${esc(html)}" title="Preview: ${esc(label)}" loading="lazy" tabindex="-1"></iframe>`;

const describe = (text?: string) => (text ? `<span class="desc">${esc(text)}</span>` : "");

function body(q: Question): string {
  const name = `q-${q.id}`;
  const labelledBy = `aria-labelledby="${name}-label"`;
  switch (q.type) {
    case "choice": {
      const defaults = [q.default ?? []].flat();
      const type = q.multiple ? "checkbox" : "radio";
      const options = q.options.map((o) => {
        const value = optionValue(o);
        return `<div class="option">
<label>${o.html ? preview(o.html, o.label) : ""}<span class="o-row"><input type="${type}" name="${name}" value="${esc(value)}"${defaults.includes(value) ? " checked" : ""}><span class="o-text"><span class="o-label">${esc(o.label)}</span>${describe(o.description)}</span></span></label>
${o.html ? `<button type="button" class="enlarge" aria-pressed="false" aria-label="Enlarge the preview of ${esc(o.label)}">Enlarge</button>` : ""}
</div>`;
      });
      const previews = q.options.some((o) => o.html);
      return `<div class="options${previews ? " previews" : ""}" role="group" ${labelledBy}>\n${options.join("\n")}\n</div>`;
    }
    case "rank": {
      const items = q.options.map((o, i) => `<li tabindex="0" data-value="${esc(optionValue(o))}"><span class="handle" aria-hidden="true"></span><span class="pos">${i + 1}</span><span class="o-text"><span class="o-label">${esc(o.label)}</span>${describe(o.description)}</span><button type="button" class="move" data-delta="-1" aria-label="Move ${esc(o.label)} up">↑</button><button type="button" class="move" data-delta="1" aria-label="Move ${esc(o.label)} down">↓</button></li>`);
      return `<ol class="rank" ${labelledBy} aria-describedby="${name}-hint">\n${items.join("\n")}\n</ol>
<p class="hint" id="${name}-hint">Drag the items, or focus one and press Alt+↑ / Alt+↓. First = best.</p>`;
    }
    case "scale": {
      const value = q.default ?? (q.min + q.max) / 2;
      return `<div class="scale${q.default === undefined ? " unset" : ""}"><input type="range" id="${name}-input" min="${q.min}" max="${q.max}" step="${q.step ?? 1}" value="${value}" ${labelledBy}><output for="${name}-input">${q.default ?? "–"}</output></div>
<div class="ends"><span>${esc(q.min_label ?? String(q.min))}</span><span>${esc(q.max_label ?? String(q.max))}</span></div>`;
    }
    case "text": {
      const placeholder = q.placeholder ? ` placeholder="${esc(q.placeholder)}"` : "";
      return q.multiline
        ? `<textarea class="text-input" rows="4" maxlength="8000" ${labelledBy}${placeholder}>${esc(q.default ?? "")}</textarea>`
        : `<input class="text-input" type="text" maxlength="1000" value="${esc(q.default ?? "")}" ${labelledBy}${placeholder}>`;
    }
    case "review": {
      const items = q.items.map((item) => {
        const decision = q.default?.[item.id];
        const radio = (value: string, text: string) =>
          `<label class="${value}"><input type="radio" name="${name}-${item.id}" value="${value}"${decision === value ? " checked" : ""}>${text}</label>`;
        return `<li class="r-item" data-item="${item.id}">
<div class="r-head"><span class="o-text"><span class="o-label">${esc(item.label)}</span>${describe(item.description)}</span><span class="seg" role="radiogroup" aria-label="${esc(item.label)}">${radio("approve", "Approve")}${radio("reject", "Reject")}</span></div>
${item.html ? preview(item.html, item.label) : ""}<textarea rows="1" maxlength="500" placeholder="Comment (optional)" aria-label="Comment on ${esc(item.label)}"></textarea>
</li>`;
      });
      return `<ul class="review" ${labelledBy}>\n${items.join("\n")}\n</ul>`;
    }
  }
}

function section(q: Question): string {
  return `<section class="q" data-q="${q.id}" data-type="${q.type}">
<div class="q-head"><h2 id="q-${q.id}-label">${esc(q.label)}</h2>${q.required ? `<span class="req">Required</span>` : ""}</div>
${q.description ? `<p class="q-desc">${esc(q.description)}</p>` : ""}
${body(q)}
</section>`;
}

/** The complete page for ask_user. */
export function askPage(input: { title: string; questions: Question[]; intro_html?: string }): string {
  // What the script needs to read answers and describe them; < is escaped so the JSON cannot end its script element.
  const data = input.questions.map((q) => ({
    id: q.id,
    type: q.type,
    label: q.label,
    required: q.required === true,
    multiple: q.type === "choice" && q.multiple === true,
    set: q.type !== "scale" || q.default !== undefined,
    options: q.type === "choice" || q.type === "rank" ? q.options.map((o) => ({ value: optionValue(o), label: o.label })) : undefined,
    items: q.type === "review" ? q.items.map((i) => ({ id: i.id, label: i.label })) : undefined,
  }));
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>${esc(input.title)}</title>
<style>${STYLE}</style>
</head>
<body>
<main>
<header><h1>${esc(input.title)}</h1>${input.intro_html ? `\n<div class="intro">${input.intro_html}</div>` : ""}</header>
${input.questions.map(section).join("\n")}
<section class="summary" aria-labelledby="summary-label">
<h2 id="summary-label">Summary</h2>
<dl id="summary"></dl>
<div class="actions"><p id="status" role="status"></p><button type="button" id="send" class="btn primary">Send answers</button></div>
</section>
</main>
<script type="application/json" id="ask-data">${JSON.stringify(data).replace(/</g, "\\u003c")}</script>
<script>${SCRIPT}</script>
</body>
</html>
`;
}

// The viewer's look (public/app.css): same colors, radii and type.
const STYLE = `
:root {
  --bg: #f6f6f4; --panel: #fff; --panel-2: #f0f0ed; --text: #1d1d1b; --muted: #6b6b66; --border: #e2e2dd;
  --accent: #4f6bed; --accent-text: #fff; --ok: #1f8a46; --bad: #c0392b; --warn: #b45309;
  --shadow: 0 1px 2px rgb(0 0 0 / 0.05), 0 4px 16px rgb(0 0 0 / 0.06); --radius: 10px;
  --font: ui-sans-serif, system-ui, -apple-system, "Segoe UI", Roboto, sans-serif;
  color-scheme: light dark;
}
@media (prefers-color-scheme: dark) {
  :root { --bg: #151514; --panel: #1e1e1c; --panel-2: #262624; --text: #ececea; --muted: #9a9a94; --border: #33332f;
    --accent: #7b8ff5; --accent-text: #0f1020; --ok: #5cc581; --bad: #f08a7e; --warn: #f2b45a;
    --shadow: 0 1px 2px rgb(0 0 0 / 0.3), 0 4px 16px rgb(0 0 0 / 0.3); }
}
* { box-sizing: border-box; }
body { margin: 0; background: var(--bg); color: var(--text); font: 14px/1.45 var(--font); -webkit-font-smoothing: antialiased; }
button, input, textarea { font: inherit; color: inherit; }
main { max-width: 960px; margin: 0 auto; padding: 32px 16px 48px; display: grid; gap: 16px; }
h1 { font-size: 22px; margin: 0; }
.intro { margin-top: 6px; color: var(--muted); }
.intro > :first-child { margin-top: 0; } .intro > :last-child { margin-bottom: 0; }
section { background: var(--panel); border: 1px solid var(--border); border-radius: var(--radius); box-shadow: var(--shadow); padding: 16px 18px 18px; }
section.missing { border-color: var(--warn); box-shadow: 0 0 0 3px color-mix(in srgb, var(--warn) 20%, transparent); }
.q-head { display: flex; align-items: baseline; gap: 8px; }
h2 { font-size: 15px; margin: 0 0 10px; }
.q-head h2 { margin-bottom: 12px; }
.req { font-size: 11.5px; color: var(--muted); border: 1px solid var(--border); border-radius: 999px; padding: 0 7px; }
.q-desc { margin: -8px 0 12px; color: var(--muted); }
.desc { display: block; color: var(--muted); font-size: 13px; }
.o-label { font-weight: 600; }
input:focus-visible, textarea:focus-visible, button:focus-visible, li:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }

.options { display: grid; grid-template-columns: repeat(auto-fill, minmax(200px, 1fr)); gap: 10px; }
.options.previews { grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); grid-auto-flow: dense; }
.option { position: relative; border: 1px solid var(--border); border-radius: var(--radius); background: var(--panel); transition: border-color .15s, box-shadow .15s; }
.option:hover { border-color: var(--muted); }
.option:has(input:checked) { border-color: var(--accent); box-shadow: 0 0 0 1px var(--accent); }
.option label { display: grid; cursor: pointer; }
.option .preview { display: block; width: 100%; height: 220px; border: 0; border-bottom: 1px solid var(--border); border-radius: var(--radius) var(--radius) 0 0; background: #fff; pointer-events: none; }
.option.wide { grid-column: 1 / -1; }
.option.wide .preview { height: min(70vh, 640px); pointer-events: auto; }
.o-row { display: flex; gap: 10px; align-items: flex-start; padding: 10px 12px; }
.o-row input { margin: 3px 0 0; accent-color: var(--accent); flex: none; }
.enlarge { position: absolute; top: 8px; right: 8px; height: 26px; padding: 0 10px; border: 1px solid var(--border); border-radius: 999px; background: var(--panel); font-size: 12px; cursor: pointer; box-shadow: var(--shadow); }
.enlarge[aria-pressed="true"] { background: var(--panel-2); border-color: var(--muted); }

.rank { list-style: none; margin: 0; padding: 0; display: grid; gap: 6px; }
.rank li { display: flex; align-items: center; gap: 10px; padding: 8px 8px 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); cursor: grab; touch-action: none; user-select: none; }
.rank li.dragging { cursor: grabbing; border-color: var(--accent); box-shadow: var(--shadow); position: relative; z-index: 1; }
.rank .handle { width: 10px; height: 16px; flex: none; background: radial-gradient(circle, var(--muted) 1.2px, transparent 1.6px) 0 0 / 5px 5px; opacity: .7; }
.rank .pos { min-width: 22px; height: 22px; border-radius: 999px; background: var(--panel-2); color: var(--muted); font-size: 12px; font-weight: 600; display: grid; place-items: center; flex: none; }
.rank .o-text { flex: 1; min-width: 0; }
.move { width: 28px; height: 28px; border: 1px solid var(--border); border-radius: 6px; background: var(--panel); cursor: pointer; flex: none; }
.move:hover:not(:disabled) { background: var(--panel-2); }
.move:disabled { opacity: .35; cursor: default; }
.hint { margin: 8px 0 0; font-size: 12px; color: var(--muted); }

.scale { display: flex; align-items: center; gap: 14px; }
.scale input { flex: 1; accent-color: var(--accent); }
.scale output { min-width: 48px; text-align: center; font-weight: 600; font-variant-numeric: tabular-nums; padding: 2px 8px; border-radius: 6px; background: var(--panel-2); }
.scale.unset input { accent-color: var(--muted); opacity: .6; }
.scale.unset output { color: var(--muted); font-weight: 400; }
.ends { display: flex; justify-content: space-between; margin-right: 62px; font-size: 12px; color: var(--muted); }

.text-input, .review textarea { width: 100%; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); resize: vertical; }
input.text-input { height: 36px; }

.review { list-style: none; margin: 0; padding: 0; display: grid; gap: 8px; }
.r-item { border: 1px solid var(--border); border-radius: var(--radius); padding: 10px 12px; display: grid; gap: 8px; }
.r-item:has(.approve input:checked) { border-left: 3px solid var(--ok); }
.r-item:has(.reject input:checked) { border-left: 3px solid var(--bad); }
.r-head { display: flex; align-items: flex-start; gap: 12px; }
.r-head .o-text { flex: 1; min-width: 0; }
.r-item .preview { width: 100%; height: 200px; border: 1px solid var(--border); border-radius: 8px; background: #fff; }
.review textarea { min-height: 34px; }
.seg { display: inline-flex; flex: none; }
.seg label { display: inline-flex; align-items: center; gap: 6px; height: 30px; padding: 0 12px; border: 1px solid var(--border); background: var(--panel); cursor: pointer; font-size: 13px; }
.seg label:first-child { border-radius: 8px 0 0 8px; }
.seg label + label { margin-left: -1px; border-radius: 0 8px 8px 0; }
.seg input { position: absolute; opacity: 0; width: 1px; height: 1px; }
.seg label:has(input:focus-visible) { outline: 2px solid var(--accent); outline-offset: 1px; position: relative; z-index: 1; }
.seg .approve:has(input:checked) { background: color-mix(in srgb, var(--ok) 15%, var(--panel)); border-color: var(--ok); color: var(--ok); font-weight: 600; position: relative; }
.seg .reject:has(input:checked) { background: color-mix(in srgb, var(--bad) 15%, var(--panel)); border-color: var(--bad); color: var(--bad); font-weight: 600; position: relative; }

.summary dl { display: grid; grid-template-columns: minmax(120px, max-content) 1fr; gap: 6px 16px; margin: 0 0 14px; }
.summary dt { color: var(--muted); }
.summary dd { margin: 0; overflow-wrap: anywhere; }
.summary dd.none { color: var(--muted); }
.summary dd.missing { color: var(--warn); font-weight: 600; }
.actions { display: flex; align-items: center; gap: 12px; border-top: 1px solid var(--border); padding-top: 14px; }
#status { margin: 0 auto 0 0; color: var(--muted); font-size: 13px; }
.btn { height: 36px; padding: 0 16px; border: 1px solid var(--border); border-radius: 8px; background: var(--panel); cursor: pointer; font-weight: 600; }
.btn.primary { background: var(--accent); border-color: var(--accent); color: var(--accent-text); }
.btn.primary:hover:not(:disabled) { filter: brightness(1.05); }
.btn:disabled { opacity: .5; cursor: default; }
@media (max-width: 560px) { .r-head { flex-direction: column; } .summary dl { grid-template-columns: 1fr; } .summary dd { margin-bottom: 6px; } }
`;

// Plain browser JavaScript; no backticks or template placeholders, as it lives in a template literal.
const SCRIPT = String.raw`
(() => {
  const questions = JSON.parse(document.getElementById("ask-data").textContent);
  const inViewer = window.parent !== window;
  const sectionOf = (q) => document.querySelector('[data-q="' + q.id + '"]');
  const sendBtn = document.getElementById("send");
  const status = document.getElementById("status");
  let warned = false; // the status lists unanswered required questions

  function valueOf(q) {
    const el = sectionOf(q);
    switch (q.type) {
      case "choice": {
        const picked = [...el.querySelectorAll(".option input:checked")].map((i) => i.value);
        return q.multiple ? (picked.length ? picked : undefined) : picked[0];
      }
      case "rank": return [...el.querySelectorAll(".rank > li")].map((li) => li.dataset.value);
      case "scale": return q.set ? Number(el.querySelector("input").value) : undefined;
      case "text": return el.querySelector(".text-input").value.trim() || undefined;
      case "review": {
        const out = {};
        for (const item of el.querySelectorAll(".r-item")) {
          const decision = item.querySelector("input:checked")?.value;
          const comment = item.querySelector("textarea").value.trim();
          if (decision || comment) out[item.dataset.item] = Object.assign(decision ? { decision } : {}, comment ? { comment } : {});
        }
        return Object.keys(out).length ? out : undefined;
      }
    }
  }

  const complete = (q) => {
    const v = valueOf(q);
    return q.type === "review" ? !!v && q.items.every((i) => v[i.id]?.decision) : v !== undefined;
  };

  const optionLabel = (q, v) => (q.options.find((o) => o.value === v) || { label: v }).label;
  function describe(q, v) {
    switch (q.type) {
      case "choice": return [].concat(v).map((x) => optionLabel(q, x)).join(", ");
      case "rank": return v.map((x, i) => (i + 1) + ". " + optionLabel(q, x)).join("  ");
      case "scale": return String(v);
      case "text": return v.length > 300 ? v.slice(0, 300) + "…" : v;
      case "review": return q.items.filter((i) => v[i.id]).map((i) => {
        const a = v[i.id];
        return (a.decision === "approve" ? "✓ " : a.decision === "reject" ? "✗ " : "") + i.label + (a.comment ? " (" + a.comment + ")" : "");
      }).join(", ");
    }
  }
  const labelFor = (q, v) => q.label + (/[?:]$/.test(q.label) ? " " : ": ") + describe(q, v);

  // Every change goes to the viewer at once, where it waits next to the
  // comment box; null takes an answer back.
  function postAnswer(q) {
    const v = valueOf(q);
    if (inViewer) window.parent.postMessage({ type: "web-artefacts:answer", key: q.id, value: v === undefined ? null : v, label: v === undefined ? undefined : labelFor(q, v) }, "*");
    renderSummary();
  }

  function renderSummary() {
    const dl = document.getElementById("summary");
    dl.replaceChildren();
    for (const q of questions) {
      const v = valueOf(q);
      const dt = document.createElement("dt");
      const dd = document.createElement("dd");
      dt.textContent = q.label;
      if (v !== undefined) dd.textContent = describe(q, v);
      else {
        dd.textContent = q.required ? "Required – not answered yet" : "Not answered";
        dd.className = q.required ? "missing" : "none";
      }
      dl.append(dt, dd);
    }
    if (warned && !questions.some((q) => q.required && !complete(q))) {
      warned = false;
      status.textContent = "";
    }
  }

  const later = (fn, ms) => { let t; return () => { clearTimeout(t); t = setTimeout(fn, ms); }; };

  for (const q of questions) {
    const el = sectionOf(q);
    const changed = () => { el.classList.remove("missing"); postAnswer(q); };
    if (q.type === "choice") {
      el.addEventListener("change", changed);
      for (const btn of el.querySelectorAll(".enlarge")) btn.addEventListener("click", () => {
        const wide = btn.closest(".option").classList.toggle("wide");
        btn.setAttribute("aria-pressed", String(wide));
        btn.textContent = wide ? "Shrink" : "Enlarge";
      });
    }
    if (q.type === "text" || q.type === "review") {
      el.addEventListener("change", changed);
      el.addEventListener("input", later(changed, 500));
    }
    if (q.type === "scale") {
      const input = el.querySelector("input");
      const output = el.querySelector("output");
      input.addEventListener("input", () => {
        q.set = true;
        el.querySelector(".scale").classList.remove("unset");
        output.textContent = input.value;
      });
      input.addEventListener("change", changed);
    }
    if (q.type === "rank") setUpRank(q, el.querySelector(".rank"), changed);
  }

  function setUpRank(q, list, changed) {
    const renumber = () => [...list.children].forEach((li, i, all) => {
      li.querySelector(".pos").textContent = i + 1;
      li.querySelector('[data-delta="-1"]').disabled = i === 0;
      li.querySelector('[data-delta="1"]').disabled = i === all.length - 1;
    });
    const move = (li, delta) => {
      const target = delta < 0 ? li.previousElementSibling : li.nextElementSibling;
      if (!target) return false;
      list.insertBefore(li, delta < 0 ? target : target.nextElementSibling);
      renumber();
      changed();
      return true;
    };
    list.addEventListener("click", (e) => {
      const btn = e.target.closest(".move");
      if (!btn) return;
      const li = btn.closest("li");
      move(li, Number(btn.dataset.delta));
      (btn.disabled ? li : btn).focus();
    });
    list.addEventListener("keydown", (e) => {
      const li = e.target.closest("li");
      if (!li || !e.altKey || (e.key !== "ArrowUp" && e.key !== "ArrowDown")) return;
      e.preventDefault();
      if (move(li, e.key === "ArrowUp" ? -1 : 1)) li.focus();
    });
    // Dragging with mouse, pen or finger: the item follows the pointer's place among the others.
    list.addEventListener("pointerdown", (e) => {
      const li = e.target.closest("li");
      if (!li || e.button !== 0 || e.target.closest("button")) return;
      e.preventDefault();
      li.focus();
      li.classList.add("dragging");
      const before = [...list.children].map((x) => x.dataset.value).join("\n");
      const onMove = (ev) => {
        const next = [...list.children].find((o) => o !== li && ev.clientY < o.getBoundingClientRect().top + o.getBoundingClientRect().height / 2) || null;
        if (next !== li.nextElementSibling) list.insertBefore(li, next);
        renumber();
      };
      const onUp = () => {
        removeEventListener("pointermove", onMove);
        removeEventListener("pointerup", onUp);
        removeEventListener("pointercancel", onUp);
        li.classList.remove("dragging");
        if ([...list.children].map((x) => x.dataset.value).join("\n") !== before) changed();
      };
      addEventListener("pointermove", onMove);
      addEventListener("pointerup", onUp);
      addEventListener("pointercancel", onUp);
    });
    renumber();
  }

  // Sends every answer (defaults and untouched rankings included), then asks
  // the viewer to send them with the user's comment and drafts.
  let replyTimer;
  sendBtn.addEventListener("click", () => {
    const missing = questions.filter((q) => q.required && !complete(q));
    for (const q of questions) sectionOf(q).classList.toggle("missing", missing.includes(q));
    if (missing.length) {
      warned = true;
      status.textContent = "Please answer: " + missing.map((q) => q.label).join("; ");
      sectionOf(missing[0]).scrollIntoView({ behavior: "smooth", block: "center" });
      sectionOf(missing[0]).querySelector("input, textarea, li")?.focus({ preventScroll: true });
      return;
    }
    if (!questions.some((q) => valueOf(q) !== undefined)) {
      status.textContent = "Answer at least one question first.";
      return;
    }
    for (const q of questions) postAnswer(q);
    window.parent.postMessage({ type: "web-artefacts:send" }, "*");
    sendBtn.disabled = true;
    status.textContent = "Sending…";
    clearTimeout(replyTimer);
    replyTimer = setTimeout(() => {
      sendBtn.disabled = false;
      status.textContent = "The viewer did not send – use its Send button next to the comment box.";
    }, 8000);
  });
  addEventListener("message", (e) => {
    if (e.source !== window.parent || e.data?.type !== "web-artefacts:sent") return;
    clearTimeout(replyTimer);
    sendBtn.disabled = false;
    sendBtn.textContent = e.data.ok ? "Send again" : "Send answers";
    status.textContent = e.data.ok ? "Sent – the agent has your answers. Change any and send again if needed." : "Not sent – the viewer shows why.";
  });

  if (!inViewer) {
    sendBtn.disabled = true;
    status.textContent = "Open this page in the web-artefacts viewer to send your answers.";
  }
  renderSummary();
})();
`;
