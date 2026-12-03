#!/usr/bin/env node
// web-artefacts CLI - the single entry point for the npm package
// (bundled to dist/cli.js) and for development (node src/cli.ts).

import { spawn } from "node:child_process";
import { statSync } from "node:fs";
import { join } from "node:path";
import type { ArtifactRow } from "./store.ts";

// node:sqlite still prints an ExperimentalWarning on current Node versions.
// Silence exactly that one before anything loads it.
const emitWarning = process.emitWarning.bind(process);
process.emitWarning = ((warning: string | Error, ...rest: unknown[]) => {
  const message = typeof warning === "string" ? warning : warning.message;
  if (/SQLite is an experimental feature|Type Stripping is an experimental feature/.test(message)) return;
  return (emitWarning as (...a: unknown[]) => void)(warning, ...rest);
}) as typeof process.emitWarning;

const { loadConfig, rawOrigin, viewerOrigin } = await import("./config.ts");
const { ensureService, logFile, serviceUrl, servicePid } = await import("./service.ts");
const { VERSION } = await import("./version.ts");
const cfg = loadConfig();

const HELP = `web-artefacts ${VERSION} – local artifact viewer for coding agents

Usage: web-artefacts <command>

  mcp          MCP server over stdio (for agents; starts the service when needed)
  serve        Run the service in the foreground
  start        Start the service in the background
  stop         Stop the background service
  status       Show whether the service runs, with URLs, data directory and sizes
  open [id]    Open the gallery or one artifact in the browser
  prune [--older-than <days>] [--yes]
               Delete archived artifacts for good, with all their versions
               and comments. Without --yes it only shows what it would delete

Setup, e.g. OpenCode:
  opencode mcp add --global web-artefacts -- npx -y web-artefacts mcp

Environment:
  ARTIFACTS_PORT (4400), ARTIFACTS_RAW_PORT (port+1), ARTIFACTS_DATA_DIR,
  ARTIFACTS_AUTOSTART=0 (the "mcp" command never starts the service),
  ARTIFACTS_FRAME_ANCESTORS (origins that may embed the viewer),
  ARTIFACTS_URL (where the CLI and "mcp" reach the service; default http://host:port),
  ARTIFACTS_HOST (127.0.0.1; anything but loopback exposes the unauthenticated API),
  ARTIFACTS_CHROME (Chrome or Chromium for screenshots; found automatically, 0 turns them off)`;

function openInBrowser(url: string) {
  const [cmd, args] =
    process.platform === "darwin" ? ["open", [url]] : process.platform === "win32" ? ["cmd", ["/c", "start", "", url]] : ["xdg-open", [url]];
  spawn(cmd, args, { detached: true, stdio: "ignore" }).on("error", () => console.log(url)).unref();
}

function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 ** 2) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / 1024 ** 2).toFixed(1)} MB`;
}

const fileSize = (path: string) => statSync(path, { throwIfNoEntry: false })?.size ?? 0;

// The service owns the database and the HTML files, so these go through its API.
async function listArtifacts(archived: boolean): Promise<ArtifactRow[]> {
  const res = await fetch(`${serviceUrl(cfg)}/api/artifacts${archived ? "?archived=true" : ""}`);
  if (!res.ok) throw new Error(`Listing artifacts failed: HTTP ${res.status}`);
  return res.json();
}

const [command = "help", ...args] = process.argv.slice(2);

switch (command) {
  case "mcp": {
    const { runStdio } = await import("../mcp/stdio.ts");
    runStdio(cfg);
    break;
  }
  case "serve": {
    const { startServer } = await import("./server.ts");
    try {
      await startServer(cfg);
    } catch (e) {
      console.error(`web-artefacts: failed to start: ${(e as Error).message}`);
      process.exit(1);
    }
    break;
  }
  case "start": {
    await ensureService(cfg, { autostart: true });
    console.log(`Running: ${serviceUrl(cfg)} (pid ${await servicePid(cfg)})`);
    break;
  }
  case "stop": {
    const pid = await servicePid(cfg);
    if (!pid) {
      console.log("Service is not running.");
      break;
    }
    process.kill(pid);
    console.log(`Stopped (pid ${pid}).`);
    break;
  }
  case "status": {
    const pid = await servicePid(cfg);
    console.log(pid ? `Running (pid ${pid})` : "Not running");
    const db = join(cfg.dataDir, "artifacts.db");
    console.log(`  Viewer: ${viewerOrigin(cfg)}\n  Raw:    ${rawOrigin(cfg)}\n  MCP:    ${viewerOrigin(cfg)}/mcp\n  Data:   ${cfg.dataDir} (database ${formatBytes(fileSize(db) + fileSize(`${db}-wal`))})\n  Log:    ${logFile(cfg)}`);
    if (pid) {
      const [active, archived] = await Promise.all([listArtifacts(false), listArtifacts(true)]);
      const html = (list: ArtifactRow[]) => formatBytes(list.reduce((n, a) => n + a.total_size, 0));
      console.log(`  Stored: ${active.length + archived.length} artifact(s) with ${html([...active, ...archived])} HTML, ${archived.length} of them archived (${html(archived)})`);
    }
    break;
  }
  case "open": {
    await ensureService(cfg, { autostart: true });
    const { parseId } = await import("./store.ts");
    const id = args[0] && parseId(args[0]);
    openInBrowser(id ? `${serviceUrl(cfg)}/a/${id}` : serviceUrl(cfg));
    break;
  }
  case "prune": {
    const yes = args.includes("--yes");
    const at = args.indexOf("--older-than");
    const days = at < 0 ? 0 : Number(args[at + 1]);
    const unknown = args.filter((a, i) => a !== "--yes" && i !== at && i !== at + 1);
    if (!(days >= 0) || unknown.length > 0) {
      console.error(`Usage: web-artefacts prune [--older-than <days>] [--yes]`);
      process.exit(1);
    }
    await ensureService(cfg, { autostart: true });
    const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
    const due = (await listArtifacts(true)).filter((a) => a.archived_at! <= cutoff);
    const what = days ? `artifact(s) archived at least ${days} day(s) ago` : "archived artifact(s)";
    if (due.length === 0) {
      console.log(`Nothing to prune: no ${what}.`);
      break;
    }
    for (const a of due) {
      console.log(`  ${a.id}  ${a.title}  (archived ${a.archived_at!.slice(0, 10)}, ${a.version_count} version(s), ${formatBytes(a.total_size)})`);
    }
    if (!yes) {
      const bytes = due.reduce((n, a) => n + a.total_size, 0);
      console.log(`Would delete ${due.length} ${what}, ${formatBytes(bytes)}. Run with --yes to delete them for good.`);
      break;
    }
    let deleted = 0;
    let bytes = 0;
    for (const a of due) {
      const res = await fetch(`${serviceUrl(cfg)}/api/artifacts/${a.id}`, { method: "DELETE" });
      const body = await res.json().catch(() => ({}));
      if (!res.ok) {
        console.error(`  ${a.id}: not deleted, ${body.error ?? `HTTP ${res.status}`}`);
        continue;
      }
      deleted++;
      bytes += body.bytes;
    }
    console.log(`Deleted ${deleted} artifact(s), ${formatBytes(bytes)}.`);
    if (deleted < due.length) process.exit(1);
    break;
  }
  case "-v":
  case "--version":
    console.log(VERSION);
    break;
  case "help":
  case "-h":
  case "--help":
    console.log(HELP);
    break;
  default:
    console.error(`Unknown command: ${command}\n\n${HELP}`);
    process.exit(1);
}
