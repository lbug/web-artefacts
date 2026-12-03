// page_kit: a base page and small recipes (HTML snippets) that agents copy
// into their pages, so explanation and design-discussion pages look
// consistent and cost fewer tokens to write. The look comes from Basecoat
// (the shadcn/ui design as plain CSS classes), diagrams from Mermaid, charts
// from Chart.js and code highlighting from highlight.js, all from CDNs the
// viewer's CSP allows, pinned to versions that exist. Nothing here is served
// or bundled: the kit is text for the agent.

const BASECOAT = "https://cdn.jsdelivr.net/npm/basecoat-css@1.3.0/dist";
const HLJS = "https://cdnjs.cloudflare.com/ajax/libs/highlight.js/11.12.0";

export const BASE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Page title</title>
<link rel="stylesheet" href="https://fonts.googleapis.com/css2?family=Geist:wght@400..700&family=Geist+Mono&display=swap">
<link rel="stylesheet" href="${BASECOAT}/basecoat.cdn.min.css">
<script>
  // Dark mode follows the system; Basecoat switches on html.dark.
  { const m = matchMedia("(prefers-color-scheme: dark)"), set = () => document.documentElement.classList.toggle("dark", m.matches); set(); m.addEventListener("change", set); }
</script>
<style>
  body { max-width: 64rem; margin: 0 auto; padding: 2.5rem 1.25rem 4rem; line-height: 1.6; }
  main > * + * { margin-top: 1rem; }
  h1 { font-size: 1.875rem; font-weight: 700; line-height: 1.2; letter-spacing: -0.02em; }
  main > h2 { font-size: 1.25rem; font-weight: 600; margin-top: 2.5rem; }
  h3 { font-weight: 600; }
  .muted { color: var(--muted-foreground); }
  .grid { display: grid; gap: 1rem; grid-template-columns: repeat(auto-fit, minmax(16rem, 1fr)); }
  .list { list-style: disc; padding-left: 1.25rem; }
  .card.pick { box-shadow: 0 0 0 2px var(--primary); }
</style>
</head>
<body>
<main>
  <h1>Page title</h1>
  <p class="muted">One sentence: what this page shows and what you want from the reader.</p>
  <!-- recipes go here, each under an <h2> -->
</main>
</body>
</html>`;

interface Recipe {
  description: string;
  html: string;
}

export const RECIPES: Record<string, Recipe> = {
  cards: {
    description: "Comparison cards for options A/B/C, the recommended one highlighted",
    html: `<div class="grid">
  <article class="card">
    <header><h3>A: Postgres</h3><p>Managed relational database</p></header>
    <section><ul class="list"><li>Mature, transactions</li><li>One more service to run</li></ul></section>
    <footer><span class="badge" data-variant="outline">Effort: M</span></footer>
  </article>
  <article class="card pick">
    <header><h3>B: SQLite</h3><p>Embedded, one file</p></header>
    <section><ul class="list"><li>Nothing to operate</li><li>One writer at a time</li></ul></section>
    <footer><span class="badge">Recommended</span></footer>
  </article>
</div>`,
  },

  tabs: {
    description: "Tabs that switch between panels (Basecoat JS, keyboard included)",
    html: `<div class="tabs">
  <nav role="tablist" aria-orientation="horizontal">
    <button type="button" role="tab" id="tab-1" aria-controls="panel-1" aria-selected="true">Overview</button>
    <button type="button" role="tab" id="tab-2" aria-controls="panel-2">Details</button>
  </nav>
  <div role="tabpanel" id="panel-1" aria-labelledby="tab-1"><p>First panel.</p></div>
  <div role="tabpanel" id="panel-2" aria-labelledby="tab-2" hidden><p>Second panel.</p></div>
</div>
<!-- once per page -->
<script src="${BASECOAT}/js/basecoat.min.js" defer></script>
<script src="${BASECOAT}/js/tabs.min.js" defer></script>
<style>.tabs [role=tabpanel] { padding-top: 0.75rem; }</style>`,
  },

  diagram: {
    description: "Mermaid flowchart and sequence diagram, themed for light and dark",
    html: `<div class="card"><section><pre class="mermaid">
flowchart LR
  A[Request] --> B{Cached?}
  B -- yes --> C[Return]
  B -- no --> D[Query DB] --> E[Store in cache] --> C
</pre></section></div>
<div class="card"><section><pre class="mermaid">
sequenceDiagram
  participant U as User
  participant A as API
  participant D as DB
  U->>A: POST /orders
  A->>D: INSERT order
  D-->>A: id
  A-->>U: 201 Created
</pre></section></div>
<!-- once per page -->
<style>
  pre.mermaid { display: flex; justify-content: center; font-family: inherit; overflow-x: auto; }
  @media (max-width: 40rem) { pre.mermaid { justify-content: flex-start; } pre.mermaid svg { min-width: 36rem; } }
</style>
<script type="module">
  import mermaid from "https://cdn.jsdelivr.net/npm/mermaid@12.4.1/dist/mermaid.esm.min.mjs";
  const dark = document.documentElement.classList.contains("dark");
  mermaid.initialize({ startOnLoad: false, theme: dark ? "dark" : "neutral", fontFamily: getComputedStyle(document.body).fontFamily });
  await mermaid.run();
</script>`,
  },

  chart: {
    description: "Chart.js bar and line chart with readable defaults for light and dark",
    html: `<div class="grid">
  <div class="card"><header><h3>Requests per day</h3></header><section><canvas id="chart-bar"></canvas></section></div>
  <div class="card"><header><h3>p95 latency (ms)</h3></header><section><canvas id="chart-line"></canvas></section></div>
</div>
<script src="https://cdn.jsdelivr.net/npm/chart.js@4.6.2/dist/chart.umd.min.js"></script>
<script>
  {
    const css = getComputedStyle(document.documentElement);
    Chart.defaults.color = css.getPropertyValue("--muted-foreground");
    Chart.defaults.borderColor = css.getPropertyValue("--border");
    Chart.defaults.font.family = getComputedStyle(document.body).fontFamily;
    Chart.defaults.plugins.legend.position = "bottom";
    const accent = "#3b82f6", context = "#94a3b8"; // the point in blue, comparison in gray
    const days = ["Mon", "Tue", "Wed", "Thu", "Fri"];
    new Chart(document.getElementById("chart-bar"), {
      type: "bar",
      data: { labels: days, datasets: [
        { label: "This week", data: [120, 150, 90, 180, 160], backgroundColor: accent, borderRadius: 4 },
        { label: "Last week", data: [100, 130, 110, 140, 150], backgroundColor: context, borderRadius: 4 },
      ] },
    });
    new Chart(document.getElementById("chart-line"), {
      type: "line",
      data: { labels: days, datasets: [{ label: "p95", data: [210, 190, 240, 180, 170], borderColor: accent, backgroundColor: accent + "22", fill: true, tension: 0.3 }] },
      options: { plugins: { legend: { display: false } }, scales: { y: { beginAtZero: true } } },
    });
  }
</script>`,
  },

  code: {
    description: "Highlighted code with numbered callouts (①②③ in comments, explained below)",
    html: `<!-- once per page -->
<link rel="stylesheet" href="${HLJS}/styles/github.min.css" media="(prefers-color-scheme: light)">
<link rel="stylesheet" href="${HLJS}/styles/github-dark.min.css" media="(prefers-color-scheme: dark)">
<style>
  .code pre { border: 1px solid var(--border); border-radius: var(--radius); overflow: auto; font: 0.875rem/1.6 var(--font-mono); }
  .code pre code.hljs { padding: 1rem; background: var(--card); }
  .callouts { counter-reset: c; margin-top: 0.75rem; display: grid; gap: 0.25rem; font-size: 0.875rem; }
  .callouts li { counter-increment: c; display: flex; gap: 0.5rem; }
  .callouts li::before { content: counter(c); flex: none; width: 1.25rem; height: 1.25rem; border-radius: 50%; background: var(--primary); color: var(--primary-foreground); font-size: 0.75rem; display: grid; place-items: center; margin-top: 0.15rem; }
</style>
<figure class="code">
<!-- escape < and & in code as &lt; and &amp; -->
<pre><code class="language-ts">export async function getUser(id: string) {
  const hit = cache.get(id); // ①
  if (hit) return hit;
  const user = await db.users.find(id); // ②
  cache.set(id, user, { ttl: 60 }); // ③
  return user;
}</code></pre>
  <ol class="callouts">
    <li>Cache first: most reads end here.</li>
    <li>On a miss, one query to the database.</li>
    <li>Kept for 60 s, so edits show up within a minute.</li>
  </ol>
</figure>
<script src="${HLJS}/highlight.min.js"></script>
<script>hljs.highlightAll();</script>`,
  },

  "before-after": {
    description: "Two cards side by side: the current state and the proposed one",
    html: `<div class="grid">
  <article class="card">
    <header><span class="badge" data-variant="secondary">Before</span><h3>3 round trips</h3></header>
    <section><ul class="list"><li>Client fetches user, then orders, then items</li><li>p95 at 480 ms</li></ul></section>
  </article>
  <article class="card pick">
    <header><span class="badge">After</span><h3>1 round trip</h3></header>
    <section><ul class="list"><li>One endpoint returns the whole page</li><li>p95 at 160 ms</li></ul></section>
  </article>
</div>`,
  },

  "decision-matrix": {
    description: "Weighted scores per option in a table, the winning column highlighted, then the recommendation",
    html: `<style>.matrix col.win { background: color-mix(in oklab, var(--primary) 7%, transparent); } .matrix :is(td, th) { white-space: normal; } .matrix :is(td, th):not(:first-child) { text-align: center; }</style>
<div class="table-container">
<table class="table matrix">
  <colgroup><col><col><col><col class="win"></colgroup>
  <thead><tr><th>Criterion (weight)</th><th>A: Postgres</th><th>B: DynamoDB</th><th>C: SQLite</th></tr></thead>
  <tbody>
    <tr><td>Operations (×3)</td><td>2</td><td>3</td><td>5</td></tr>
    <tr><td>Concurrent writes (×2)</td><td>5</td><td>5</td><td>2</td></tr>
    <tr><td>Cost (×1)</td><td>3</td><td>2</td><td>5</td></tr>
  </tbody>
  <tfoot><tr><td>Weighted total</td><td>19</td><td>21</td><td>24</td></tr></tfoot>
</table>
</div>
<div class="alert">
  <h3>Recommendation: C, SQLite</h3>
  <section><p>Highest total: nothing to operate and the cheapest. Revisit once we need more than one writer.</p></section>
</div>`,
  },

  timeline: {
    description: "Vertical timeline of milestones, past ones filled",
    html: `<style>
  .timeline { border-left: 2px solid var(--border); margin-left: 0.4rem; }
  .timeline li { position: relative; padding: 0 0 1.25rem 1.5rem; }
  .timeline li::before { content: ""; position: absolute; left: -0.45rem; top: 0.35rem; width: 0.8rem; height: 0.8rem; border-radius: 50%; border: 2px solid var(--primary); background: var(--background); }
  .timeline li.done::before { background: var(--primary); }
  .timeline time { font-size: 0.8125rem; color: var(--muted-foreground); }
</style>
<ol class="timeline">
  <li class="done"><time>March</time><h3>Prototype</h3><p class="muted">Single node, manual deploys.</p></li>
  <li class="done"><time>May</time><h3>Beta</h3><p class="muted">20 teams, on-call rotation.</p></li>
  <li><time>September</time><h3>General availability</h3><p class="muted">SLA, billing, self-service.</p></li>
</ol>`,
  },

  walkthrough: {
    description: "Steps with Back/Next and arrow keys; posts the current step, so comments say which step they are about",
    html: `<style>.walk > section { min-height: 5rem; } .walk > footer { gap: 0.5rem; } .walk > footer span { margin-right: auto; }</style>
<div class="card walk">
  <section>
    <div class="step"><h3>Request arrives</h3><p class="muted">The load balancer picks a healthy instance.</p></div>
    <div class="step" hidden><h3>Auth</h3><p class="muted">The token is checked against the cached keys.</p></div>
    <div class="step" hidden><h3>Response</h3><p class="muted">The handler renders and caches the page.</p></div>
  </section>
  <footer>
    <span class="muted"></span>
    <button type="button" class="btn" data-variant="outline" data-step="-1">← Back</button>
    <button type="button" class="btn" data-step="1">Next →</button>
  </footer>
</div>
<script>
  {
    const walk = document.querySelector(".walk"), steps = [...walk.querySelectorAll(".step")];
    let at = 0;
    const show = (n) => {
      at = Math.max(0, Math.min(steps.length - 1, n));
      steps.forEach((s, i) => (s.hidden = i !== at));
      walk.querySelector("footer span").textContent = \`Step \${at + 1} of \${steps.length}\`;
      walk.querySelector("[data-step='-1']").disabled = at === 0;
      walk.querySelector("[data-step='1']").disabled = at === steps.length - 1;
      // A comment the user writes now arrives with the step they are on.
      parent.postMessage({ type: "web-artefacts:answer", key: "step", value: at + 1, label: \`Step \${at + 1}: \${steps[at].querySelector("h3").textContent}\` }, "*");
    };
    walk.addEventListener("click", (e) => { const b = e.target.closest("[data-step]"); if (b) show(at + Number(b.dataset.step)); });
    addEventListener("keydown", (e) => {
      if (e.defaultPrevented || e.target.closest("input, textarea, select, [contenteditable]")) return;
      if (e.key === "ArrowRight") show(at + 1);
      if (e.key === "ArrowLeft") show(at - 1);
    });
    show(0);
  }
</script>`,
  },

  live: {
    description: "Progress bar and log fed by push_data while you work (webArtefacts.onData)",
    html: `<div class="card">
  <header><h3>Migration</h3><p id="live-status">Waiting for data…</p></header>
  <section>
    <div class="progress"><span id="live-bar" style="width: 0%"></span></div>
    <ul id="live-log" class="list muted" style="margin-top: 1rem"></ul>
  </section>
</div>
<script>
  // You send: push_data({ id, key: "progress", data: { done: 3, total: 10, label: "Copying users" } })
  //      and: push_data({ id, key: "log", data: "users: 1200 rows", mode: "append" })
  webArtefacts.onData("progress", ({ done, total, label }) => {
    document.getElementById("live-bar").style.width = \`\${(100 * done) / total}%\`;
    document.getElementById("live-status").textContent = \`\${label}: \${done} of \${total}\`;
  });
  webArtefacts.onData("log", (items) => {
    document.getElementById("live-log").replaceChildren(...items.map((t) => Object.assign(document.createElement("li"), { textContent: t })));
  });
</script>`,
  },
};

const GUIDE = `Page kit: Basecoat (the shadcn/ui look as plain CSS classes) plus Mermaid, Chart.js and highlight.js, pinned to versions that exist. Start from the base page below and paste recipes into <main>; adapt their content, keep the markup. Get recipes with page_kit({ recipes: ["cards", "chart"] }).

Basecoat classes: card (with header, section, footer), badge, btn, table (in div.table-container), alert, progress, tabs; variants with data-variant="secondary", "outline" or "destructive". Helpers from the base page: .grid (responsive columns), .muted, .list (bulleted list), .card.pick (highlights the recommended card).`;

/** Without names: the guide, the recipe list and the base page. With names: those recipes. */
export function pageKit(names?: string[]): { text: string } | { error: string } {
  if (!names?.length) {
    const list = Object.entries(RECIPES).map(([name, r]) => `- ${name}: ${r.description}`).join("\n");
    return { text: `${GUIDE}\n\nRecipes:\n${list}\n\nBase page:\n${BASE}` };
  }
  const unknown = names.filter((n) => !Object.hasOwn(RECIPES, n));
  if (unknown.length) return { error: `Unknown recipe${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Available: ${Object.keys(RECIPES).join(", ")}.` };
  return { text: [...new Set(names)].map((n) => `<!-- ${n}: ${RECIPES[n].description} -->\n${RECIPES[n].html}`).join("\n\n") };
}
