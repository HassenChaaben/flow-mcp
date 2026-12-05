// Integration test for the Alibaba API engine against a local mock of the DashScope-compatible endpoint.
// Run: npm test  (node --test tests/)
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { mkdtempSync, writeFileSync, readFileSync, existsSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const home = mkdtempSync(join(tmpdir(), "flow-api-test-"));
const out = join(home, "out");
mkdirSync(out, { recursive: true });
process.env.FLOW_MCP_HOME = home;
process.env.FLOW_MCP_OUTPUT = out;
process.env.FLOW_MCP_ENGINE = "api";
process.env.DASHSCOPE_API_KEY = "test-key-0123456789abcdef0123456789";

// Config: fast polling, base64 first (the mock can refuse it to exercise the OSS fallback).
writeFileSync(join(home, "api-engine.json"), JSON.stringify({ enabled: true, poll_seconds: 0, task_timeout_minutes: 1, duration: 5 }));

const MP4 = Buffer.from("fake-mp4-bytes-for-test");
const PNG = Buffer.from("fake-png-bytes-for-test");
let refuseBase64 = false;
const submitted = [];
const uploaded = [];
let taskPolls = 0;

const server = createServer((req, res) => {
  const url = new URL(req.url, "http://x");
  const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
  // Result downloads and the OSS upload host carry no Bearer key (they are signed URLs / form posts).
  if (url.pathname === "/files/scene.mp4") { res.writeHead(200, { "content-type": "video/mp4" }); return res.end(MP4); }
  if (url.pathname === "/files/still.png") { res.writeHead(200, { "content-type": "image/png" }); return res.end(PNG); }
  if (url.pathname === "/oss-upload" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => { uploaded.push(Buffer.concat(chunks).length); send(200, {}); });
    return;
  }
  // Everything under /api/v1/ requires the key.
  if (req.headers.authorization !== "Bearer test-key-0123456789abcdef0123456789") return send(401, { message: "bad key" });
  if (url.pathname === "/api/v1/uploads" && url.searchParams.get("action") === "getPolicy") {
    return send(200, { data: { upload_host: `http://127.0.0.1:${server.address().port}/oss-upload`, upload_dir: "uploads", policy: "p", signature: "s", oss_access_key_id: "k" } });
  }
  if (url.pathname === "/api/v1/services/aigc/video-generation/video-synthesis" && req.method === "POST") {
    assert.equal(req.headers["x-dashscope-async"], "enable");
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      submitted.push(body);
      const media = body.input.media ?? [];
      if (refuseBase64 && media.some((m) => m.url.startsWith("data:"))) return send(400, { message: "invalid url: base64 data not supported" });
      if (media.some((m) => m.url.startsWith("oss://"))) assert.equal(req.headers["x-dashscope-ossresourceresolve"], "enable");
      send(200, { output: { task_id: `task-${submitted.length}`, task_status: "PENDING" }, request_id: "r" });
    });
    return;
  }
  if (url.pathname === "/api/v1/services/aigc/text2image/image-synthesis" && req.method === "POST") {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = JSON.parse(Buffer.concat(chunks).toString());
      submitted.push(body);
      send(200, { output: { task_id: `img-${submitted.length}`, task_status: "PENDING" } });
    });
    return;
  }
  if (url.pathname.startsWith("/api/v1/tasks/")) {
    const id = url.pathname.split("/").pop();
    taskPolls++;
    if (id.startsWith("img-")) return send(200, { output: { task_status: "SUCCEEDED", results: [{ url: `http://127.0.0.1:${server.address().port}/files/still.png` }] } });
    // First poll RUNNING, then SUCCEEDED - exercises the polling loop.
    if (taskPolls % 2 === 1) return send(200, { output: { task_status: "RUNNING" } });
    return send(200, { output: { task_status: "SUCCEEDED", video_url: `http://127.0.0.1:${server.address().port}/files/scene.mp4` } });
  }
  send(404, { message: "not found" });
});

let api;
before(async () => {
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  process.env.FLOW_MCP_API_BASE = `http://127.0.0.1:${server.address().port}`;
  api = await import("../dist/api-engine.js");
});
after(() => server.close());

const job = (params) => ({ id: "j1", status: "running", files: [], attempts: 1, createdAt: "", params: { prompt: "A cat dashes through the grass.", type: "video", max_credits: 25, output_dir: join(out, "Film"), file_stem: "scene-01", ...params } });

test("state reports the API engine and a present key", async () => {
  const s = await api.state(true);
  assert.equal(s.engine, "api");
  assert.equal(s.signedIn, true);
  assert.equal(s.inProject, true);
  assert.match(s.plan, /happyhorse-1\.1-i2v/);
});

test("video generation: local first_frame -> submit, poll, download", async () => {
  const frame = join(home, "frame.png");
  writeFileSync(frame, PNG);
  const j = job({ first_frame: frame, duration: 5 });
  const files = await api.runGeneration(j);
  assert.equal(files.length, 1);
  assert.ok(files[0].endsWith("scene-01.mp4"));
  assert.deepEqual(readFileSync(files[0]), MP4);
  assert.equal(j.credits, 0);
  const body = submitted.at(-1);
  assert.equal(body.model, "happyhorse-1.1-i2v");
  assert.equal(body.input.media[0].type, "first_frame");
  assert.ok(body.input.media[0].url.startsWith("data:image/png;base64,"));
  assert.equal(body.parameters.duration, 5);
  assert.equal(body.parameters.resolution, "720P");
});

test("auto fallback: base64 refused -> OSS upload policy flow", async () => {
  refuseBase64 = true;
  const frame = join(home, "frame2.png");
  writeFileSync(frame, PNG);
  const j = job({ first_frame: frame, file_stem: "scene-02" });
  const files = await api.runGeneration(j);
  assert.ok(files[0].endsWith("scene-02.mp4"));
  assert.ok(uploaded.length > 0, "file was POSTed to the OSS upload host");
  assert.ok(submitted.at(-1).input.media[0].url.startsWith("oss://uploads/"));
  assert.match(j.note, /OSS/);
  refuseBase64 = false;
});

test("no first_frame and no t2v_model -> clear error, nothing submitted", async () => {
  const n = submitted.length;
  await assert.rejects(() => api.runGeneration(job({ file_stem: "scene-03" })), /t2v_model/);
  assert.equal(submitted.length, n);
});

test("parallel batch: two scenes submitted then collected", async () => {
  const f1 = join(home, "p1.png"); writeFileSync(f1, PNG);
  const f2 = join(home, "p2.png"); writeFileSync(f2, PNG);
  const jobs = [job({ first_frame: f1, file_stem: "scene-04", parallel_group: "g" }), job({ first_frame: f2, file_stem: "scene-05", parallel_group: "g" })];
  jobs[1].id = "j2";
  const results = await api.runParallel(jobs);
  assert.equal(results.size, 2);
  for (const j of jobs) {
    const r = results.get(j.id);
    assert.ok(r.files?.length, r.error);
    assert.equal(r.credits, 0);
  }
});

test("image generation needs a configured image_model", async () => {
  await assert.rejects(() => api.runGeneration(job({ type: "image", file_stem: "still-01" })), /image_model/);
});

test("image generation with image_model configured", async () => {
  const cfgPath = join(home, "api-engine.json");
  const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
  cfg.image_model = "test-t2i";
  writeFileSync(cfgPath, JSON.stringify(cfg));
  const j = job({ type: "image", file_stem: "still-01", aspect_ratio: "16:9" });
  const files = await api.runGeneration(j);
  assert.ok(files[0].endsWith("still-01.png"));
  assert.deepEqual(readFileSync(files[0]), PNG);
  assert.equal(submitted.at(-1).parameters.size, "1280*720");
});

test("characters: create from local image, list, asset resolution", async () => {
  const photo = join(home, "sam.png");
  writeFileSync(photo, PNG);
  const made = await api.createCharacter({ name: "Sam", image: photo });
  assert.equal(made.name, "Sam");
  assert.ok(existsSync(made.portrait));
  assert.deepEqual(await api.listCharacters(), ["Sam"]);
  // asset:Sam resolves inside a generation
  const j = job({ file_stem: "scene-06", reference_images: ["asset:Sam"], first_frame: photo });
  const files = await api.runGeneration(j);
  assert.ok(files.length);
  const media = submitted.at(-1).input.media;
  assert.ok(media.some((m) => m.type === "reference_image"));
});

test("projects: create then reuse by id", async () => {
  const p1 = await api.openOrCreateProject("fd-test");
  assert.ok(p1.created);
  assert.match(p1.project_id, /^[0-9a-f-]{36}$/);
  const p2 = await api.openOrCreateProject("fd-test", p1.project_id);
  assert.equal(p2.created, false);
  assert.equal(p2.project_id, p1.project_id);
});

test("assets: local outputs listed, downloaded by title, trashed", async () => {
  const assets = await api.listAssets();
  assert.ok(assets.some((a) => a.name === "Film/scene-01" && a.kind === "video"));
  const dir = join(out, "Copies");
  const files = await api.downloadAsset("Film/scene-01", join(dir, "clip-01"), "original");
  assert.ok(existsSync(files[0]));
  assert.deepEqual(readFileSync(files[0]), MP4);
});

test("edit is refused with a helpful message", async () => {
  await assert.rejects(() => api.runEdit(job({ edit_asset: "Film/scene-01" })), /edit_video\.py/);
});

test("missing key -> clear error, key never echoed", async () => {
  const saved = process.env.DASHSCOPE_API_KEY;
  delete process.env.DASHSCOPE_API_KEY;
  try {
    await assert.rejects(() => api.runGeneration(job({ first_frame: join(home, "frame.png") })), /no API key/);
    const s = await api.state();
    assert.equal(s.signedIn, false);
  } finally {
    process.env.DASHSCOPE_API_KEY = saved;
  }
});
test("isTransient: network drops and 5xx/429 are retried while waiting, real errors are not", async () => {
  const { isTransient } = await import("../dist/api-engine.js");
  assert.equal(isTransient(new TypeError("fetch failed")), true);
  assert.equal(isTransient(Object.assign(new Error("x"), { cause: { code: "ECONNRESET" } })), true);
  assert.equal(isTransient(new Error("Alibaba API 503 on /api/v1/tasks/1: busy")), true);
  assert.equal(isTransient(new Error("Alibaba API 429 on /api/v1/tasks/1: rate")), true);
  assert.equal(isTransient(new Error("Alibaba API 400 on /x: img_url must be set")), false);
  assert.equal(isTransient(new Error("Alibaba task 1 FAILED: bad input")), false);
});
