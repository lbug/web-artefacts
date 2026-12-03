// Serves the viewer/API and the raw artifact origin on two ports.

import { join } from "node:path";
import { serve } from "@hono/node-server";
import { createRawApp, createViewerApp, Bus } from "./app.ts";
import { isLoopback, rawOrigin, viewerOrigin, type Config } from "./config.ts";
import { Presence } from "./presence.ts";
import { findChrome, Screenshots } from "./screenshots.ts";
import { fileBlobs, openSql } from "./storage-node.ts";
import { Store } from "./store.ts";

export async function startServer(cfg: Config): Promise<void> {
  const store = new Store(openSql(cfg.dataDir), fileBlobs(cfg.dataDir));
  const bus = new Bus();

  const listen = (fetch: (req: Request) => Response | Promise<Response>, port: number) =>
    new Promise<void>((resolve, reject) => {
      const server = serve({ fetch, port, hostname: cfg.host }, () => resolve());
      server.once("error", reject);
    });

  // Chrome for screenshots starts with the first one; it must not outlive the service.
  const screenshots = new Screenshots(findChrome(), join(cfg.dataDir, "chrome-profile"));
  process.once("exit", () => screenshots.close());
  for (const signal of ["SIGINT", "SIGTERM"] as const) process.once(signal, () => process.exit(0));

  await listen(createViewerApp(cfg, store, bus, new Presence(), screenshots).fetch, cfg.viewerPort);
  await listen(createRawApp(cfg, store).fetch, cfg.rawPort);

  // After listening, so agents waiting for the service are not held up by it.
  store.indexMissing().then(
    (n) => n > 0 && console.log(`Indexed ${n} artifact(s) for search.`),
    (e) => console.error("Indexing artifacts for search failed:", e),
  );

  console.log(`web-artefacts
  Viewer: ${viewerOrigin(cfg)}
  Raw:    ${rawOrigin(cfg)}
  MCP:    ${viewerOrigin(cfg)}/mcp
  Data:   ${cfg.dataDir}
  Chrome: ${screenshots.chromePath ?? "not found, no screenshots (set ARTIFACTS_CHROME)"}`);
  if (!isLoopback(cfg.host)) {
    console.warn(`Warning: ARTIFACTS_HOST=${cfg.host} is not a loopback address. The API and /mcp have no authentication: anyone who can reach this host can read and publish artifacts and make the service read local .html files.`);
  }
}
