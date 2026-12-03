import { homedir } from "node:os";
import { join } from "node:path";

// Viewer and raw HTML are served on two ports so they are different origins:
// artifact JavaScript can never reach the viewer's API or DOM.
/** Largest artifact HTML the service accepts. */
export const MAX_HTML_BYTES = 10 * 1024 * 1024;

export interface Config {
  host: string;
  viewerPort: number;
  rawPort: number;
  dataDir: string;
  /** Extra origins allowed to embed the viewer in an iframe (e.g. a terminal cockpit). */
  frameAncestors: string[];
}

/** Origins like `http://127.0.0.1:7317`; anything else is ignored. */
export function parseOrigins(value: string | undefined): string[] {
  return (value ?? "")
    .split(/[\s,]+/)
    .filter((o) => /^https?:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o) || /^https?:\/\/\[[0-9a-f:]+\](:\d+)?$/i.test(o));
}

export function loadConfig(env = process.env): Config {
  const viewerPort = Number(env.ARTIFACTS_PORT ?? 4400);
  return {
    host: env.ARTIFACTS_HOST ?? "127.0.0.1",
    viewerPort,
    rawPort: Number(env.ARTIFACTS_RAW_PORT ?? viewerPort + 1),
    dataDir: env.ARTIFACTS_DATA_DIR ?? join(env.XDG_DATA_HOME ?? join(homedir(), ".local", "share"), "web-artefacts"),
    frameAncestors: parseOrigins(env.ARTIFACTS_FRAME_ANCESTORS),
  };
}

export const viewerOrigin = (cfg: Config) => `http://${cfg.host}:${cfg.viewerPort}`;
export const rawOrigin = (cfg: Config) => `http://${cfg.host}:${cfg.rawPort}`;

/** Whether the service listens on the loopback interface only. */
export const isLoopback = (host: string) => /^(localhost|127(\.\d{1,3}){3}|::1|\[::1\])$/i.test(host);
