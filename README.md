# web-artefacts

A local artifact viewer for coding agents. Your agent publishes HTML pages through MCP, you look at them in the browser and leave comments, and the agent reads your feedback and publishes the next version under the same URL.

```
Agent (OpenCode, Claude Code, Codex, …)
   │  MCP: publish_artifact · ask_user · wait_for_comments · resolve_comments · …
   ▼
web-artefacts (Node, 127.0.0.1 by default)
   ├─ :4400  viewer + API + /mcp   → gallery, versions, diff, comments, live reload
   └─ :4401  /raw/<id>/<v>         → artifact HTML on its own origin, sandboxed, strict CSP
```

- Node.js ≥ 22.13.
- Tested on Linux and macOS. **Windows is untested.**
- MCP: speaks protocol revision 2026-07-28 as well as 2025-era clients (with `initialize`), over stdio and Streamable HTTP.

## Setup

One entry in your agent is enough. On its first tool call, the MCP server starts the viewer service in the background.

| Agent | Command |
|---|---|
| OpenCode | `opencode mcp add --global web-artefacts -- npx -y web-artefacts mcp` |
| Claude Code | `claude mcp add --scope user web-artefacts -- npx -y web-artefacts mcp` |
| Codex | in `~/.codex/config.toml`: `[mcp_servers.web-artefacts]`, `command = "npx"`, `args = ["-y", "web-artefacts", "mcp"]` |
| Others (Cursor, Claude Desktop, LibreChat, …) | stdio server `npx -y web-artefacts mcp` |

Agents that prefer a URL can use `http://127.0.0.1:4400/mcp` once the service runs (`npx web-artefacts start`). Over HTTP, `path` must be absolute. Over either transport it must name a regular `.html` or `.htm` file of at most 10 MB.

## Usage

Just talk to your agent, e.g. "explain this as a diagram" or "show me three drafts for the landing page". Based on the request, the agent picks one of two modes:

- **Show (default):** publish, give you the URL, done. Follow-up questions go through the chat.
- **Feedback loop:** for alternatives, drafts that need a decision, or when you ask for it. The agent waits for your comments in the viewer, applies them, publishes the next version and resolves your comments with a short note. The comments panel keeps the agent's latest note visible ("v4 addressed 2 comments") even when resolved comments are hidden.

What you say explicitly wins, e.g. "just show it" or "wait for my feedback". The agent talks to you in your language.

In the feedback loop, the comment panel shows whether the agent is currently waiting for your feedback. **Several comments at once:** "Add" (Ctrl+Enter) keeps a comment as a draft, so you can look around, point at more elements and edit or remove drafts; "Send feedback" (Ctrl+Shift+Enter) sends all of them together. Drafts stay in your browser and survive a reload; the agent sees nothing until you send. "Send" without drafts sends the comment right away. For decisions, the agent asks you on a page with questions (see below): your answers collect next to the comment box, and you send them together with your comment.

**Presence:** while a page is open, the viewer tells the service which version it shows, whether its tab is visible and how many drafts wait unsent: counts only, never their content. The service keeps this in memory and forgets a tab once it closes or stops reporting (after 45 s, or 150 s for background tabs, whose timers browsers throttle). So when `wait_for_comments` times out, the agent learns whether you have the page open and are still writing, and waits again, or whether nobody looks, and asks you in the chat instead.

**Pointing at an element:** click "Point at element" at the bottom right of the preview, then an element in the page (Esc cancels). The comment then carries that element, so "make this bigger" is unambiguous for the agent. Clicking the element reference in a comment highlights it in the page again.

**Drawing over the page:** click "Draw" next to "Point at element", then drag boxes ("Box", R) and arrows ("Arrow", A) over the preview. Undo (Ctrl+Z) removes the last shape, Enter or "Done" attaches the drawing to your comment, Esc cancels. Scroll the page to the right place first: while you draw, the preview does not scroll. The comment stores the shapes relative to the preview, with its width and scroll position, and the element under each box's center and each arrow's tip. Clicking "✎ Drawing" in a comment shows the shapes over the page again. The agent gets the page rendered at that width and scroll position with the shapes on top (with Chrome, see below), else the shapes as page coordinates.

**Screenshots for the agent:** when Chrome or Chromium is installed, the service renders pages in headless Chrome, so the agent sees its own layout, not just JavaScript errors. `publish_artifact` returns a screenshot of the new version (desktop, 1280 px wide, by default; mobile is 390 px) as image content next to its text, `read_artifact` on request, and comments with a drawing come with the rendered drawing. The service renders the raw URL, so the page's real CSP applies, waits for the load event, fonts and another 300 ms, and captures the first screen as JPEG (usually 10–110 KB; the quality drops when an image would exceed 150 KB) or the whole page up to 4000 px, scaled to at most 1568 px high. One Chrome process starts with the first screenshot, renders one page at a time, quits after 5 idle minutes and with the service; screenshots of a version are cached. A page fed by `push_data` is rendered with its current data, as the viewer shows it. The service finds Chrome by `ARTIFACTS_CHROME`, else under the usual names (`google-chrome`, `chromium`, `chromium-browser`, …) and paths (`/Applications/Google Chrome.app`). Without it, everything works as before: the tools leave the images out and say why only when the agent asked for one. Images cost the agent context (about 1,500 tokens each); `screenshot: "none"` skips them. `GET /api/artifacts/<id>/versions/<v>/screenshot?width=&full=true` returns the JPEG (`501` without Chrome), `GET /api/artifacts/<id>/comments/<comment>/screenshot` a comment's drawing.

**Errors in the page:** while you look at a page, the viewer notices JavaScript errors, failed loads and requests blocked by the CSP. It shows them in the top bar and reports them to the agent: a waiting agent returns at once, other tools mention them, and `read_artifact` lists them.

**Resource checks on publish:** before anyone looks at a page, `publish_artifact` checks its external resources. Files on the allowed CDNs get a `HEAD` request (redirects are followed only within those hosts), so a guessed library version that does not exist shows up as "CDN resource returned 404". URLs on any other host are reported as blocked by the CSP, without a request. The warnings come with the tool result; publishing still succeeds.

**Picking up an artifact in another session:** click "⧉ Copy for agent" in the viewer and paste the reference into the session. The id is also the last path segment of every viewer URL (`/a/<id>`). Or just describe it ("the architecture diagram from last week"): the agent finds it with `search_artifacts`.

**Projects:** every artifact belongs to the project the agent works in: the name of its git repository, else of its working directory. Agents over HTTP, or started in the home or root directory, publish without a project. The gallery filters by project and title, 100 artifacts per page, and searches page text too for words of 3 or more characters; `list_artifacts` and `search_artifacts` stay within the agent's current project unless asked for all.

**Archiving and cleaning up:** "Archive" in the viewer's top bar hides an artifact from the gallery, from `list_artifacts` and `search_artifacts`, and from the agents' notes about open comments and errors. It still opens by its URL, "Unarchive" brings it back, and so does a new version the agent publishes. The "Archived" button in the gallery shows the archived artifacts instead of the others. Every version keeps a full copy of the page, so to free the space, `npx web-artefacts prune` deletes archived artifacts for good, with all their versions, comments and errors: without `--yes` it only lists what it would delete, `--older-than <days>` keeps the recently archived ones. Agents have no tool to archive or delete anything.

**Questions with typed answers:** when the agent needs a decision or values, it calls `ask_user` with a few questions instead of writing a form. The service generates the page: drafts to pick from as cards side by side (each with a live HTML preview that "Enlarge" shows full width), a list to order by drag or with Alt+↑/↓, a slider, a text field, or items to approve or reject one by one with a comment. Every answer appears as a chip next to the comment box at once; "Send answers" at the bottom of the page shows a summary, checks the required questions and sends the answers with your comment and drafts, like the viewer's Send. The agent receives them as JSON keyed by question id, e.g. `"answers": { "layout": "b", "priority": ["speed", "price"], "budget": 40 }`. Option previews run in sandboxed `srcdoc` frames without scripts, so a draft's CSS cannot affect the form or the other drafts.

**Answers from custom pages:** any artifact can send answers itself:

```js
parent.postMessage({ type: "web-artefacts:answer", key: "layout", value: "b", label: "Layout: Draft B" }, "*");
```

`value` is any JSON value (at most 20,000 characters as JSON), `label` optional text the viewer shows instead of key and value. An answer with the same `key` replaces the previous one, `value: null` takes it back. The viewer accepts these messages only from the page it shows and keeps up to 50 answers; nothing is sent without the user. A page can trigger the viewer's Send with `parent.postMessage({ type: "web-artefacts:send" }, "*")`, which the viewer only follows right after a click or key press, and answers with `{ type: "web-artefacts:sent", ok }`. The older `{ type: "web-artefacts:choice", key, text }` still works: it is an answer whose value is `text` (without a key, `text` is the key too).

**Live data:** for a page that changes while the agent works, e.g. the progress of a running migration, test results coming in or a graph filling up during exploration, the agent publishes the page once and then sends updates with `push_data` instead of republishing the HTML. Open viewers pass each update to the page at once, without a reload. The page reads the data with `webArtefacts.onData(key, callback)`, which calls back with the current value right away (if there is one) and on every update, or `webArtefacts.data(key)` for the latest value:

```html
<ul id="log"></ul>
<script>
  webArtefacts.onData("log", (items) => log.replaceChildren(...items.map((t) => Object.assign(document.createElement("li"), { textContent: t }))));
</script>
```

The agent then calls `push_data({ id, key: "log", data: "step 3 done", mode: "append" })`. The latest value per key is stored with the artifact, not a version, so a reload, a later viewer and new versions all get it. Compare mode passes it to both versions. The data only reaches the page through the viewer: the page accepts it only from the viewer that embeds it, and a page opened on its own ("↗ Tab") gets none (`onData` then never calls back).

**Page kit:** so that explanation and design-discussion pages look consistent and cost the agent fewer tokens, `page_kit` hands out a base page and small HTML recipes instead of a component library of our own. The look comes from [Basecoat](https://basecoatui.com) (the shadcn/ui design as plain CSS classes, light and dark mode following the system), diagrams from Mermaid, charts from Chart.js and code highlighting from highlight.js, all from allowed CDNs and pinned to exact versions. Recipes: `cards`, `tabs`, `diagram`, `chart`, `code`, `before-after`, `decision-matrix`, `timeline`, `walkthrough` and `live`. The walkthrough is a page of steps with Back/Next and the arrow keys; it posts the current step as an answer (`key: "step"`), so a comment arrives with the step the user was on.

MCP tools cannot notify the agent on their own. Every tool result therefore ends with a note when an artifact of the agent's current project has open comments or browser errors on its latest version. Agents without a project (e.g. over HTTP) see these notes for artifacts updated or commented on within the last 24 hours.

Every artifact page loads a small script from the raw origin first (`/_wa/frame.js`). It reports errors, handles pointing and the scroll position for drawings, passes on live data, and talks to the viewer only through `postMessage`. The stored HTML is not changed, and the script tag is inserted without adding a line, so line numbers in error messages match the source.

## Tools

Every `id` parameter also accepts the viewer URL (`…/a/<id>`).

| Tool | Purpose |
|---|---|
| `publish_artifact(path \| html, title, id?, screenshot?, full_page?)` | Without `id` a new artifact (`title` required), with `id` a new version of the same URL (`title` optional). Identical HTML and title return the existing version instead of creating a new one. Warns about missing CDN files and blocked hosts. `path` is preferred: the agent edits its file and a revision costs only the edit. With Chrome, returns a screenshot: `screenshot` is `"desktop"` (default), `"mobile"`, `"both"` or `"none"`; `full_page` captures the whole page |
| `push_data(id, data, key?, mode?)` | Sends any JSON value (max 1 MB) to a published page without republishing; the page reads it with `webArtefacts.onData`. `key` (default `"default"`) names a channel; `mode` `"replace"` (default) sets the value, `"append"` adds `data` to the list under `key`, keeping the newest 1000 items within 1 MB. Answers with one short line |
| `list_artifacts(all_projects?, limit?)` | The most recently updated artifacts (default 20, max 100) of the current project (the agent's git repository or working directory), or of all projects. One compact line each, with open comment and browser error counts |
| `search_artifacts(query, all_projects?)` | Full-text search (BM25) over titles and visible page text, also inside longer words; the 10 best matches with a snippet |
| `read_artifact(id, version?, save_to?, screenshot?, full_page?)` | HTML source of a version, plus the browser errors reported for it. With `save_to` (an absolute path; stdio only) the full source goes into that file instead of the result; an existing file with other content is never overwritten. `screenshot` as for `publish_artifact`, but `"none"` by default |
| `ask_user(title, questions, intro_html?, id?)` | Publishes (with `id`: a new version of) a page of questions generated from a schema: `choice` (options with label, description and an optional `html` preview, `multiple`), `rank`, `scale` (`min`, `max`, `step`, end labels), `text` (single line or `multiline`) and `review` (approve or reject each item, with a comment). Each question has an `id`, optionally `required` and a `default`. Then `wait_for_comments` returns the answers |
| `page_kit(recipes?)` | Without `recipes`: a base page (Basecoat, dark mode, page width) and the recipe names with one line each, about 3,000 characters. With names, e.g. `["cards", "chart"]`: those HTML snippets (0.6–2 KB each). Unknown names return an error listing the available ones. Read-only |
| `read_comments(id, include_resolved?)` | Comments (default: open ones only), with the element each one points at, the answers sent with it (`answers`, keyed by question id) and the user's drawing: its shapes in page pixels and, with Chrome, the rendered drawing as an image (the last 4 drawings). `wait_for_comments` returns answers and drawings the same way |
| `wait_for_comments(id, after_comment_id?, timeout_seconds?)` | Returns open comments right away, also ones written before the call, with their answers like `read_comments`. Otherwise waits until you comment in the viewer (default 300 s, max 600 s), then until you pause for 5 s, and returns all new comments. Returns early when the page reports browser errors. On timeout it says whether the page is open in the viewer, in which version, visible or not, and with how many unsent drafts, and whether to wait again or ask in the chat |
| `resolve_comments(id, comment_ids, note?)` | Mark as resolved, optionally with a reply shown in the viewer. Reports comment ids that do not belong to the artifact |

## Commands

```
npx web-artefacts status     # is the service running? URLs, data directory, log, sizes
npx web-artefacts open [id]  # open the gallery or one artifact in the browser
npx web-artefacts start      # start the service in the background
npx web-artefacts stop       # stop the service
npx web-artefacts serve      # run the service in the foreground (e.g. under systemd)
npx web-artefacts prune [--older-than <days>] [--yes]
                             # delete archived artifacts for good; without --yes only list them
```

Data lives in `~/.local/share/web-artefacts` (SQLite plus HTML files). Settings via environment variables:

| Variable | Default | Meaning |
|---|---|---|
| `ARTIFACTS_PORT` | 4400 | Viewer, API and `/mcp` |
| `ARTIFACTS_RAW_PORT` | port + 1 | Raw artifact origin |
| `ARTIFACTS_DATA_DIR` | `~/.local/share/web-artefacts` | SQLite database, HTML files and log |
| `ARTIFACTS_AUTOSTART` | 1 | `0`: the `mcp` command never starts the service |
| `ARTIFACTS_FRAME_ANCESTORS` | none | Origins that may embed the viewer, e.g. `http://127.0.0.1:7317` |
| `ARTIFACTS_URL` | `http://<host>:<port>` | Where the CLI and the stdio MCP server reach the service, e.g. one behind a proxy |
| `ARTIFACTS_CHROME` | found automatically | Chrome or Chromium for screenshots: a path, or a name looked up on `PATH`. `0` turns screenshots off |
| `ARTIFACTS_HOST` | 127.0.0.1 | Address the service listens on. **Warning:** any address other than loopback exposes the unauthenticated API and `/mcp` to the network (see [Security](#security)); the service warns at startup |

### Showing artifacts next to their agent

For tools that show sessions of agents, e.g. a terminal cockpit:

- When the agent runs with `COCKPIT_SESSION` in its environment, the stdio MCP server stores it with every version it publishes (`latest_session`). `GET /api/artifacts?session=<id>` lists the artifacts a session worked on.
- `GET /api/events` is a server-sent event stream for all artifacts: `created`, `version`, `comment`, `resolved`, `listening` (an agent starts or stops waiting for comments) and `errors`. Each event carries the artifact's current state, including `latest_session`, `url` and `listening`.
- `GET /api/artifacts/<id>/presence` says who has an artifact open: `{ viewers, visible, drafts, versions }` (open tabs, how many of them are visible, unsent drafts, versions shown). Drafts are shared by the tabs of a browser, so `drafts` is the highest count a tab reported, not the sum. The comments long-poll carries the same object as `presence`. Viewers report with `POST /api/artifacts/<id>/presence` and `{ viewer, version, visible, drafts }`, or `{ viewer, gone: true }` when the page closes.
- `PUT /api/artifacts/<id>/data/<key>` with `{ "data": …, "mode": "append" }` (mode optional, default `"replace"`) pushes live data to a page, like `push_data`; keys are 1–64 letters, digits, `_`, `-` or `.`. `GET /api/artifacts/<id>/data` returns all keys with their latest values, `GET /api/artifacts/<id>/data/<key>` one value (`404` if none). The artifact's own event stream (`/api/artifacts/<id>/events`) sends each update as a `data` event with `{ key, value }`; `/api/events` leaves them out.
- `ARTIFACTS_FRAME_ANCESTORS` lets such a tool embed the viewer page in an iframe.
- `POST /api/artifacts/<id>/archive` with `{"archived": true}` or `false` archives or unarchives an artifact. `GET /api/artifacts` and `GET /api/search` leave archived artifacts out; with `archived=true` they return only those. `DELETE /api/artifacts/<id>` deletes an archived artifact for good (`409` for active ones); `prune` uses it.

If the viewer should be reachable right after a reboot, before any agent starts it, run `web-artefacts serve` as a service. A systemd example is in `deploy/web-artefacts.service`.

When `npx` picks up a newer version, the MCP server replaces an older background service automatically.

## Security

- Artifact HTML runs in `<iframe sandbox="allow-scripts">` on its own origin (port 4401). It cannot reach the viewer, the API, cookies or localStorage.
- CSP on raw responses: scripts and styles inline or from cdnjs, jsDelivr, unpkg and esm.sh; fonts from Google Fonts; network access only to these CDNs; no form targets.
- The service binds to 127.0.0.1 by default, checks the `Host` header (DNS rebinding) and rejects state-changing requests from foreign origins (CSRF). This keeps web pages in your browser out.
- There is no authentication beyond that. Anything that can open a connection to the port can use the HTTP API and `/mcp` without a token: other users on the same machine, and containers or sandboxed agents that reach the host's loopback interface. They can list, search and read all artifacts and comments, publish new artifacts and versions, push live data to pages, write and resolve comments, archive artifacts and delete archived ones.
- `publish_artifact` with `path` reads the file on the machine the service (HTTP) or the MCP server (stdio) runs on. It accepts only regular files whose name ends in `.html` or `.htm`, also after resolving symlinks, of at most 10 MB. Over `/mcp`, anyone who can reach the port can therefore read such files that the service's user can read.
- For screenshots, the service runs headless Chrome against artifact pages, as its own user. Pages load from the raw origin with the same CSP and sandbox as in the viewer, so they can reach only the allowed CDNs, and Chrome is controlled through a pipe, not a debugging port other local users could connect to. Still, artifact code (which agents write, and which anyone who can reach the port can publish) then runs in a browser on your machine even when nobody opens the viewer; a Chrome exploit would run as the service's user. `ARTIFACTS_CHROME=0` turns screenshots off.
- `ARTIFACTS_HOST` with an address other than loopback (e.g. `0.0.0.0`) makes all of this reachable from the network. Use it only on a network you trust completely.

## Development

```sh
npm install
npm test               # API, isolation, CLI and MCP end-to-end tests; the real-Chrome screenshot test skips without Chrome
npm run typecheck
npm run dev            # service from src/ with --watch
npm run build          # bundles everything into dist/cli.js (also runs before npm pack/publish)
```

To point an agent at the source during development (Node ≥ 22.18):
`node --disable-warning=ExperimentalWarning <repo>/src/cli.ts mcp`

Release:

1. Describe the changes under "## Unreleased" in `CHANGELOG.md` (can happen along the way, with each change).
2. `npm version patch|minor|major`, then `git push --follow-tags`. `npm version` turns "Unreleased" into the new version's section, dated today, and commits it with the version bump; it refuses to run while "Unreleased" is empty.
3. `.github/workflows/release.yml` tests, builds and stages the version via npm trusted publishing, then creates the GitHub release with the version's changelog section as notes. The trusted publisher may only stage, so nothing goes live on npm without you.
4. Approve it with 2FA on the package page on npmjs.com. Alternatively run `npm stage approve <id>` (needs npm ≥ 11.15.0 and `npm login`); the id is in the workflow log (`staged with id …`).

The very first version is published once by hand with `npm publish --access public`.

`src/store.ts` depends on two small interfaces only (`Sql`, `Blobs`), so running on Cloudflare (D1 and R2) would need just two more adapters.

## License

MIT
