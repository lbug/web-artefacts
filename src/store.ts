// Storage layer shared by both runtimes. Each runtime supplies a tiny SQL
// adapter (D1 or node:sqlite) and a blob adapter (R2 or the filesystem);
// everything else - version numbering, listing, comments - lives here.

export type SqlValue = string | number | null;

export interface Sql {
  all<T>(sql: string, ...params: SqlValue[]): Promise<T[]>;
  first<T>(sql: string, ...params: SqlValue[]): Promise<T | null>;
  run(sql: string, ...params: SqlValue[]): Promise<void>;
  /** Runs the statements in one transaction: all of them or none. */
  batch(statements: [sql: string, ...params: SqlValue[]][]): Promise<void>;
}

export interface Blobs {
  put(key: string, body: string): Promise<void>;
  get(key: string): Promise<string | null>;
  /** Deletes the blobs; missing ones are ignored. */
  delete(keys: string[]): Promise<void>;
}

export interface ArtifactRow {
  id: string;
  title: string;
  /** Name of the agent's git repository or working directory; null if unknown. */
  project: string | null;
  created_at: string;
  updated_at: string;
  latest_version: number;
  version_count: number;
  latest_agent: string | null;
  /** Cockpit session the latest version was published from; null outside cockpit. */
  latest_session: string | null;
  open_comments: number;
  /** When the user last commented; null without user comments. */
  last_comment_at: string | null;
  /** Distinct browser errors the viewer reported for the latest version. */
  latest_errors: number;
  /** When the user archived it; null for active artifacts. */
  archived_at: string | null;
  /** Bytes of HTML stored for all its versions. */
  total_size: number;
}

export interface VersionRow {
  version: number;
  title: string;
  agent: string | null;
  size: number;
  sha256: string;
  created_at: string;
}

/** The element a comment points at in the version it was written on. */
export interface Anchor {
  selector: string;
  text: string;
}

/** A shape the user drew over the preview, normalized to the frame's viewport (0–1). */
export type Shape =
  | { type: "rect"; x: number; y: number; w: number; h: number }
  | { type: "arrow"; x1: number; y1: number; x2: number; y2: number };

/**
 * What the user drew over the preview for a comment: the frame's viewport
 * size and scroll position in CSS pixels, and the shapes, each with the
 * element under its center (a rectangle) or its tip (an arrow) if known.
 */
export interface Annotation {
  width: number;
  height: number;
  scroll: { x: number; y: number };
  shapes: Array<Shape & { element?: Anchor }>;
}

export interface CommentRow {
  id: number;
  version: number;
  author: string;
  source: "user" | "agent";
  body: string;
  created_at: string;
  resolved_at: string | null;
  anchor: Anchor | null;
  /** Ids of the comments an agent's note answers; null for other comments. */
  reply_to: number[] | null;
  /** Typed answers sent with the comment, keyed by question; null without answers. */
  answers: Answers | null;
  annotation: Annotation | null;
}

/** An answer from a page (web-artefacts:answer): any JSON value, plus optional text for the viewer. */
export interface Answer {
  value: unknown;
  label?: string;
}
export type Answers = Record<string, Answer>;

export interface ErrorRow {
  id: number;
  version: number;
  message: string;
  count: number;
  first_seen: string;
  last_seen: string;
}

export interface SearchHit {
  id: string;
  title: string;
  project: string | null;
  updated_at: string;
  /** Text around the matches, which are marked «like this». */
  snippet: string;
}

/** Distinct error messages kept per version, so a broken page cannot flood the database. */
export const MAX_ERRORS_PER_VERSION = 20;

/** Largest live data value (as JSON) an agent can push, and the most a list built by appending keeps. */
export const MAX_DATA_BYTES = 1024 * 1024;

/** Items a list built by appending keeps; the oldest are dropped. */
export const MAX_DATA_ITEMS = 1000;

/** Keys of live data channels: short names like "progress" or "log". */
export const isValidDataKey = (key: string) => /^[\w.-]{1,64}$/.test(key);

const utf8Bytes = (text: string) => new TextEncoder().encode(text).byteLength;

/** The search index keeps this much visible text per artifact. */
const MAX_INDEXED_CHARS = 100_000;

/** The trigram index cannot match shorter terms. */
export const MIN_TERM_LENGTH = 3;

/** Search terms the index can match: whitespace-separated, at least MIN_TERM_LENGTH characters. */
export const searchTerms = (query: string) => query.split(/\s+/).filter((t) => [...t].length >= MIN_TERM_LENGTH);

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Visible text of an HTML page, for the search index: no markup, scripts, styles, comments or <title> (indexed on its own). */
export function htmlText(html: string): string {
  return html
    .replace(/<!--[\s\S]*?-->/g, " ")
    .replace(/<(script|style|template|title)\b[\s\S]*?<\/\1\s*>/gi, " ")
    .replace(/<[^>]*>/g, " ")
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (entity, name: string) => {
      const code = name[0] !== "#" ? null : name[1].toLowerCase() === "x" ? parseInt(name.slice(2), 16) : Number(name.slice(1));
      if (code === null) return ENTITIES[name.toLowerCase()] ?? entity;
      return code <= 0x10ffff ? String.fromCodePoint(code) : entity;
    })
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, MAX_INDEXED_CHARS);
}

const COMMENT_COLUMNS = "id, version, author, source, body, created_at, resolved_at, anchor, reply_to, answers, annotation";
type CommentJson = "anchor" | "reply_to" | "answers" | "annotation";
const parseComment = (row: Omit<CommentRow, CommentJson> & Record<CommentJson, string | null>): CommentRow => ({
  ...row,
  anchor: row.anchor ? JSON.parse(row.anchor) : null,
  reply_to: row.reply_to ? JSON.parse(row.reply_to) : null,
  answers: row.answers ? JSON.parse(row.answers) : null,
  annotation: row.annotation ? JSON.parse(row.annotation) : null,
});

export class NotFound extends Error {}
export class NotArchived extends Error {}

const ID_ALPHABET = "23456789abcdefghjkmnpqrstuvwxyz"; // no 0/1/i/l/o

export function newId(length = 10): string {
  const bytes = crypto.getRandomValues(new Uint8Array(length));
  let id = "";
  for (const b of bytes) id += ID_ALPHABET[b % ID_ALPHABET.length];
  return id;
}

export function isValidId(id: string): boolean {
  return /^[a-z0-9]{4,32}$/.test(id);
}

/** The artifact id in a viewer URL (…/a/<id>?v=2) or a bare id. */
export function parseId(input: string): string | undefined {
  return input.trim().replace(/[?#].*$/, "").replace(/\/+$/, "").match(/[a-z0-9]{4,32}$/)?.[0];
}

async function sha256Hex(text: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

const blobKey = (id: string, version: number) => `artifacts/${id}/${version}.html`;

const ARTIFACT_SELECT = `
  SELECT a.id, a.title, a.project, a.created_at, a.updated_at, a.archived_at,
         (SELECT MAX(version) FROM versions v WHERE v.artifact_id = a.id) AS latest_version,
         (SELECT COUNT(*) FROM versions v WHERE v.artifact_id = a.id) AS version_count,
         (SELECT agent FROM versions v WHERE v.artifact_id = a.id ORDER BY version DESC LIMIT 1) AS latest_agent,
         (SELECT session FROM versions v WHERE v.artifact_id = a.id ORDER BY version DESC LIMIT 1) AS latest_session,
         (SELECT COUNT(*) FROM comments c WHERE c.artifact_id = a.id AND c.resolved_at IS NULL) AS open_comments,
         (SELECT MAX(created_at) FROM comments c WHERE c.artifact_id = a.id AND c.source = 'user') AS last_comment_at,
         (SELECT COUNT(*) FROM errors e WHERE e.artifact_id = a.id
            AND e.version = (SELECT MAX(version) FROM versions v WHERE v.artifact_id = a.id)) AS latest_errors,
         (SELECT COALESCE(SUM(size), 0) FROM versions v WHERE v.artifact_id = a.id) AS total_size
  FROM artifacts a`;

export class Store {
  private sql: Sql;
  private blobs: Blobs;

  constructor(sql: Sql, blobs: Blobs) {
    this.sql = sql;
    this.blobs = blobs;
  }

  /** Publishes a new artifact (id omitted) or a new version of an existing one. */
  async publish(input: {
    id?: string;
    title?: string;
    html: string;
    agent?: string | null;
    project?: string | null;
    session?: string | null;
  }) {
    const now = new Date().toISOString();
    let id = input.id;
    let title = input.title?.trim();

    if (!id) {
      id = newId();
      title ||= "Untitled";
      await this.sql.run(
        "INSERT INTO artifacts (id, title, project, created_at, updated_at, version_counter) VALUES (?, ?, ?, ?, ?, 0)",
        id, title, input.project ?? null, now, now,
      );
    }

    const sha256 = await sha256Hex(input.html);
    const latest = await this.sql.first<{ version: number; title: string; sha256: string }>(
      "SELECT version, title, sha256 FROM versions WHERE artifact_id = ? ORDER BY version DESC LIMIT 1",
      id,
    );
    if (latest && latest.sha256 === sha256 && (!title || title === latest.title)) {
      return { id, version: latest.version, title: latest.title, unchanged: true };
    }

    // A single UPDATE ... RETURNING is atomic in SQLite and D1, so two agents
    // publishing at once can never receive the same version number. The first
    // known project sticks, so artifacts from before projects get one later.
    // A new version brings an archived artifact back.
    const reserved = await this.sql.first<{ version: number; title: string }>(
      `UPDATE artifacts SET version_counter = version_counter + 1, updated_at = ?, title = COALESCE(?, title), project = COALESCE(project, ?), archived_at = NULL
       WHERE id = ? RETURNING version_counter AS version, title`,
      now, title || null, input.project ?? null, id,
    );
    if (!reserved) throw new NotFound(`Artifact ${id} not found`);

    const size = new TextEncoder().encode(input.html).byteLength;
    await this.blobs.put(blobKey(id, reserved.version), input.html);
    await this.sql.run(
      "INSERT INTO versions (artifact_id, version, title, agent, session, size, sha256, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
      id, reserved.version, reserved.title, input.agent ?? null, input.session ?? null, size, sha256, now,
    );
    await this.index(id, reserved.title, input.html);
    return { id, version: reserved.version, title: reserved.title, unchanged: false };
  }

  /** Replaces the artifact's entry in the search index with its latest title and HTML. */
  private async index(id: string, title: string, html: string): Promise<void> {
    await this.sql.run("DELETE FROM search_index WHERE id = ?", id);
    await this.sql.run("INSERT INTO search_index (id, title, body) VALUES (?, ?, ?)", id, title, htmlText(html));
  }

  /** Indexes artifacts published before the search index existed. Returns how many it indexed. */
  async indexMissing(): Promise<number> {
    const missing = await this.sql.all<{ id: string; title: string }>(
      "SELECT id, title FROM artifacts WHERE version_counter > 0 AND id NOT IN (SELECT id FROM search_index)",
    );
    let indexed = 0;
    for (const { id, title } of missing) {
      try {
        await this.index(id, title, (await this.html(id)).html);
        indexed++;
      } catch (e) {
        if (!(e instanceof NotFound)) throw e; // a first version that never finished writing
      }
    }
    return indexed;
  }

  /** Full-text search over titles and page text, best matches (BM25, title weighted higher) first. */
  /** Archived artifacts only with `archived`, otherwise active ones only. */
  search(query: string, opts: { project?: string; limit?: number; archived?: boolean } = {}): Promise<SearchHit[]> {
    const terms = searchTerms(query);
    if (terms.length === 0) return Promise.resolve([]);
    // Quoted, every term is a plain substring: FTS5 query syntax in the input cannot break the query.
    const match = terms.map((t) => `"${t.replaceAll('"', '""')}"`).join(" ");
    const params: SqlValue[] = opts.project === undefined ? [match] : [match, opts.project];
    return this.sql.all<SearchHit>(
      `SELECT a.id, a.title, a.project, a.updated_at, snippet(search_index, -1, '«', '»', '…', 64) AS snippet
       FROM search_index JOIN artifacts a ON a.id = search_index.id
       WHERE search_index MATCH ? AND a.archived_at IS ${opts.archived ? "NOT NULL" : "NULL"}
       ${opts.project === undefined ? "" : "AND a.project = ?"}
       ORDER BY bm25(search_index, 0, 10, 1) LIMIT ?`,
      ...params, opts.limit ?? 20,
    );
  }

  /** Most recently updated first; all of them unless `limit` is given. */
  /** `session`: only artifacts with at least one version from that cockpit session. */
  /** Archived artifacts only with `archived`, otherwise active ones only. */
  list(opts: { limit?: number; project?: string; session?: string; archived?: boolean } = {}): Promise<ArtifactRow[]> {
    // Skip artifacts whose first version never finished writing.
    const params: SqlValue[] = [];
    let filter = ` AND a.archived_at IS ${opts.archived ? "NOT NULL" : "NULL"}`;
    if (opts.project !== undefined) {
      filter += " AND a.project = ?";
      params.push(opts.project);
    }
    if (opts.session !== undefined) {
      filter += " AND EXISTS (SELECT 1 FROM versions v WHERE v.artifact_id = a.id AND v.session = ?)";
      params.push(opts.session);
    }
    return this.sql.all<ArtifactRow>(
      `${ARTIFACT_SELECT} WHERE EXISTS (SELECT 1 FROM versions v WHERE v.artifact_id = a.id)
       ${filter} ORDER BY a.updated_at DESC, a.rowid DESC LIMIT ?`,
      ...params, opts.limit ?? -1, // LIMIT -1: no limit; rowid keeps the order stable for equal timestamps
    );
  }

  async get(id: string): Promise<ArtifactRow> {
    const row = await this.sql.first<ArtifactRow>(`${ARTIFACT_SELECT} WHERE a.id = ?`, id);
    if (!row || row.latest_version == null) throw new NotFound(`Artifact ${id} not found`);
    return row;
  }

  /** Archives or unarchives an artifact. Archiving again keeps the original time, which prune goes by. */
  async setArchived(id: string, archived: boolean): Promise<ArtifactRow> {
    await this.get(id);
    await this.sql.run(
      "UPDATE artifacts SET archived_at = CASE WHEN ? THEN COALESCE(archived_at, ?) END WHERE id = ?",
      archived ? 1 : 0, new Date().toISOString(), id,
    );
    return this.get(id);
  }

  /**
   * Deletes an archived artifact for good: its versions, comments, errors,
   * search entry and HTML. Throws NotArchived for active ones, also when a
   * new version unarchived it meanwhile.
   */
  async delete(id: string): Promise<{ versions: number; bytes: number }> {
    const artifact = await this.get(id);
    if (!artifact.archived_at) throw new NotArchived(`Artifact ${id} is not archived`);
    const versions = await this.versions(id);
    // Every statement checks that the artifact is still archived, so a
    // version published in between keeps everything. No ON DELETE CASCADE:
    // the rows that point at the artifact go first.
    const archived = "(SELECT id FROM artifacts WHERE id = ? AND archived_at IS NOT NULL)";
    await this.sql.batch([
      [`DELETE FROM comments WHERE artifact_id IN ${archived}`, id],
      [`DELETE FROM errors WHERE artifact_id IN ${archived}`, id],
      [`DELETE FROM data WHERE artifact_id IN ${archived}`, id],
      [`DELETE FROM versions WHERE artifact_id IN ${archived}`, id],
      [`DELETE FROM search_index WHERE id IN ${archived}`, id],
      [`DELETE FROM artifacts WHERE id IN ${archived}`, id],
    ]);
    if (await this.sql.first("SELECT 1 AS x FROM artifacts WHERE id = ?", id)) throw new NotArchived(`Artifact ${id} got a new version and is no longer archived`);
    await this.blobs.delete(versions.map((v) => blobKey(id, v.version)));
    return { versions: versions.length, bytes: versions.reduce((n, v) => n + v.size, 0) };
  }

  versions(id: string): Promise<VersionRow[]> {
    return this.sql.all<VersionRow>(
      "SELECT version, title, agent, size, sha256, created_at FROM versions WHERE artifact_id = ? ORDER BY version DESC",
      id,
    );
  }

  /** Returns the HTML of a version (latest when omitted). */
  async html(id: string, version?: number): Promise<{ version: number; html: string }> {
    const v = version ?? (await this.get(id)).latest_version;
    const exists = await this.sql.first("SELECT 1 AS x FROM versions WHERE artifact_id = ? AND version = ?", id, v);
    const html = exists ? await this.blobs.get(blobKey(id, v)) : null;
    if (html == null) throw new NotFound(`Version ${v} of ${id} not found`);
    return { version: v, html };
  }

  /** One comment of this artifact. */
  async comment(id: string, commentId: number): Promise<CommentRow> {
    const row = await this.sql.first<Parameters<typeof parseComment>[0]>(
      `SELECT ${COMMENT_COLUMNS} FROM comments WHERE artifact_id = ? AND id = ?`,
      id, commentId,
    );
    if (!row) throw new NotFound(`Comment ${commentId} of ${id} not found`);
    return parseComment(row);
  }

  async comments(id: string, includeResolved = true): Promise<CommentRow[]> {
    const rows = await this.sql.all<Parameters<typeof parseComment>[0]>(
      `SELECT ${COMMENT_COLUMNS} FROM comments
       WHERE artifact_id = ? ${includeResolved ? "" : "AND resolved_at IS NULL"} ORDER BY id`,
      id,
    );
    return rows.map(parseComment);
  }

  async addComment(
    id: string,
    input: {
      version: number;
      author: string;
      body: string;
      source: "user" | "agent";
      resolved?: boolean;
      anchor?: Anchor | null;
      replyTo?: number[] | null;
      answers?: Answers | null;
      annotation?: Annotation | null;
    },
  ): Promise<CommentRow> {
    await this.get(id);
    const now = new Date().toISOString();
    const row = await this.sql.first<Parameters<typeof parseComment>[0]>(
      `INSERT INTO comments (artifact_id, version, author, source, body, created_at, resolved_at, anchor, reply_to, answers, annotation) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       RETURNING ${COMMENT_COLUMNS}`,
      id, input.version, input.author, input.source, input.body, now, input.resolved ? now : null,
      input.anchor ? JSON.stringify(input.anchor) : null, input.replyTo?.length ? JSON.stringify(input.replyTo) : null,
      input.answers && Object.keys(input.answers).length ? JSON.stringify(input.answers) : null,
      input.annotation ? JSON.stringify(input.annotation) : null,
    );
    return parseComment(row!);
  }

  /** Records errors the viewer saw on a version; repeated messages only raise their count. */
  async addErrors(id: string, version: number, messages: string[]): Promise<void> {
    const exists = await this.sql.first("SELECT 1 AS x FROM versions WHERE artifact_id = ? AND version = ?", id, version);
    if (!exists) throw new NotFound(`Version ${version} of ${id} not found`);
    const now = new Date().toISOString();
    for (const message of messages) {
      const seen = await this.sql.first(
        "UPDATE errors SET count = count + 1, last_seen = ? WHERE artifact_id = ? AND version = ? AND message = ? RETURNING id",
        now, id, version, message,
      );
      if (seen) continue;
      const stored = await this.sql.first<{ n: number }>("SELECT COUNT(*) AS n FROM errors WHERE artifact_id = ? AND version = ?", id, version);
      if (stored!.n >= MAX_ERRORS_PER_VERSION) continue; // known messages later in the batch still count
      await this.sql.run(
        "INSERT INTO errors (artifact_id, version, message, count, first_seen, last_seen) VALUES (?, ?, ?, 1, ?, ?)",
        id, version, message, now, now,
      );
    }
  }

  errors(id: string, version: number): Promise<ErrorRow[]> {
    return this.sql.all<ErrorRow>(
      "SELECT id, version, message, count, first_seen, last_seen FROM errors WHERE artifact_id = ? AND version = ? ORDER BY id",
      id, version,
    );
  }

  /** The latest live data of an artifact, by key. */
  async data(id: string): Promise<Record<string, unknown>> {
    await this.get(id);
    const rows = await this.sql.all<{ key: string; value: string }>("SELECT key, value FROM data WHERE artifact_id = ? ORDER BY key", id);
    return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value)]));
  }

  /**
   * Stores live data under a key of the artifact and returns the stored value.
   * "replace" overwrites it; "append" adds `value` to the list under the key
   * (a value that is not a list starts a new one), dropping the oldest items
   * beyond MAX_DATA_ITEMS or MAX_DATA_BYTES.
   */
  async setData(id: string, key: string, value: unknown, mode: "replace" | "append"): Promise<unknown> {
    await this.get(id);
    const now = new Date().toISOString();
    if (mode === "replace") {
      const json = JSON.stringify(value);
      await this.sql.run(
        `INSERT INTO data (artifact_id, key, value, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT (artifact_id, key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
        id, key, json, now,
      );
      return JSON.parse(json);
    }
    // Read, extend, write back - only if nobody changed the value meanwhile, else start over.
    for (;;) {
      const old = await this.sql.first<{ value: string }>("SELECT value FROM data WHERE artifact_id = ? AND key = ?", id, key);
      const prev = old ? JSON.parse(old.value) : [];
      const items = [...(Array.isArray(prev) ? prev : []), value].slice(-MAX_DATA_ITEMS).map((item) => JSON.stringify(item) ?? "null");
      // "[" + items joined by "," + "]"
      let bytes = items.reduce((n, item) => n + utf8Bytes(item) + 1, 1);
      while (items.length > 1 && bytes > MAX_DATA_BYTES) bytes -= utf8Bytes(items.shift()!) + 1;
      const json = `[${items.join(",")}]`;
      const written = old
        ? await this.sql.first("UPDATE data SET value = ?, updated_at = ? WHERE artifact_id = ? AND key = ? AND value = ? RETURNING key", json, now, id, key, old.value)
        : await this.sql.first("INSERT INTO data (artifact_id, key, value, updated_at) VALUES (?, ?, ?, ?) ON CONFLICT DO NOTHING RETURNING key", id, key, json, now);
      if (written) return JSON.parse(json);
    }
  }

  /** Resolves or reopens comments of this artifact; returns the ids it found. */
  async setResolved(id: string, commentIds: number[], resolved: boolean): Promise<number[]> {
    await this.get(id);
    const found: number[] = [];
    for (const cid of commentIds) {
      const row = await this.sql.first(
        "UPDATE comments SET resolved_at = ? WHERE artifact_id = ? AND id = ? RETURNING id",
        resolved ? new Date().toISOString() : null, id, cid,
      );
      if (row) found.push(cid);
    }
    return found;
  }
}
