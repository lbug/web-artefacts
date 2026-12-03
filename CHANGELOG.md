# Changelog

Notable changes per release. `npm version` turns "Unreleased" into the new version's section, and the release workflow publishes that section as the GitHub release notes.

## Unreleased

## 0.7.0 - 2026-12-03

### Added
- Screenshots: with Chrome or Chromium on the machine (`ARTIFACTS_CHROME` picks one, `0` turns it off), `publish_artifact` returns a screenshot of the new version, so the agent sees its layout; `read_artifact` on request (`screenshot`, `full_page`). Pages fed by `push_data` are rendered with their data. `GET /api/artifacts/:id/versions/:v/screenshot`.
- Drawings: "Draw" in the viewer puts boxes and arrows over the preview and attaches them to a comment, also without text. The agent gets the shapes with the elements under them and, with Chrome, the page with the drawing on it.
- `ask_user`: publishes a page of questions (choice with HTML previews of drafts, rank, scale, text, review); `wait_for_comments` returns the answers as JSON keyed by question id. Pages can send typed answers with `web-artefacts:answer`; `web-artefacts:choice` still works and arrives as an answer.
- `push_data`: updates a published page without republishing it; the page reads the data with `webArtefacts.onData(key, callback)`. The latest value per key is kept with the artifact.
- `page_kit`: a base page in the look of Basecoat (shadcn/ui as plain CSS) and recipes on pinned CDN libraries: cards, tabs, Mermaid diagrams, Chart.js charts, highlighted code, before/after, decision matrix, timeline, walkthrough, live data.

### Changed
- Shorter server instructions (2.4k instead of 3.2k characters in 0.5.0); details moved into the tool descriptions, which clients load when they need them.
- Publishing results no longer declare an `outputSchema`, so clients show the model the screenshots next to the text.

## 0.6.0 - 2026-12-03

### Added
- Archive: artifacts can be archived and unarchived in the viewer (`POST /api/artifacts/:id/archive`). Archived ones leave the gallery, lists, search and the agents' notes; the gallery shows them with "Archived". A new version unarchives.
- `web-artefacts prune [--older-than <days>] [--yes]` permanently deletes archived artifacts (`DELETE /api/artifacts/:id`); without `--yes` it only lists them. `status` shows how much space artifacts take.
- Presence: the viewer reports whether a page is open, visible and holding unsent drafts (counts only, kept in memory). On timeout `wait_for_comments` says so and whether to wait again or ask in the chat.
- Agent replies from `resolve_comments` are linked to the comments they answer (`reply_to`) and the latest one stays visible in the viewer.
- `read_artifact(save_to)`: writes the full source to a file instead of the result (stdio only, never overwrites other content).
- Links in artifacts open in a new tab after the user confirms in a toast, instead of breaking the preview.
- Gallery: searches page text from 3 characters on, with snippets, and updates live from `/api/events`.
- Viewer: preview widths (Full, Tablet 768, Mobile 390) and "Compare", two versions side by side.
- Tool ids accept the viewer URL (`…/a/<id>`).

### Changed
- `list_artifacts` returns one line per artifact, 20 by default (`limit`, max 100), without `structuredContent`.
- The notes about open comments and browser errors only cover the agent's project (over HTTP: artifacts active in the last 24 hours).
- `publish_artifact` requires a title for a new artifact.
- `raw_url` carries a hash of the page CSP (`?c=`), so a changed CSP, e.g. `ARTIFACTS_FRAME_ANCESTORS`, is not hidden by cached pages.
- A warning at startup when `ARTIFACTS_HOST` is not a loopback address. `ARTIFACTS_HOST` and `ARTIFACTS_URL` are documented.

### Fixed
- `wait_for_comments` without `after_comment_id` returns open comments written before the call instead of skipping them.
- `resolve_comments` only resolves comments of the given artifact and reports unknown ids and artifacts instead of claiming success.
- Comments on a version that does not exist are rejected.
- The reload button keeps the current mode (it always switched to Preview).

### Security
- `publish_artifact(path)` only reads regular `.html`/`.htm` files of at most 10 MB, also through symlinks. Over HTTP MCP it could read any file the service can read.

## 0.5.0 - 2026-12-03

### Added
- Cockpit integration: versions remember the `COCKPIT_SESSION` they were published from (`latest_session`, `GET /api/artifacts?session=`).
- `GET /api/events`: server-sent events for all artifacts, each with the artifact's current state.
- `ARTIFACTS_FRAME_ANCESTORS`: origins allowed to embed the viewer (and the artifact frames inside it).
- Viewer: comments can be collected as drafts ("Add", Ctrl+Enter) and sent together ("Send feedback", Ctrl+Shift+Enter). Drafts stay in the browser, so the agent never acts on half of the feedback.

## 0.4.0 - 2026-09-30

### Added
- Projects: every artifact belongs to the project the agent works in (the name of its git repository, else of its working directory), detected by the stdio MCP server. Existing artifacts get a project with their next version.
- Gallery: filter by title and project, 100 artifacts per page. Filters and page live in the URL.
- `search_artifacts(query, all_projects?)`: full-text search (SQLite FTS5, BM25) over titles and visible page text, also inside longer words ("filter" finds "Projektfilter"). Returns the 10 best matches with a snippet. Existing artifacts are indexed on the next start.
- API: `GET /api/search?q=`, and `project` and `limit` parameters for `GET /api/artifacts`.
- `CHANGELOG.md`; every GitHub release carries its version's section as release notes.

### Changed
- `list_artifacts` lists the current project unless `all_projects` is set, and says when it cut the list off at 100.
- `GET /api/artifacts` returns all artifacts instead of the 100 most recently updated, in a stable order.

## 0.3.0 - 2026-09-29

### Added
- Point at elements: comments can carry the element they refer to, and clicking the reference highlights it in the page again.
- The viewer reports JavaScript errors, failed loads and CSP violations to the agent. They end `wait_for_comments`, appear in tool notes and in `read_artifact`.
- `publish_artifact` checks external resources: files missing on the allowed CDNs and hosts blocked by the CSP come back as warnings.

### Fixed
- A comments long-poll lasts at most `wait` + `settle` seconds.
- Pending browser errors are flushed before another version loads, so they never land on the wrong version.
- Known errors keep counting once a version has 20 distinct ones.
- The frame script's CSP source covers every host the raw origin accepts.
- The cache of checked CDN URLs is capped.

## 0.2.0 - 2026-09-28

### Added
- `wait_for_comments` waits until the user pauses for 5 seconds and returns all new comments together.
- The comment panel shows whether an agent is waiting for feedback.
- Choices from the page: artifacts send `web-artefacts:choice` messages, which collect as chips next to the comment box and go out with the next comment.

## 0.1.2 - 2026-09-27

### Changed
- Releases are staged on npm and go live only after a maintainer approves them with 2FA.

## 0.1.1 - 2026-09-27

### Changed
- Republishing identical HTML and title returns the existing version instead of creating a new one.

## 0.1.0 - 2026-09-24

### Added
- First release: agents publish HTML pages over MCP (stdio or Streamable HTTP), users view them in a sandboxed viewer with versions, diff, live reload and comments, and agents read the feedback to publish the next version.
