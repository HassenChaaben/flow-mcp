// Provider layer: one interface, Alibaba predefined, Yir added, a generic HTTP provider on a non-DashScope wire format.
// Run: npm run build && npm test
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "flow-prov-test-"));
const out = join(home, "out");
mkdirSync(out, { recursive: true });
process.env.FLOW_MCP_HOME = home;
process.env.FLOW_MCP_OUTPUT = out;
process.env.MOCK_PROV_KEY = "mock-provider-key-0123456789abcdef";
delete process.env.FLOW_MCP_VIDEO_PROVIDER;
delete process.env.FLOW_MCP_IMAGE_PROVIDER;

const MP4 = Buffer.from("mock-video-bytes");
let polls = 0;
const bodies = [];
let failNext = false;
const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (c, b) => { res.writeHead(c, { "content-type": "application/json" }); res.end(JSON.stringify(b)); };
  if (url.pathname === "/files/a.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); return res.end(MP4); }
  if (req.headers["x-api-key"] !== process.env.MOCK_PROV_KEY) return send(401, { err: "bad key" });
  if (url.pathname === "/v2/jobs" && req.method === "POST") {
    const ch = []; req.on("data", (c) => ch.push(c));
    return req.on("end", () => { bodies.push(JSON.parse(Buffer.concat(ch).toString())); send(200, { data: { id: `j${bodies.length}` } }); });
  }
  if (url.pathname.startsWith("/v2/jobs/")) {
    polls++;
    if (failNext) return send(200, { data: { state: "error", reason: "model overloaded" } });
    if (polls % 2) return send(200, { data: { state: "working", pct: 40 } });
    return send(200, { data: { state: "finished", outputs: [{ url: `http://127.0.0.1:${server.address().port}/files/a.mp4` }] } });
  }
  send(404, {});
});

let registry, types;
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${server.address().port}`;
  writeFileSync(join(home, "providers.json"), JSON.stringify({
    active: { video: "mock", image: "dashscope" },
    providers: {
      mock: {
        type: "generic", label: "Mock", base_url: base, key_env: "MOCK_PROV_KEY", auth_header: "x-api-key", auth_prefix: "",
        speed: "slow", quality: "high", poll_seconds: 0, task_timeout_minutes: 1,
        models: { fast: "m-fast", high: "m-high" },
        video: { submit_path: "/v2/jobs", body: { model: "{{model}}", text: "{{prompt}}", seconds: "{{duration}}", start: "{{first_frame}}" },
          task_id_path: "data.id", poll_path: "/v2/jobs/{{task_id}}", status_path: "data.state",
          done_values: ["finished"], failed_values: ["error"], result_paths: ["data.outputs[0].url"], error_path: "data.reason", progress_path: "data.pct" },
      },
    },
  }));
  registry = await import("../dist/providers/registry.js");
  types = await import("../dist/providers/types.js");
});
after(() => server.close());

const job = (over = {}) => ({ id: "j", status: "running", files: [], attempts: 0, createdAt: "x", params: { prompt: "a cat", type: "video", max_credits: 0, output_dir: out, file_stem: "scene-01", duration: 5, ...over } });

test("lists dashscope and yir as predefined next to a configured provider", async () => {
  const ids = (await registry.list()).map((p) => p.id);
  assert.ok(ids.includes("dashscope") && ids.includes("yir") && ids.includes("mock"));
});

test("every provider extends the shared Provider class", async () => {
  for (const id of ["dashscope", "yir", "mock"]) assert.ok(registry.get(id) instanceof types.Provider, id);
});

test("generic provider submits, polls, downloads, with a non-DashScope wire format", async () => {
  const p = registry.pick("video");
  assert.equal(p.id, "mock");
  const j = job();
  const files = await p.generate(j, { kind: "video", prompt: "a cat", profile: "quality", duration: 5, variants: 1, output_dir: out, file_stem: "scene-01" });
  assert.equal(files.length, 1);
  assert.equal(readFileSync(files[0]).toString(), "mock-video-bytes");
  assert.equal(bodies.at(-1).model, "m-high");
  assert.equal(bodies.at(-1).seconds, 5);
  assert.equal("start" in bodies.at(-1), false);
});

test("fast profile picks the fast model", async () => {
  const p = registry.pick("video");
  await p.generate(job({ file_stem: "scene-02" }), { kind: "video", prompt: "x", profile: "fast", variants: 1, output_dir: out, file_stem: "scene-02" });
  assert.equal(bodies.at(-1).model, "m-fast");
});

test("provider failure reports the provider's own reason", async () => {
  failNext = true;
  const p = registry.pick("video");
  await assert.rejects(p.generate(job({ file_stem: "scene-03" }), { kind: "video", prompt: "x", profile: "quality", variants: 1, output_dir: out, file_stem: "scene-03" }), /model overloaded/);
  failNext = false;
});

test("selection order: scene > env > file; unknown id errors", async () => {
  assert.equal(registry.pick("video").id, "mock");
  assert.equal(registry.pick("video", "dashscope").id, "dashscope");
  process.env.FLOW_MCP_VIDEO_PROVIDER = "yir";
  assert.equal(registry.pick("video").id, "yir");
  assert.equal(registry.pick("video", "mock").id, "mock");
  delete process.env.FLOW_MCP_VIDEO_PROVIDER;
  assert.throws(() => registry.pick("video", "nope"), /Unknown provider "nope"/);
});

test("hot switch: setActive changes the next pick with no restart", async () => {
  await registry.setActive("video", "dashscope");
  assert.equal(registry.pick("video").id, "dashscope");
  assert.equal(registry.pick("image").id, "dashscope");
  await registry.setActive("video", "mock");
  assert.equal(registry.pick("video").id, "mock");
  assert.equal(JSON.parse(readFileSync(join(home, "providers.json"), "utf8")).providers.mock.label, "Mock");
});

test("yir is predefined but not configured: it says so and calls nothing", async () => {
  const r = await registry.get("yir").ready("video");
  assert.equal(r.ok, false);
  assert.match(r.reason, /not configured/i);
  await assert.rejects(registry.get("yir").generate(job(), { kind: "video", prompt: "x", profile: "quality", variants: 1, output_dir: out, file_stem: "y" }), /not configured/i);
});

test("test action reports readiness and never prints a key", async () => {
  const res = await registry.describe();
  const text = JSON.stringify(res);
  assert.ok(!text.includes(process.env.MOCK_PROV_KEY));
  assert.equal(res.providers.find((p) => p.id === "mock").video.ok, true);
  assert.equal(res.providers.find((p) => p.id === "yir").video.ok, false);
});

test("the engine routes a scene to the provider named on it, through the queue's runner", async () => {
  const engine = await import("../dist/api-engine.js");
  const files = await engine.runGeneration(job({ file_stem: "scene-09", provider: "mock", profile: "fast" }));
  assert.equal(files.length, 1);
  assert.ok(existsSync(files[0]));
  assert.equal(bodies.at(-1).model, "m-fast");
});

test("a scene that names an unconfigured provider fails with its reason, before any call", async () => {
  const engine = await import("../dist/api-engine.js");
  const n = bodies.length;
  await assert.rejects(engine.runGeneration(job({ provider: "yir" })), /not configured/i);
  assert.equal(bodies.length, n);
});
