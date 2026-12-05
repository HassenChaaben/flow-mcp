// Compares reply bytes of the old and new status/wait for a 6-scene film (1 status + 12 polls). tokens ~ bytes / 4.
import { PLAYBOOK } from "../dist/playbook.js";
import { jobView, JobDiff, summarize, playbookSection } from "../dist/lean.js";
const dir = "C:/Users/user/films/Demo";
const mk = (i) => ({ id: "j" + i, status: "queued", params: { prompt: 'A cinematic shot of a woman walking through a rainy neon alley, slow push-in, 35mm, wet asphalt reflections, she says "Watch this." '.repeat(4), output_dir: dir, file_stem: "scene-0" + i }, files: [], attempts: 1, credits: 12, createdAt: "x" });
const oldView = (j) => ({ id: j.id, status: j.status, project: j.params.output_dir, scene: j.params.file_stem, prompt: j.params.prompt, attempts: j.attempts, credits: j.credits, files: j.files });
const jobs = [1, 2, 3, 4, 5, 6].map(mk);
const d = new JobDiff();
let oldB = JSON.stringify({ flow: {}, jobs: jobs.map(oldView), playbook: PLAYBOOK }, null, 2).length;
let newB = JSON.stringify({ flow: {}, summary: summarize(jobs, null), jobs: d.pick(jobs, false).map((j) => jobView(j)), ...playbookSection(PLAYBOOK) }).length;
for (let r = 0; r < 12; r++) {
  if (r % 2 === 0) { const j = jobs[r / 2]; j.status = "done"; j.files = [`${dir}/${j.params.file_stem}.mp4`]; }
  oldB += JSON.stringify({ finished: false, jobs: jobs.map(oldView) }, null, 2).length;
  newB += JSON.stringify({ finished: false, summary: summarize(jobs, null), jobs: d.pick(jobs, false).map((j) => jobView(j)) }).length;
}
console.log({ oldBytes: oldB, newBytes: newB, reduction: (100 - (100 * newB) / oldB).toFixed(1) + "%" });
