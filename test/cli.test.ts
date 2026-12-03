import { after, test } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { openSql } from "../src/storage-node.ts";

// Random high ports so the test never touches a running instance.
const port = 20000 + Math.floor(Math.random() * 20000);
const dataDir = mkdtempSync(join(tmpdir(), "artefacts-cli-"));
const env = {
  ...(process.env as Record<string, string>),
  ARTIFACTS_PORT: String(port),
  ARTIFACTS_DATA_DIR: dataDir,
  NODE_OPTIONS: "--disable-warning=ExperimentalWarning",
};
const base = `http://127.0.0.1:${port}`;

const cli = async (...args: string[]) => {
  const { stdout } = await promisify(execFile)(process.execPath, [fileURLToPath(new URL("../src/cli.ts", import.meta.url)), ...args], { env });
  return stdout;
};

after(async () => {
  const { pid } = await (await fetch(`${base}/healthz`)).json();
  process.kill(pid);
});

const post = async (path: string, json: unknown) =>
  (await fetch(`${base}${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(json) })).json();

test("prune lists archived artifacts without --yes and deletes them with it, leaving no rows or files", async () => {
  await cli("start");
  const gone = (await post("/api/artifacts", { html: "<p>alt</p>", title: "Alt" })).id;
  const kept = (await post("/api/artifacts", { html: "<p>neu</p>", title: "Neu" })).id;
  await post(`/api/artifacts/${gone}/versions`, { html: "<p>alt 2</p>" });
  await post(`/api/artifacts/${gone}/comments`, { body: "Weg damit" });
  await post(`/api/artifacts/${gone}/versions/2/errors`, { messages: ["boom"] });
  await post(`/api/artifacts/${gone}/archive`, { archived: true });

  assert.match(await cli("status"), /Stored: 2 artifact\(s\) with 32 B HTML, 1 of them archived \(22 B\)/);

  const dry = await cli("prune");
  assert.match(dry, new RegExp(`^  ${gone}  Alt  \\(archived [\\d-]+, 2 version\\(s\\), 22 B\\)$`, "m"));
  assert.doesNotMatch(dry, new RegExp(kept));
  assert.match(dry, /Would delete 1 archived artifact\(s\), 22 B\. Run with --yes/);
  assert.equal((await fetch(`${base}/api/artifacts/${gone}`)).status, 200);

  assert.match(await cli("prune", "--older-than", "1", "--yes"), /^Nothing to prune: no artifact\(s\) archived at least 1 day\(s\) ago\.$/m);
  assert.equal((await fetch(`${base}/api/artifacts/${gone}`)).status, 200);

  assert.match(await cli("prune", "--yes"), /Deleted 1 artifact\(s\), 22 B\./);
  const sql = openSql(dataDir);
  for (const [table, column] of [["artifacts", "id"], ["versions", "artifact_id"], ["comments", "artifact_id"], ["errors", "artifact_id"], ["search_index", "id"]]) {
    assert.equal((await sql.first<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table} WHERE ${column} = ?`, gone))!.n, 0, table);
  }
  assert.equal(existsSync(join(dataDir, "artifacts", gone)), false);
  assert.equal((await fetch(`${base}/api/artifacts/${kept}`)).status, 200);
  assert.match(await cli("prune"), /^Nothing to prune: no archived artifact\(s\)\.$/m);
});
