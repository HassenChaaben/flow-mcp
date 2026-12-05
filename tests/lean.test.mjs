// Token-lean replies: compact job view, diff polling, on-demand playbook, one-line summary.
// Run: npm run build && npm test
import { test } from "node:test";
import assert from "node:assert/strict";
import { jobView, JobDiff, summarize, playbookSection, fingerprint } from "../dist/lean.js";

const job = (over = {}) => ({
  id: "ab12",
  status: "queued",
  params: { prompt: "A very long prompt ".repeat(40), output_dir: "C:\films\Demo", file_stem: "scene-01", type: "video", max_credits: 25 },
  files: [],
  attempts: 0,
  createdAt: "now",
  ...over,
});

test("default job view carries no prompt and is small", () => {
  const v = jobView(job());
  assert.equal("prompt" in v, false);
  assert.equal("project" in v, false);
  assert.ok(JSON.stringify(v).length < 150, JSON.stringify(v));
  assert.equal(v.id, "ab12");
  assert.equal(v.scene, "scene-01");
});

test("detail view restores prompt, project and attempts", () => {
  const v = jobView(job(), true);
  assert.match(v.prompt, /A very long prompt/);
  assert.equal(v.project, "C:\films\Demo");
  assert.equal(v.attempts, 0);
});

test("finished job keeps its file paths and credits", () => {
  const v = jobView(job({ status: "done", files: ["C:\films\Demo\scene-01.mp4"], credits: 12 }));
  assert.deepEqual(v.files, ["C:\films\Demo\scene-01.mp4"]);
  assert.equal(v.credits, 12);
});

test("diff returns everything the first time, then only what changed", () => {
  const d = new JobDiff();
  const a = job({ id: "a" });
  const b = job({ id: "b" });
  assert.equal(d.pick([a, b], false).length, 2);
  assert.equal(d.pick([a, b], false).length, 0);
  b.status = "running";
  assert.deepEqual(d.pick([a, b], false).map((j) => j.id), ["b"]);
  b.progress = "50%";
  assert.deepEqual(d.pick([a, b], false).map((j) => j.id), ["b"]);
  assert.equal(d.pick([a, b], false).length, 0);
});

test("all=true ignores what was seen", () => {
  const d = new JobDiff();
  const a = job({ id: "a" });
  d.pick([a], false);
  assert.equal(d.pick([a], true).length, 1);
});

test("all=true does not consume the diff for the next caller", () => {
  const d = new JobDiff();
  const a = job({ id: "a" });
  d.pick([a], true);
  assert.equal(d.pick([a], false).length, 1);
});

test("changed() reports a change without consuming it", () => {
  const d = new JobDiff();
  const a = job({ id: "a" });
  d.pick([a], false);
  assert.equal(d.changed([a]), false);
  a.status = "done";
  assert.equal(d.changed([a]), true);
  assert.equal(d.changed([a]), true);
});

test("fingerprint differs when status, progress, files or error change", () => {
  const a = job();
  const f0 = fingerprint(a);
  for (const patch of [{ status: "running" }, { progress: "x" }, { files: ["f"] }, { error: "e" }, { note: "n" }]) {
    assert.notEqual(fingerprint({ ...a, ...patch }), f0);
  }
});

test("summary is one short line", () => {
  const s = summarize([job({ status: "done" }), job({ status: "running" }), job({ status: "queued" }), job({ status: "failed" })], "pacing: next generation in 41s");
  assert.equal(s, "1 done, 1 running, 1 queued, 1 failed; pacing: next generation in 41s");
  assert.equal(summarize([], null), "no jobs");
});

test("playbook: default is a hint, sections are on demand", () => {
  const pb = { workflow: ["w"], models: { a: "b" }, prompt_rules: ["r"], story_pitches: ["s"], continuity: ["c"], prompt_order: "o" };
  const hint = playbookSection(pb, undefined);
  assert.ok(JSON.stringify(hint).length < 400);
  assert.deepEqual(playbookSection(pb, "models"), { models: { a: "b" } });
  assert.equal(Object.keys(playbookSection(pb, "all")).length, 6);
  assert.throws(() => playbookSection(pb, "nope"));
});
