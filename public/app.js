import { answerFromMessage, answerText, MAX_ANSWERS } from "./answers.js";
import { diffLines, hunks } from "./diff.js";

const root = document.getElementById("app");

// ---------- tiny DOM helpers ----------

function h(tag, attrs = {}, ...children) {
  const el = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) {
    if (v == null || v === false) continue;
    if (k.startsWith("on")) el.addEventListener(k.slice(2).toLowerCase(), v);
    else if (k === "class") el.className = v;
    else el.setAttribute(k, v === true ? "" : v);
  }
  for (const c of children.flat()) if (c != null && c !== false) el.append(c instanceof Node ? c : String(c));
  return el;
}

async function api(path, init) {
  const res = await fetch(path, { ...init, headers: { "content-type": "application/json", ...(init?.headers ?? {}) } });
  if (!res.ok) throw new Error((await res.json().catch(() => ({}))).error ?? `HTTP ${res.status}`);
  return res.headers.get("content-type")?.includes("json") ? res.json() : res.text();
}

const rtf = new Intl.RelativeTimeFormat("en", { numeric: "auto" });
function ago(iso) {
  const s = (new Date(iso).getTime() - Date.now()) / 1000;
  const units = [["year", 31536000], ["month", 2592000], ["day", 86400], ["hour", 3600], ["minute", 60]];
  for (const [u, sec] of units) if (Math.abs(s) >= sec) return rtf.format(Math.round(s / sec), u);
  return "just now";
}
const fullDate = (iso) => new Date(iso).toLocaleString();

const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch {} },
  remove(k) { try { localStorage.removeItem(k); } catch {} },
};

let toastTimer;
function toast(message, action) {
  document.querySelector(".toast")?.remove();
  const el = h("div", { class: "toast", role: "status" }, message,
    action && h("button", { class: "btn", onclick: () => { action.run(); el.remove(); } }, action.label));
  document.body.append(el);
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.remove(), action ? 10000 : 3500);
}

// ---------- index ----------

// Thumbnails are live, scaled-down renders of the latest version, rendered
// at a fixed desktop size so every tile shows the same "camera" view.
const THUMB_W = 1280, THUMB_H = 800;
const thumbResize = new ResizeObserver((entries) => {
  for (const e of entries) e.target.firstElementChild?.style.setProperty("transform", `scale(${e.contentRect.width / THUMB_W})`);
});

function thumbFrame(src) {
  return h("iframe", {
    src,
    sandbox: "allow-scripts", // no modals, downloads or popups from a thumbnail
    loading: "lazy",
    tabindex: "-1",
    "aria-hidden": "true",
    referrerpolicy: "no-referrer",
    width: THUMB_W,
    height: THUMB_H,
  });
}

// Project filter values: all projects, artifacts without a project, or one project.
const ALL = "all", NONE = "none", projectKey = (p) => (p == null ? NONE : `p:${p}`);
const PAGE_SIZE = 100;
// A query with a word this long also searches the page text (like /api/search,
// whose trigram index cannot match shorter words); shorter ones filter titles.
const MIN_TERM_LENGTH = 3;
const searchable = (q) => q.split(/\s+/).some((t) => [...t].length >= MIN_TERM_LENGTH);

// A search snippet with its matches («like this») marked.
const snippetNodes = (text) => text.split(/[«»]/).map((part, i) => (i % 2 ? h("mark", {}, part) : part));

async function renderIndex() {
  document.title = "Artifacts";
  // Filters live in the URL, so they survive going to an artifact and back.
  const params = new URLSearchParams(location.search);
  const filter = {
    q: params.get("q") ?? "",
    project: params.has("project") ? projectKey(params.get("project") || null) : ALL,
    page: Math.max(1, Math.floor(Number(params.get("page"))) || 1),
    archived: params.get("archived") === "1", // show the archived artifacts instead of the others
  };
  const search = h("input", { type: "search", class: "btn search", placeholder: "Search titles and content", value: filter.q, "aria-label": "Search" });
  const projects = h("select", { class: "btn", "aria-label": "Project" });
  const archivedBtn = h("button", { class: "btn", "aria-pressed": String(filter.archived), title: "Show the archived artifacts instead of the others", onclick: () => {
    filter.archived = !filter.archived;
    filter.page = 1;
    archivedBtn.setAttribute("aria-pressed", String(filter.archived));
    updateUrl();
    refresh();
  } }, "Archived");
  const toolbar = h("div", { class: "toolbar", hidden: true }, search, projects, archivedBtn);
  const list = h("div", { class: "gallery" });
  const noMatch = h("div", { class: "empty", hidden: true }, h("p", { class: "muted" }, "No artifacts match the filter."));
  // Built once and only updated, so a live refresh never swaps a button out from under a click.
  const go = (step) => { filter.page += step; render(); updateUrl(); window.scrollTo(0, 0); };
  const prev = h("button", { class: "btn", onclick: () => go(-1) }, "‹ Previous");
  const next = h("button", { class: "btn", onclick: () => go(1) }, "Next ›");
  const range = h("span", { class: "muted" });
  const pager = h("nav", { class: "pager", hidden: true, "aria-label": "Pages" }, prev, range, next);
  const sub = h("p", { class: "sub muted" });
  root.replaceChildren(h("main", { class: "index" },
    h("h1", {}, "Artifacts"),
    sub,
    toolbar, list, noMatch, pager));

  let items = []; // all artifacts, most recently updated first
  let hits = null; // full-text search results for filter.q: id -> snippet, best first; null = title filter
  const cards = new Map(); // id -> { el, version, thumb, meta, badge, title, snippet }, for the current page only

  function card(a) {
    const thumb = h("div", { class: "thumb" }, thumbFrame(a.raw_url));
    thumbResize.observe(thumb);
    const meta = h("div", { class: "meta" });
    const badge = h("span", { class: "badge", title: "Open comments" });
    const title = h("a", { class: "title", href: `/a/${a.id}` });
    const snippet = h("div", { class: "snippet", hidden: true });
    const el = h("div", { class: "tile" }, thumb, h("div", { class: "info" }, h("div", { class: "row" }, title, badge), snippet, meta));
    return { el, thumb, meta, badge, title, snippet, version: a.latest_version };
  }

  // Filters all artifacts and shows one page of the matches. Only that page
  // has cards, so thousands of artifacts do not mean thousands of iframes.
  // Search results fit on one page: the API returns at most PAGE_SIZE.
  function render() {
    const q = filter.q.trim().toLowerCase();
    const inProject = (a) => filter.project === ALL || projectKey(a.project) === filter.project;
    const byId = new Map(items.map((a) => [a.id, a]));
    const found = hits
      ? [...hits.keys()].map((id) => byId.get(id)).filter((a) => a && inProject(a))
      : items.filter((a) => inProject(a) && a.title.toLowerCase().includes(q));
    const pages = Math.max(1, Math.ceil(found.length / PAGE_SIZE));
    filter.page = Math.min(filter.page, pages);
    const shown = found.slice((filter.page - 1) * PAGE_SIZE, filter.page * PAGE_SIZE);

    const seen = new Set();
    shown.forEach((a, i) => {
      seen.add(a.id);
      let c = cards.get(a.id);
      if (!c) cards.set(a.id, (c = card(a)));
      else if (c.version !== a.latest_version) {
        c.version = a.latest_version;
        c.thumb.firstElementChild.src = a.raw_url;
      }
      c.title.textContent = a.title;
      c.title.title = a.title;
      c.meta.replaceChildren(
        h("span", { class: "ver" }, `v${a.latest_version}`),
        a.project ? ` · ${a.project}` : "",
        a.latest_agent ? ` · ${a.latest_agent}` : "",
        h("span", { title: fullDate(a.updated_at) }, ` · ${ago(a.updated_at)}`));
      c.badge.textContent = a.open_comments;
      c.badge.hidden = !(a.open_comments > 0);
      // A match in the title alone comes back as the title: nothing to add.
      const snippet = hits?.get(a.id);
      c.snippet.hidden = !snippet || snippet.replace(/[«»]/g, "") === a.title;
      c.snippet.replaceChildren(...(snippet ? snippetNodes(snippet) : []));
      // Move only cards that are out of place: moving an iframe reloads it.
      if (list.children[i] !== c.el) list.insertBefore(c.el, list.children[i] ?? null);
    });
    for (const [id, c] of cards) if (!seen.has(id)) { thumbResize.unobserve(c.thumb); c.el.remove(); cards.delete(id); }

    noMatch.hidden = items.length === 0 || found.length > 0;
    pager.hidden = pages === 1;
    prev.disabled = filter.page === 1;
    next.disabled = filter.page === pages;
    const start = (filter.page - 1) * PAGE_SIZE;
    range.textContent = `${start + 1}–${start + shown.length} of ${found.length}`;
  }

  function updateUrl() {
    const url = new URL(location.href);
    filter.q ? url.searchParams.set("q", filter.q) : url.searchParams.delete("q");
    if (filter.project === ALL) url.searchParams.delete("project");
    else url.searchParams.set("project", filter.project === NONE ? "" : filter.project.slice(2));
    filter.page > 1 ? url.searchParams.set("page", filter.page) : url.searchParams.delete("page");
    filter.archived ? url.searchParams.set("archived", "1") : url.searchParams.delete("archived");
    history.replaceState(null, "", url);
  }

  // A new filter starts on the first page.
  // Short queries filter titles right away; longer ones wait for the search,
  // so the list does not flicker between both while typing.
  let searchTimer;
  search.addEventListener("input", () => {
    filter.q = search.value;
    filter.page = 1;
    updateUrl();
    clearTimeout(searchTimer);
    searchTimer = setTimeout(async () => (await runSearch()) && render(), searchable(filter.q) ? 200 : 0);
  });
  projects.addEventListener("change", () => { filter.project = projects.value; filter.page = 1; render(); updateUrl(); });

  // Rebuilds the project options only when the set of projects changed, so an open dropdown is left alone.
  function renderProjects(items) {
    const names = [...new Set(items.map((a) => a.project).filter((p) => p != null))].sort((a, b) => a.localeCompare(b));
    const options = [[ALL, "All projects"], ...names.map((p) => [projectKey(p), p])];
    if (items.some((a) => a.project == null)) options.push([NONE, "No project"]);
    // Keep a selected project from the URL visible even when it has no artifacts (any more).
    if (!options.some(([key]) => key === filter.project)) options.push([filter.project, filter.project === NONE ? "No project" : filter.project.slice(2)]);
    const signature = JSON.stringify(options);
    if (projects.dataset.signature === signature) return;
    projects.dataset.signature = signature;
    projects.replaceChildren(...options.map(([key, label]) => h("option", { value: key }, label)));
    projects.value = filter.project;
  }

  // Sets `hits` for the current query. Returns false when a newer search has
  // started meanwhile, whose result counts instead.
  let searchSeq = 0;
  async function runSearch() {
    const seq = ++searchSeq;
    const q = filter.q.trim();
    let result = null;
    if (searchable(q)) {
      try {
        const query = new URLSearchParams({ q, limit: PAGE_SIZE, ...(filter.archived ? { archived: "true" } : {}) });
        result = new Map((await api(`/api/search?${query}`)).map((hit) => [hit.id, hit.snippet]));
      } catch {} // the title filter still works
    }
    if (seq !== searchSeq) return false;
    hits = result;
    return true;
  }

  async function refresh() {
    const archived = filter.archived;
    sub.textContent = archived
      ? "Archived artifacts are hidden from the gallery and from agents. “web-artefacts prune” deletes them for good."
      : "Pages published by your coding agents. New versions show up live.";
    let fetched, noToolbar;
    try {
      fetched = await api(archived ? "/api/artifacts?archived=true" : "/api/artifacts");
      // Without active artifacts, the toolbar stays only if there are archived ones to switch to.
      noToolbar = fetched.length === 0 && !archived && (await api("/api/artifacts?archived=true&limit=1")).length === 0;
    } catch (e) { list.replaceChildren(h("div", { class: "error" }, e.message)); return; }
    if (archived !== filter.archived) return; // switched meanwhile; that refresh counts
    items = fetched;
    toolbar.hidden = noToolbar;
    await runSearch(); // page text may have changed too
    if (items.length === 0) {
      for (const c of cards.values()) thumbResize.unobserve(c.thumb);
      cards.clear();
      noMatch.hidden = true;
      pager.hidden = true;
      list.replaceChildren(h("div", { class: "empty" }, ...(archived
        ? [h("p", {}, "No archived artifacts.")]
        : [h("p", {}, "No artifacts yet."),
          h("p", { class: "muted" }, "Ask your agent to publish a page with ", h("code", {}, "publish_artifact"), ".")])));
      return;
    }
    list.querySelector(".empty, .error")?.remove();
    renderProjects(items);
    render();
  }
  await refresh();

  // Live updates: changes to any artifact trigger one re-fetch (a burst of
  // events, one fetch). If the event stream keeps failing, poll instead.
  let refreshTimer;
  const refreshSoon = () => { clearTimeout(refreshTimer); refreshTimer = setTimeout(refresh, 300); };
  const events = new EventSource("/api/events");
  let failures = 0;
  events.addEventListener("open", () => { failures = 0; });
  // "hello" also follows every reconnect: catch up on what was missed.
  for (const type of ["hello", "created", "version", "comment", "resolved"]) events.addEventListener(type, refreshSoon);
  events.addEventListener("error", () => {
    if (events.readyState !== EventSource.CLOSED && ++failures < 3) return;
    events.close();
    setInterval(() => document.visibilityState === "visible" && refresh(), 5000);
  });
}

// ---------- viewer ----------

async function renderViewer(id) {
  const params = new URLSearchParams(location.search);
  const state = {
    meta: null,
    version: Number(params.get("v")) || null, // null = follow latest
    mode: ["diff", "compare"].includes(params.get("mode")) ? params.get("mode") : "preview",
    compareTo: null,
    showResolved: store.get("showResolved", "0") === "1",
    panelOpen: store.get("panelOpen", "1") === "1",
  };

  const current = () => state.version ?? state.meta.latest_version;
  const following = () => state.version == null;

  // Layout skeleton (built once, updated in place so the iframe is not recreated needlessly).
  const titleEl = h("div", { class: "title" });
  const liveDot = h("span", { class: "live", title: "Live connection" });
  const versionSelect = h("select", { class: "btn", "aria-label": "Version", onchange: () => {
    const v = Number(versionSelect.value);
    state.version = v === state.meta.latest_version ? null : v;
    update();
  } });
  const previewBtn = h("button", { class: "btn", onclick: () => { state.mode = "preview"; update(); } }, "Preview");
  const compareBtn = h("button", { class: "btn", title: "Two versions side by side", onclick: () => { state.mode = "compare"; update(); } }, "Compare");
  const diffBtn = h("button", { class: "btn", onclick: () => { state.mode = "diff"; update(); } }, "Diff");
  const reloadBtn = h("button", { class: "btn ghost hide-sm", title: "Reload preview", onclick: () => { frameSrc = null; update(); } }, "↻");
  // Viewport widths for the preview, to check a page at tablet and phone size.
  const widths = [[0, "Full", "Full width"], [768, "Tablet", "Tablet: 768 px wide"], [390, "Mobile", "Mobile: 390 px wide"]];
  const widthBtns = widths.map(([w, label, title]) => h("button", { class: "btn", title, onclick: () => setWidth(w) }, label));
  const widthGroup = h("div", { class: "group hide-sm", role: "group", "aria-label": "Preview width" }, widthBtns);
  function setWidth(w) {
    store.set("frameWidth", String(w));
    stage.style.setProperty("--frame-w", w ? `${w}px` : "100%");
    stage.classList.toggle("sized", w > 0);
    widthBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(widths[i][0] === w)));
  }
  const copyBtn = h("button", { class: "btn", title: "Copy a reference to hand to an agent – also in another session", onclick: copyReference }, "⧉ Copy for agent");
  const archiveBtn = h("button", { class: "btn ghost", onclick: toggleArchived });
  const openBtn = h("a", { class: "btn ghost hide-sm", target: "_blank", rel: "noopener", title: "Open only the artifact in a new tab" }, "↗ Tab");
  const commentsBadge = h("span", { class: "badge" });
  const panelBtn = h("button", { class: "btn", onclick: () => {
    state.panelOpen = !state.panelOpen;
    store.set("panelOpen", state.panelOpen ? "1" : "0");
    update();
  } }, "Comments ", commentsBadge);

  const stage = h("div", { class: "stage" });
  const savedWidth = Number(store.get("frameWidth", "0"));
  setWidth(widths.some(([w]) => w === savedWidth) ? savedWidth : 0);
  const iframe = h("iframe", {
    sandbox: "allow-scripts allow-modals allow-downloads",
    allow: "fullscreen; clipboard-write",
    referrerpolicy: "no-referrer",
    title: "Artifact",
  });

  const commentsList = h("div", { class: "comments", "aria-live": "polite" });
  const resolvedToggle = h("input", { type: "checkbox", onchange: () => {
    state.showResolved = resolvedToggle.checked;
    store.set("showResolved", state.showResolved ? "1" : "0");
    renderComments();
  } });
  resolvedToggle.checked = state.showResolved;

  const mod = /Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl";
  const textarea = h("textarea", { placeholder: `Feedback for the agent … (${mod}+Enter adds it, ${mod}+Shift+Enter sends all)`, "aria-label": "Comment" });
  const nameInput = h("input", { value: store.get("author", "User"), "aria-label": "Your name", onchange: () => store.set("author", nameInput.value.trim() || "User") });
  const forVersion = h("span");
  const agentStatus = h("div", { class: "agent-status" });
  const choicesEl = h("div", { class: "choices", "aria-label": "Answers from the page", hidden: true });
  const addBtn = h("button", { class: "btn", title: "Add to your feedback without sending it yet", onclick: addDraft }, "Add");
  const sendBtn = h("button", { class: "btn primary", onclick: sendFeedback }, "Send");
  // Sits on the preview, where the user wants to point.
  const pickBtn = h("button", { class: "pick", "aria-pressed": "false", title: "Attach a part of the page to your comment", onclick: togglePicking }, "Point at element");
  const drawBtn = h("button", { class: "pick draw", title: "Draw boxes and arrows over the page for your comment", onclick: startDrawing }, "Draw");
  const toolBtns = [["rect", "Box", "R"], ["arrow", "Arrow", "A"]].map(([tool, label, key]) =>
    h("button", { class: "btn", "aria-pressed": "false", "aria-keyshortcuts": key, title: `${label} (${key})`, onclick: () => setTool(tool) }, label));
  const drawBar = h("div", { class: "draw-bar", role: "toolbar", "aria-label": "Drawing", hidden: true },
    h("span", { class: "muted" }, "Drag over the page"),
    h("div", { class: "group" }, toolBtns),
    h("button", { class: "btn", "aria-keyshortcuts": "Control+Z", title: `Undo (${/Mac|iPhone|iPad/.test(navigator.platform) ? "⌘" : "Ctrl"}+Z)`, onclick: () => undoShape() }, "Undo"),
    h("button", { class: "btn", "aria-keyshortcuts": "Escape", title: "Cancel (Esc)", onclick: () => stopDrawing() }, "Cancel"),
    h("button", { class: "btn primary", "aria-keyshortcuts": "Enter", title: "Attach to your comment (Enter)", onclick: () => finishDrawing() }, "Done"));
  const previewTools = h("div", { class: "preview-tools" }, drawBar, drawBtn, pickBtn);
  const errorsEl = h("span", { class: "errors", hidden: true });
  textarea.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || !(e.ctrlKey || e.metaKey)) return;
    e.preventDefault();
    e.shiftKey ? sendFeedback() : addDraft();
  });

  const panel = h("aside", { class: "panel" },
    h("header", {}, h("h2", {}, "Comments"), h("label", { class: "toggle" }, resolvedToggle, "Show resolved")),
    commentsList,
    h("div", { class: "composer" }, agentStatus, choicesEl, textarea, h("div", { class: "row" }, "As", nameInput, forVersion, addBtn, sendBtn)));

  const body = h("div", { class: "body" }, h("div", { class: "stage-wrap" }, stage, previewTools), panel);
  root.replaceChildren(h("div", { class: "viewer" },
    h("div", { class: "topbar" },
      h("a", { class: "btn ghost", href: "/", title: "All artifacts" }, "←"),
      liveDot, titleEl, errorsEl, versionSelect,
      h("div", { class: "group" }, previewBtn, compareBtn, diffBtn),
      widthGroup, reloadBtn, openBtn, archiveBtn, copyBtn, panelBtn),
    body));

  // Reversible, so no confirmation: the toast offers to undo it. Not
  // disabled while busy, since that would take the keyboard focus away.
  let archiving = false;
  async function toggleArchived() {
    if (archiving) return;
    const archived = !state.meta.archived_at;
    archiving = true;
    try {
      await api(`/api/artifacts/${id}/archive`, { method: "POST", body: JSON.stringify({ archived }) });
      await loadMeta();
      toast(archived ? "Archived – hidden from the gallery and from agents" : "Unarchived", archived && { label: "Undo", run: toggleArchived });
    } catch (e) {
      toast(`${archived ? "Archiving" : "Unarchiving"} failed: ${e.message}`);
    } finally {
      archiving = false;
    }
  }

  async function copyReference() {
    const v = current();
    const url = `${location.origin}/a/${id}${following() ? "" : `?v=${v}`}`;
    const ref = `Artifact "${state.meta.title}" v${v} (id: ${id}) – ${url}`;
    try {
      await navigator.clipboard.writeText(ref);
      toast("Reference copied – paste it into your agent session");
    } catch {
      window.prompt("Copy reference:", ref);
    }
  }

  // Comments collect as drafts until the user sends them all at once, so an
  // agent never acts on half of the feedback. Drafts live only in this
  // browser (shared by all tabs and embeds of the viewer), never on the server.
  const draftsKey = `drafts:${id}`;
  const loadDrafts = () => {
    try { return JSON.parse(store.get(draftsKey, "[]")); } catch { return []; }
  };
  let drafts = loadDrafts();
  const saveDrafts = () => {
    drafts.length ? store.set(draftsKey, JSON.stringify(drafts)) : store.remove(draftsKey);
    reportPresence();
  };
  window.addEventListener("storage", (e) => {
    if (e.key !== draftsKey) return;
    drafts = loadDrafts();
    renderComments();
    reportPresence();
  });

  // Presence: tells the server that this tab shows the artifact, which
  // version, whether the tab is visible and how many drafts wait unsent – only
  // counts, never content. A waiting agent learns from it whether anyone is
  // looking. Sent on changes, plus a heartbeat the server expires without.
  const viewerId = Math.random().toString(36).slice(2, 12);
  let presenceSent = "";
  let closed = false; // the page is being left; the visibilitychange that follows pagehide must not report again
  function reportPresence(force = false) {
    if (!state.meta || closed) return;
    const body = JSON.stringify({ viewer: viewerId, version: current(), visible: document.visibilityState === "visible", drafts: drafts.length });
    if (!force && body === presenceSent) return;
    presenceSent = body;
    api(`/api/artifacts/${id}/presence`, { method: "POST", body }).catch(() => {});
  }
  setInterval(() => reportPresence(true), 20000);
  document.addEventListener("visibilitychange", () => reportPresence());
  window.addEventListener("pagehide", () => {
    closed = true;
    navigator.sendBeacon(`/api/artifacts/${id}/presence`, new Blob([JSON.stringify({ viewer: viewerId, gone: true })], { type: "application/json" }));
  });
  // Back from the browser's page cache.
  window.addEventListener("pageshow", (e) => {
    if (!e.persisted) return;
    closed = false;
    reportPresence(true);
  });

  // Takes the composer's content (answers and free text, as one comment) as a draft and clears the composer.
  function takeComposer() {
    const text = textarea.value.trim();
    if (!text && answers.size === 0) return null;
    // A drawing belongs to the version it was drawn on (the API ignores its `version` field).
    const draft = { body: text, answers: answers.size ? Object.fromEntries(answers) : null, anchor, annotation, version: annotation?.version ?? current() };
    textarea.value = "";
    answers.clear();
    anchor = null;
    annotation = null;
    renderChoices();
    return draft;
  }

  function addDraft() {
    const draft = takeComposer();
    if (!draft) return;
    drafts.push(draft);
    saveDrafts();
    renderComments();
    textarea.focus();
  }

  function editDraft(i) {
    const pending = takeComposer();
    if (pending) drafts.push(pending);
    const [draft] = drafts.splice(i, 1);
    saveDrafts();
    textarea.value = draft.body;
    for (const [key, answer] of Object.entries(draft.answers ?? {})) answers.set(key, answer);
    anchor = draft.anchor;
    annotation = draft.annotation ?? null;
    renderChoices();
    renderComments();
    textarea.focus();
  }

  function removeDraft(i) {
    drafts.splice(i, 1);
    saveDrafts();
    renderComments();
  }

  // Resolves true once everything is sent, false when there was nothing to send or it failed.
  async function sendFeedback() {
    const pending = takeComposer();
    if (pending) drafts.push(pending);
    if (drafts.length === 0) return false;
    saveDrafts();
    sendBtn.disabled = addBtn.disabled = true;
    try {
      // One by one, so a failure keeps exactly the drafts that were not sent.
      while (drafts.length > 0) {
        const { body, answers, anchor, annotation, version } = drafts[0];
        await api(`/api/artifacts/${id}/comments`, { method: "POST", body: JSON.stringify({ body, answers, anchor, annotation, version, author: nameInput.value.trim() || "User" }) });
        drafts.shift();
        saveDrafts();
      }
      await loadMeta();
      return true;
    } catch (e) {
      toast(`Sending failed: ${e.message}`);
      renderComments();
      return false;
    } finally {
      sendBtn.disabled = addBtn.disabled = false;
      textarea.focus();
    }
  }

  async function setResolved(cid, resolved) {
    await api(`/api/artifacts/${id}/comments/resolve`, { method: "POST", body: JSON.stringify({ ids: [cid], resolved }) });
    await loadMeta();
  }

  function renderComments() {
    const all = state.meta.comments;
    // The agent's reply is created resolved; its latest one stays visible, so the user sees what it did.
    const latestReply = all.findLast((c) => c.source === "agent" && c.reply_to);
    const shown = all.filter((c) => state.showResolved || !c.resolved_at || c === latestReply);
    const open = all.filter((c) => !c.resolved_at && c.source !== "agent").length;
    commentsBadge.textContent = open;
    commentsBadge.hidden = open === 0;
    sendBtn.textContent = drafts.length ? `Send feedback (${drafts.length})` : "Send";
    if (shown.length === 0 && drafts.length === 0) {
      commentsList.replaceChildren(all.length
        ? h("div", { class: "none" }, "All resolved.")
        : h("div", { class: "none" }, "No comments yet. Write below what the agent should change.",
          h("p", { class: "tip" }, "Tip: “Point at element” at the bottom right of the preview attaches a part of the page to your comment, so the agent knows what you mean; with “Draw” you mark it with boxes and arrows. With “Add” you collect several comments and send them together.")));
      return;
    }
    const atBottom = commentsList.scrollHeight - commentsList.scrollTop - commentsList.clientHeight < 40;
    const versionButton = (version) => h("button", { class: "ver", title: "View this version", onclick: () => { state.version = version === state.meta.latest_version ? null : version; update(); } }, `v${version}`);
    const anchorButton = (c) => [
      c.anchor && h("button", { class: "anchor", title: `Show in the page: ${c.anchor.selector}`, onclick: () => showAnchor(c) }, `⌖ ${anchorLabel(c.anchor)}`),
      c.annotation && h("button", { class: "anchor", title: "Show the drawing over the page", onclick: () => showDrawing(c.annotation, c.version) }, `✎ ${drawingLabel(c.annotation)}`)];
    const answerList = (c) => c.answers && h("ul", { class: "answers" }, Object.entries(c.answers).map(([key, a]) => h("li", { title: key }, answerText(key, a))));
    commentsList.replaceChildren(
      ...shown.map((c) => h("div", { class: `comment${c.source === "agent" ? " agent" : ""}${c.resolved_at && c !== latestReply ? " resolved" : ""}` },
        h("div", { class: "head" },
          h("span", { class: "who" }, c.author),
          versionButton(c.version),
          c.reply_to && h("span", {}, `addressed ${c.reply_to.length} comment${c.reply_to.length === 1 ? "" : "s"}`),
          h("span", { title: fullDate(c.created_at) }, ago(c.created_at)),
          c.source !== "agent" && h("button", { class: "btn ghost sm act", onclick: () => setResolved(c.id, !c.resolved_at) }, c.resolved_at ? "Reopen" : "✓ Resolve")),
        anchorButton(c),
        answerList(c),
        c.body && h("div", { class: "text" }, c.body))),
      ...drafts.map((d, i) => h("div", { class: "comment draft" },
        h("div", { class: "head" },
          h("span", { class: "who", title: "Not sent yet – the agent doesn't see it" }, "Draft"),
          versionButton(d.version),
          h("button", { class: "btn ghost sm act", onclick: () => editDraft(i) }, "Edit"),
          h("button", { class: "btn ghost sm", "aria-label": "Remove draft", title: "Remove", onclick: () => removeDraft(i) }, "×")),
        anchorButton(d),
        answerList(d),
        d.body && h("div", { class: "text" }, d.body))));
    if (atBottom) commentsList.scrollTop = commentsList.scrollHeight;
  }

  // Whether an agent currently waits for comments (wait_for_comments).
  let listeningOff;
  function showListening(on) {
    clearTimeout(listeningOff);
    agentStatus.classList.toggle("on", on);
    agentStatus.textContent = on
      ? "Agent is waiting for your feedback"
      : "Agent isn't waiting right now – it sees new comments on its next step";
  }
  // Agents long-poll in chunks; ignore the short gaps between two requests.
  const setListening = (on) => {
    clearTimeout(listeningOff);
    if (on) showListening(true);
    else listeningOff = setTimeout(() => showListening(false), 2000);
  };
  showListening(false);

  // An artifact can report answers, e.g. from a "Choose this draft" button
  // (web-artefacts:answer or the older web-artefacts:choice, see answers.js).
  // They collect as chips next to the composer and go out with the next
  // comment, so sending stays the user's decision. An answer with the same key
  // replaces the earlier answer to that question.
  const answers = new Map(); // key -> { value, label? }, in the order they were first given
  // The element the next comment points at: { selector, text } from the frame script.
  let anchor = null;
  const anchorLabel = (a) => (a.text ? `“${a.text.length > 40 ? `${a.text.slice(0, 40)}…` : a.text}”` : a.selector.split(" > ").pop());
  const chip = (label, attrs, onRemove) => h("span", { class: "chip", ...attrs }, label,
    h("button", { title: "Remove", "aria-label": `Remove "${label}"`, onclick: onRemove }, "×"));
  // The drawing the next comment carries (see startDrawing), with the version it was drawn on.
  let annotation = null;
  const drawingLabel = (a) => `Drawing · ${a.shapes.length} ${a.shapes.length === 1 ? "shape" : "shapes"}`;
  function renderChoices() {
    choicesEl.hidden = answers.size === 0 && !anchor && !annotation;
    choicesEl.replaceChildren(
      ...(anchor ? [chip(`⌖ ${anchorLabel(anchor)}`, { class: "chip anchor", title: anchor.selector }, () => { anchor = null; renderChoices(); })] : []),
      ...(annotation ? [chip(`✎ ${drawingLabel(annotation)}`, { class: "chip anchor", title: "Attached to your comment" }, () => { annotation = null; renderChoices(); })] : []),
      ...[...answers].map(([key, a]) => chip(answerText(key, a), { title: key }, () => { answers.delete(key); renderChoices(); })));
  }
  function openPanel() {
    if (state.panelOpen) return;
    state.panelOpen = true;
    store.set("panelOpen", "1");
    update();
  }

  // The preview frame and whether its page (and the frame script) finished loading.
  // The frames of the compare mode sit deeper and are not the preview frame.
  const frameEl = () => stage.querySelector(":scope > iframe");
  let frameReady = false;
  let frameVersion = null;
  function whenFrameReady(fn) {
    const frame = frameEl();
    if (!frame) return;
    if (frameReady) fn(frame.contentWindow);
    else frame.addEventListener("load", () => fn(frame.contentWindow), { once: true });
  }

  // Live data the agent pushes (push_data) goes to the page in every frame on
  // the stage: all current values once its page has loaded, then each update.
  // Compare panes get it too, so both versions show the same data.
  let liveData = new Map(); // key -> latest value
  const loadedFrames = new WeakSet();
  function sendData(values, frames = [...stage.querySelectorAll("iframe")].filter((f) => loadedFrames.has(f))) {
    if (values.size === 0) return;
    for (const f of frames) f.contentWindow?.postMessage({ type: "web-artefacts:data", values: Object.fromEntries(values) }, "*");
  }
  // Also after the page reloads itself.
  function feedData(frame) {
    frame.addEventListener("load", () => {
      loadedFrames.add(frame);
      sendData(liveData, [frame]);
    });
  }
  async function loadData() {
    liveData = new Map(Object.entries(await api(`/api/artifacts/${id}/data`)));
    sendData(liveData);
  }

  // Pointing: the frame script marks the element under the pointer and reports the clicked one.
  let picking = false;
  function setPicking(on) {
    picking = on;
    pickBtn.setAttribute("aria-pressed", String(on));
    pickBtn.textContent = on ? "Click an element · Esc cancels" : "Point at element";
  }
  function togglePicking() {
    if (picking) {
      frameEl()?.contentWindow.postMessage({ type: "web-artefacts:pick-cancel" }, "*");
      setPicking(false);
      return;
    }
    if (state.mode !== "preview") { state.mode = "preview"; update(); }
    stopDrawing();
    setPicking(true);
    whenFrameReady((w) => w.postMessage({ type: "web-artefacts:pick" }, "*"));
  }
  // Esc in the viewer cancels too; the frame script handles it while the page has focus.
  document.addEventListener("keydown", (e) => { if (e.key === "Escape" && picking) togglePicking(); });
  function showAnchor(c) {
    const version = c.version === state.meta.latest_version ? null : c.version;
    if (state.version !== version || state.mode !== "preview") { state.version = version; state.mode = "preview"; update(); }
    whenFrameReady((w) => w.postMessage({ type: "web-artefacts:highlight", selector: c.anchor.selector }, "*"));
  }

  // Drawing: boxes and arrows over the preview. The viewer cannot see into the
  // frame, so a drawing keeps its shapes normalized to the frame's viewport,
  // with the viewport's size and the page's scroll position (from the frame
  // script); the service renders them onto a screenshot for the agent.
  const SHAPE_COLOR = "#e5484d"; // as in src/screenshots.ts
  const svg = (tag, attrs = {}) => {
    const el = document.createElementNS("http://www.w3.org/2000/svg", tag);
    for (const [k, v] of Object.entries(attrs)) el.setAttribute(k, v);
    return el;
  };
  // Draws normalized shapes into `layer`, an SVG of w × hgt px over the frame.
  function renderShapes(layer, shapes, frame, w, hgt) {
    for (const [k, v] of Object.entries({ left: frame.offsetLeft, top: frame.offsetTop })) layer.style.setProperty(k, `${v}px`);
    Object.entries({ width: w, height: hgt, viewBox: `0 0 ${w} ${hgt}` }).forEach(([k, v]) => layer.setAttribute(k, v));
    const marker = svg("marker", { id: "draw-head", viewBox: "0 0 10 10", refX: 8, refY: 5, markerWidth: 5, markerHeight: 5, orient: "auto-start-reverse" });
    marker.append(svg("path", { d: "M0 0L10 5L0 10z", fill: SHAPE_COLOR }));
    const defs = svg("defs");
    defs.append(marker);
    const stroke = { fill: "none", stroke: SHAPE_COLOR, "stroke-width": 3, "stroke-linecap": "round" };
    layer.replaceChildren(defs, ...shapes.map((s) => s.type === "rect"
      ? svg("rect", { ...stroke, x: s.x * w, y: s.y * hgt, width: s.w * w, height: s.h * hgt, rx: 4 })
      : svg("line", { ...stroke, x1: s.x1 * w, y1: s.y1 * hgt, x2: s.x2 * w, y2: s.y2 * hgt, "marker-end": "url(#draw-head)" })));
    if (!layer.isConnected) stage.append(layer);
  }

  let drawTool = "rect";
  let drawing = null; // { layer, frame, version, shapes, start, preview } while the user draws
  function setTool(tool) {
    drawTool = tool;
    toolBtns.forEach((b, i) => b.setAttribute("aria-pressed", String(["rect", "arrow"][i] === tool)));
  }
  setTool(drawTool);
  const redraw = () => drawing && renderShapes(drawing.layer, [...drawing.shapes, drawing.preview].filter(Boolean), drawing.frame, drawing.frame.clientWidth, drawing.frame.clientHeight);
  window.addEventListener("resize", redraw);

  function startDrawing() {
    if (drawing) return;
    if (picking) togglePicking();
    if (state.mode !== "preview") { state.mode = "preview"; update(); }
    hideDrawing();
    const frame = frameEl();
    if (!frame) return;
    const layer = svg("svg", { class: "draw-layer editing", role: "img", "aria-label": "Drawing over the page" });
    drawing = { layer, frame, version: frameVersion, shapes: [], start: null, preview: null };
    const point = (e) => {
      const r = layer.getBoundingClientRect();
      return [(e.clientX - r.left) / r.width, (e.clientY - r.top) / r.height];
    };
    const shapeTo = ([x1, y1], [x2, y2]) => drawTool === "rect"
      ? { type: "rect", x: Math.min(x1, x2), y: Math.min(y1, y2), w: Math.abs(x2 - x1), h: Math.abs(y2 - y1) }
      : { type: "arrow", x1, y1, x2, y2 };
    layer.addEventListener("pointerdown", (e) => {
      if (e.button !== 0) return;
      layer.setPointerCapture(e.pointerId);
      drawing.start = point(e);
    });
    layer.addEventListener("pointermove", (e) => {
      if (!drawing?.start) return;
      drawing.preview = shapeTo(drawing.start, point(e));
      redraw();
    });
    layer.addEventListener("pointerup", (e) => {
      if (!drawing?.start) return;
      const [x, y] = point(e);
      const [dx, dy] = [(x - drawing.start[0]) * frame.clientWidth, (y - drawing.start[1]) * frame.clientHeight];
      // A click or a tiny drag is no shape.
      if (Math.hypot(dx, dy) >= 8) drawing.shapes.push(shapeTo(drawing.start, [x, y]));
      drawing.start = drawing.preview = null;
      redraw();
    });
    redraw();
    drawBar.hidden = false;
    drawBtn.hidden = pickBtn.hidden = true;
    toolBtns[drawTool === "rect" ? 0 : 1].focus();
  }

  function undoShape() {
    drawing?.shapes.pop();
    redraw();
  }

  function stopDrawing() {
    if (!drawing) return;
    drawing.layer.remove();
    drawing = null;
    drawBar.hidden = true;
    drawBtn.hidden = pickBtn.hidden = false;
  }

  // Attaches the drawing to the composer, with the scroll position and the
  // element under each box's center and each arrow's tip.
  async function finishDrawing() {
    if (!drawing) return;
    const { frame, version, shapes } = drawing;
    const [w, hgt] = [frame.clientWidth, frame.clientHeight];
    stopDrawing();
    if (shapes.length === 0) return;
    const points = shapes.map((s) => (s.type === "rect" ? [(s.x + s.w / 2) * w, (s.y + s.h / 2) * hgt] : [s.x2 * w, s.y2 * hgt]));
    const probe = await probeFrame(frame, points);
    annotation = {
      version, width: w, height: hgt, scroll: probe?.scroll ?? { x: 0, y: 0 },
      shapes: shapes.map((s, i) => (probe?.elements?.[i] ? { ...s, element: probe.elements[i] } : s)),
    };
    renderChoices();
    openPanel();
    textarea.focus();
  }

  // Asks the frame script for the scroll position and the elements at `points`; null if it does not answer.
  function probeFrame(frame, points) {
    return new Promise((resolve) => {
      const done = (value) => {
        clearTimeout(timer);
        window.removeEventListener("message", onMessage);
        resolve(value);
      };
      const onMessage = (e) => e.source === frame.contentWindow && e.data?.type === "web-artefacts:probed" && done(e.data);
      const timer = setTimeout(() => done(null), 1000);
      window.addEventListener("message", onMessage);
      frame.contentWindow?.postMessage({ type: "web-artefacts:probe", points }, "*");
    });
  }

  document.addEventListener("keydown", (e) => {
    if (!drawing || e.altKey) return;
    const key = e.key.toLowerCase();
    const mod = e.ctrlKey || e.metaKey;
    if (key === "escape") stopDrawing();
    else if (key === "enter" && !(e.target instanceof HTMLButtonElement)) finishDrawing();
    else if (key === "z" && mod) undoShape();
    else if ((key === "r" || key === "a") && !mod) setTool(key === "r" ? "rect" : "arrow");
    else return;
    e.preventDefault();
  });

  // Shows a comment's drawing over the version it was drawn on, scrolled to
  // where it was drawn, for a few seconds (like an anchor's highlight).
  let shown = null;
  let shownTimer;
  function hideDrawing() {
    clearTimeout(shownTimer);
    shown?.remove();
    shown = null;
  }
  function showDrawing(a, version) {
    stopDrawing();
    const v = version === state.meta.latest_version ? null : version;
    if (state.version !== v || state.mode !== "preview") { state.version = v; state.mode = "preview"; update(); }
    // Pages lay out by width: use the preview width it was drawn at, if it is one of them.
    if (widths.some(([w]) => w > 0 && w === a.width)) setWidth(a.width);
    whenFrameReady((win) => {
      const frame = frameEl();
      if (!frame) return;
      win.postMessage({ type: "web-artefacts:scroll-to", x: a.scroll.x, y: a.scroll.y }, "*");
      if (Math.abs(frame.clientWidth - a.width) > 2) toast(`Drawn at ${a.width} px wide, the preview is ${frame.clientWidth} px: the page may be laid out differently`);
      hideDrawing();
      shown = svg("svg", { class: "draw-layer shown", "aria-hidden": "true" });
      renderShapes(shown, a.shapes, frame, a.width, a.height);
      shownTimer = setTimeout(hideDrawing, 5000);
    });
  }

  // Errors the frame script reports are shown here and sent to the API, where
  // the agent sees them. Sent in batches, since a broken page often throws several at once.
  let frameErrors = [];
  let pendingErrors = [];
  let pendingVersion = null;
  let errorsTimer;
  // Sends the batch now; loadFrame calls it before switching versions, so a
  // batch never mixes errors of two versions.
  function flushErrors() {
    clearTimeout(errorsTimer);
    if (pendingErrors.length === 0) return;
    const messages = pendingErrors;
    pendingErrors = [];
    api(`/api/artifacts/${id}/versions/${pendingVersion}/errors`, { method: "POST", body: JSON.stringify({ messages }) }).catch(() => {});
  }
  function renderErrors() {
    errorsEl.hidden = frameErrors.length === 0;
    errorsEl.textContent = `⚠ ${frameErrors.length} ${frameErrors.length === 1 ? "error" : "errors"}`;
    errorsEl.title = `Errors in this page – the agent sees them:\n${frameErrors.map((m) => `• ${m}`).join("\n")}`;
  }
  function reportError(message) {
    frameErrors.push(message);
    renderErrors();
    pendingErrors.push(message);
    pendingVersion = frameVersion;
    clearTimeout(errorsTimer);
    errorsTimer = setTimeout(flushErrors, 500);
  }

  // A link the user clicked in a page (in any frame on the stage). Opening it
  // stays the user's decision: a page can send this message on its own, e.g.
  // to smuggle data out in a URL.
  function offerLink(href) {
    let url;
    try { url = new URL(href); } catch { return; }
    if (url.protocol !== "http:" && url.protocol !== "https:") return;
    toast(h("span", { title: url.href }, "Link to ", h("strong", {}, url.host)),
      { label: "Open", run: () => window.open(url.href, "_blank", "noopener,noreferrer") });
  }

  window.addEventListener("message", (e) => {
    const data = e.data ?? {};
    if (data.type === "web-artefacts:link") {
      const fromStage = [...stage.querySelectorAll("iframe")].some((f) => e.source === f.contentWindow);
      if (fromStage && typeof data.href === "string") offerLink(data.href);
      return;
    }
    const frame = frameEl();
    if (!frame || e.source !== frame.contentWindow) return;
    switch (data.type) {
      case "web-artefacts:choice":
      case "web-artefacts:answer": {
        const answer = answerFromMessage(data);
        if (!answer) return;
        const { key, ...rest } = answer;
        if (rest.value === null) answers.delete(key);
        else if (answers.has(key) || answers.size < MAX_ANSWERS) answers.set(key, rest);
        else return;
        renderChoices();
        openPanel();
        break;
      }
      // A "Send" button in the page (e.g. ask_user's "Send answers"): the
      // normal send, with the composer and all drafts. Only right after a
      // click or key press, which also activates the viewer, so a page cannot
      // send on its own. The page learns whether it worked.
      case "web-artefacts:send": {
        if (navigator.userActivation && !navigator.userActivation.isActive) return;
        const source = e.source;
        sendFeedback().then((ok) => source.postMessage({ type: "web-artefacts:sent", ok }, "*"));
        break;
      }
      case "web-artefacts:anchor": {
        const { selector, text } = data.anchor ?? {};
        if (!picking || typeof selector !== "string" || !selector) return;
        anchor = { selector: selector.slice(0, 500), text: typeof text === "string" ? text.slice(0, 200) : "" };
        setPicking(false);
        renderChoices();
        openPanel();
        textarea.focus();
        break;
      }
      case "web-artefacts:pick-cancelled":
        setPicking(false);
        break;
      case "web-artefacts:highlighted":
        if (!data.found) toast("This element is not in the version shown");
        break;
      case "web-artefacts:error":
        if (typeof data.message === "string" && data.message && frameErrors.length < 20) reportError(data.message.slice(0, 500));
        break;
    }
  });

  let frameSrc = null;
  function loadFrame() {
    const v = state.meta.versions.find((x) => x.version === current());
    if (!v || frameSrc === v.raw_url) return;
    frameSrc = v.raw_url;
    // A fresh element per load keeps the browser history free of iframe entries.
    const frame = iframe.cloneNode();
    frame.src = v.raw_url;
    frameReady = false;
    flushErrors();
    frameVersion = v.version;
    frame.addEventListener("load", () => { frameReady = true; }, { once: true });
    feedData(frame);
    frameErrors = [];
    renderErrors();
    setPicking(false);
    stopDrawing();
    hideDrawing();
    stage.replaceChildren(frame);
  }

  const sourceCache = new Map();
  const source = (v) => {
    if (!sourceCache.has(v)) sourceCache.set(v, api(`/api/artifacts/${id}/versions/${v}`).catch((e) => { sourceCache.delete(v); throw e; }));
    return sourceCache.get(v);
  };

  // The older version that diff and compare show next to `newV`, and a select to pick another one.
  function olderVersion(newV, rerender) {
    const versions = state.meta.versions.map((x) => x.version);
    const oldV = state.compareTo && state.compareTo < newV ? state.compareTo : versions.find((x) => x < newV);
    const select = h("select", { class: "btn", "aria-label": "Older version", onchange: () => { state.compareTo = Number(select.value); rerender(); } },
      versions.filter((x) => x < newV).map((x) => h("option", { value: x, selected: x === oldV }, `v${x}`)));
    return { oldV, select };
  }

  // Both versions rendered side by side.
  function renderCompare() {
    const newV = current();
    const { oldV, select } = olderVersion(newV, renderCompare);
    // Comments and new versions call update(); keep the frames unless the pair changed.
    const key = `compare:${oldV}:${newV}`;
    if (frameSrc === key) return;
    frameSrc = key;
    if (!oldV) {
      stage.replaceChildren(h("div", { class: "diff" }, h("div", { class: "same" }, `v${newV} is the first version – nothing to compare.`)));
      return;
    }
    const pane = (version, label) => {
      const frame = iframe.cloneNode();
      frame.src = state.meta.versions.find((x) => x.version === version).raw_url;
      frame.title = `Artifact v${version}`;
      feedData(frame);
      return h("div", { class: "pane" }, h("div", { class: "label" }, label), frame);
    };
    stage.replaceChildren(h("div", { class: "compare" }, pane(oldV, select), pane(newV, h("strong", {}, `v${newV}`))));
  }

  async function renderDiff() {
    const newV = current();
    const { oldV, select: compareSelect } = olderVersion(newV, renderDiff);
    const wrap = h("div", { class: "diff" });
    stage.replaceChildren(wrap);
    frameSrc = null;
    if (!oldV) {
      wrap.append(h("div", { class: "same" }, `v${newV} is the first version – nothing to compare.`));
      return;
    }
    wrap.append(h("div", { class: "bar" }, "Compare", compareSelect, "→", h("strong", {}, `v${newV}`), h("span", { class: "muted", id: "diffstat" })));
    const [a, b] = await Promise.all([source(oldV), source(newV)]);
    if (state.mode !== "diff" || current() !== newV) return;
    const ops = diffLines(a, b);
    const added = ops.filter((o) => o.op === "+").length, removed = ops.filter((o) => o.op === "-").length;
    wrap.querySelector("#diffstat").textContent = `+${added} −${removed} lines`;
    if (!added && !removed) { wrap.append(h("div", { class: "same" }, "No differences.")); return; }
    const { hunks: hs, skippedAfter } = hunks(ops);
    const rows = [];
    const skipRow = (n) => h("tr", { class: "skip" }, h("td", { colspan: 3 }, `⋯ ${n} unchanged lines`));
    for (const hk of hs) {
      if (hk.skippedBefore) rows.push(skipRow(hk.skippedBefore));
      for (const o of hk.lines) rows.push(h("tr", { class: o.op === "+" ? "add" : o.op === "-" ? "del" : "" },
        h("td", { class: "ln" }, o.a ?? ""), h("td", { class: "ln" }, o.b ?? ""), h("td", {}, `${o.op === "=" ? " " : o.op} ${o.text}`)));
    }
    if (skippedAfter) rows.push(skipRow(skippedAfter));
    wrap.append(h("table", {}, h("tbody", {}, rows)));
  }

  function update() {
    const m = state.meta;
    document.title = `${m.title} · Artifacts`;
    titleEl.textContent = m.title;
    titleEl.title = m.title;
    versionSelect.replaceChildren(...m.versions.map((v) =>
      h("option", { value: v.version, selected: v.version === current() },
        `v${v.version}${v.version === m.latest_version ? " (latest)" : ""} · ${ago(v.created_at)}${v.agent ? ` · ${v.agent}` : ""}`)));
    previewBtn.setAttribute("aria-pressed", String(state.mode === "preview"));
    compareBtn.setAttribute("aria-pressed", String(state.mode === "compare"));
    diffBtn.setAttribute("aria-pressed", String(state.mode === "diff"));
    compareBtn.disabled = diffBtn.disabled = m.versions.length < 2;
    const v = m.versions.find((x) => x.version === current());
    openBtn.href = v?.raw_url ?? "#";
    archiveBtn.textContent = m.archived_at ? "Unarchive" : "Archive";
    archiveBtn.title = m.archived_at
      ? `Archived ${ago(m.archived_at)}: hidden from the gallery and from agents. Unarchive brings it back.`
      : "Hide from the gallery and from agents. A new version brings it back; “web-artefacts prune” deletes archived artifacts for good.";
    forVersion.textContent = `on v${current()}`;
    body.classList.toggle("no-panel", !state.panelOpen);
    panelBtn.setAttribute("aria-pressed", String(state.panelOpen));

    const url = new URL(location.href);
    following() ? url.searchParams.delete("v") : url.searchParams.set("v", current());
    state.mode !== "preview" ? url.searchParams.set("mode", state.mode) : url.searchParams.delete("mode");
    history.replaceState(null, "", url);

    if (state.mode !== "preview" && m.versions.length > 1) {
      if (picking) setPicking(false);
      stopDrawing();
      state.mode === "diff" ? renderDiff() : renderCompare();
    } else { state.mode = "preview"; loadFrame(); }
    previewTools.hidden = state.mode !== "preview";
    widthGroup.hidden = state.mode === "diff";
    renderComments();
    reportPresence();
  }

  async function loadMeta() {
    state.meta = await api(`/api/artifacts/${id}`);
    if (state.version && !state.meta.versions.some((v) => v.version === state.version)) state.version = null;
    update();
  }

  try {
    await loadMeta();
  } catch (e) {
    root.replaceChildren(h("div", { class: "error" }, h("h2", {}, "Not found"), h("p", { class: "muted" }, e.message), h("a", { class: "btn", href: "/" }, "Back to overview")));
    return;
  }

  // Live updates.
  const events = new EventSource(`/api/artifacts/${id}/events`);
  events.addEventListener("open", () => liveDot.classList.add("on"));
  events.addEventListener("error", () => liveDot.classList.remove("on"));
  events.addEventListener("hello", (e) => { // resync after reconnects
    showListening(JSON.parse(e.data).listening === true);
    loadMeta().catch(() => {});
    loadData().catch(() => {});
  });
  events.addEventListener("data", (e) => {
    const { key, value } = JSON.parse(e.data);
    liveData.set(key, value);
    sendData(new Map([[key, value]]));
  });
  events.addEventListener("listening", (e) => setListening(JSON.parse(e.data).listening));
  events.addEventListener("version", async (e) => {
    const { version } = JSON.parse(e.data);
    const wasFollowing = following();
    await loadMeta();
    const agent = state.meta.versions.find((v) => v.version === version)?.agent;
    const label = `v${version} published${agent ? ` by ${agent}` : ""}`;
    if (wasFollowing) toast(label);
    else toast(label, { label: "Show", run: () => { state.version = null; update(); } });
  });
  events.addEventListener("comment", () => loadMeta().catch(() => {}));
  events.addEventListener("resolved", () => loadMeta().catch(() => {}));

  // Keep relative timestamps fresh.
  setInterval(() => { if (document.visibilityState === "visible") renderComments(); }, 60000);
}

// ---------- router ----------

const match = location.pathname.match(/^\/a\/([a-z0-9]+)\/?$/);
if (match) renderViewer(match[1]);
else renderIndex();
