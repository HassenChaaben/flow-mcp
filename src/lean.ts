// Token-lean replies. A model pays for every byte a tool returns, and a film run polls many times, so the default
// answer is a verdict plus only what changed; the full view stays one flag away.
import type { Job } from "./queue.js";

// Default view: what a caller needs to act (id, state, files, errors). The prompt text, project folder and attempt
// count are things the caller already knows or never needs back; `detail` restores them.
export function jobView(job: Job, detail = false) {
  const { id, status, params, files, attempts, credits, progress, note, error, failed_scenes } = job;
  return {
    id,
    status,
    scene: params.file_stem,
    credits,
    progress,
    files,
    note,
    error,
    failed_scenes,
    ...(detail ? { project: params.output_dir, prompt: params.prompt, attempts } : {}),
  };
}

// Everything that can change while a job is polled.
export const fingerprint = (j: Job): string => [j.status, j.progress ?? "", j.files.length, j.error ?? "", j.note ?? "", j.credits ?? "", j.failed_scenes?.join(",") ?? ""].join("|");

// Remembers what the caller was last shown, so a poll returns only jobs that moved since.
export class JobDiff {
  private seen = new Map<string, string>();

  // `all` is a pure read: it lists every job and leaves what the model was last told untouched, so a second reader
  // (the Studio page polls status) cannot starve the model's diffs.
  pick(jobs: Job[], all: boolean): Job[] {
    if (all) return jobs;
    const out = jobs.filter((j) => this.seen.get(j.id) !== fingerprint(j));
    for (const j of jobs) this.seen.set(j.id, fingerprint(j));
    return out;
  }

  // True when something moved since the last reply, without marking it as seen.
  changed(jobs: Job[]): boolean {
    return jobs.some((j) => this.seen.get(j.id) !== fingerprint(j));
  }
}

export function summarize(jobs: Job[], pacing: string | null): string {
  if (!jobs.length) return "no jobs";
  const n = (s: string) => jobs.filter((j) => j.status === s).length;
  const parts = ["done", "running", "queued", "failed", "cancelled"].filter(n).map((s) => `${n(s)} ${s}`);
  return parts.join(", ") + (pacing ? `; ${pacing}` : "");
}

export const PLAYBOOK_SECTIONS = ["workflow", "models", "prompt_rules", "story", "continuity", "all"] as const;

// flow_status used to carry the whole 10 KB playbook on every call. Now it carries a hint; the text comes when asked.
export function playbookSection(pb: Record<string, unknown>, section: string | undefined): Record<string, unknown> {
  if (!section) {
    return { playbook: `Guidance is on demand: flow_status with playbook set to one of ${PLAYBOOK_SECTIONS.join(", ")}. Read workflow once per session; the rest when planning scenes.` };
  }
  if (section === "all") return { ...pb };
  const key = section === "story" ? "story_pitches" : section;
  if (!(key in pb)) throw new Error(`Unknown playbook section "${section}". Use one of ${PLAYBOOK_SECTIONS.join(", ")}.`);
  return key === "prompt_rules" ? { prompt_order: pb.prompt_order, prompt_rules: pb.prompt_rules } : { [key]: pb[key] };
}
