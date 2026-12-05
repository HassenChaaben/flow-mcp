// The MCP errors seen in practice: a client process forwarding to a dead owner ("fetch failed"), and the two products
// (flow-mcp and prod-studio) sharing names or ports. Both are covered here with real processes.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const DIST = join(process.cwd(), "dist");
const freePort = () => 20000 + Math.floor(Math.random() * 20000);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function homeWithApi() {
  const home = mkdtempSync(join(tmpdir(), "fmcp-owner-"));
  writeFileSync(join(home, "api-engine.json"), JSON.stringify({ enabled: true, base_url: "http://127.0.0.1:9", video_model: "m", poll_seconds: 0 }));
  return home;
}

async function health(port) {
  return fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) }).then((r) => r.json(), () => null);
}

async function mcp(entry, env) {
  const transport = new StdioClientTransport({ command: process.execPath, args: [join(DIST, entry)], env: { ...process.env, ...env }, stderr: "ignore" });
  const client = new Client({ name: "test", version: "1" });
  await client.connect(transport);
  return client;
}

test("a client takes the port over when the owner dies, instead of failing with 'fetch failed'", async () => {
  const port = freePort();
  const home = homeWithApi();
  const env = { FLOW_MCP_PORT: String(port), FLOW_MCP_HOME: home, FLOW_MCP_OUTPUT: join(home, "out"), FLOW_MCP_ENGINE: "api" };
  const owner = spawn(process.execPath, [join(DIST, "studio.js")], { env: { ...process.env, ...env }, stdio: "ignore" });
  for (let i = 0; i < 40 && !(await health(port)); i++) await sleep(150);
  const ownerPid = (await health(port)).pid;
  assert.equal(ownerPid, owner.pid);

  const client = await mcp("index.js", env);
  const first = await client.callTool({ name: "flow_status", arguments: { detailed: false } });
  assert.notEqual(first.isError, true, JSON.stringify(first.content));

  owner.kill();
  for (let i = 0; i < 40 && (await health(port)); i++) await sleep(100);
  const second = await client.callTool({ name: "flow_status", arguments: { detailed: false } });
  assert.notEqual(second.isError, true, JSON.stringify(second.content));
  const now = await health(port);
  assert.ok(now && now.pid !== ownerPid, "the client now owns the port");
  await client.close();
});

test("prod-studio is a separate product: studio_* tools, its own port, never defers to flow-mcp", async () => {
  const port = freePort();
  const home = homeWithApi();
  const client = await mcp("prod-studio.js", { PROD_STUDIO_PORT: String(port), PROD_STUDIO_HOME: home, PROD_STUDIO_OUTPUT: join(home, "out"), FLOW_MCP_PORT: "1" });
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  assert.ok(names.length > 10);
  assert.ok(names.every((n) => n.startsWith("studio_")), names.filter((n) => !n.startsWith("studio_")).join(","));
  assert.ok(names.includes("studio_generate") && names.includes("studio_open_studio"));
  assert.ok(tools.every((t) => !/\bflow_[a-z]/.test(t.description ?? "")), "no flow_* names leak into descriptions");
  const h = await health(port);
  assert.equal(h.name, "prod-studio");
  const open = await client.callTool({ name: "studio_open_studio", arguments: {} });
  assert.match(open.content[0].text, new RegExp(`127.0.0.1:${port}`));
  const page = await fetch(`http://127.0.0.1:${port}/`).then((r) => r.text());
  assert.match(page, /<title>Prod Studio<\/title>/);
  await client.close();
});
