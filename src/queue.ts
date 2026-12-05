import { randomUUID } from "node:crypto";
import { enabled as apiEnabled } from "./api-engine.js";

export type JobStatus = "queued" | "running" | "done" | "failed" | "cancelled";

export interface SceneParams {
  prompt: string;
  type: "video" | "image";
  max_credits: number;
  duration?: number;
  resolution?: "360p" | "480p" | "720p" | "1080p";
  model?: string;
  // Provider id for this scene (overrides the active one) and quality profile: "quality" = slow/high model, "fast" = draft.
  provider?: string;
  profile?: "quality" | "fast";
  aspect_ratio?: "16:9" | "9:16" | "1:1" | "4:3" | "3:4";
  variants?: number;
  first_frame?: string;
  first_frame_at?: number;
  last_frame?: string;
  reference_images?: string[];
  chain_from?: string;
  reference_from?: string;
  edit_asset?: string;
  // Title of a video in the Flow project to lengthen with Flow's Extend; `duration` is the seconds to add (3-10).
  extend_asset?: string;
  agent_scenes?: string[];
  // The scene number each agent scene is saved as. A retry of scenes 7 and 12 keeps scene-07 and scene-12; without it
  // the numbers run on from file_stem.
  agent_numbers?: number[];
  // Reference images for an agent batch: attached once as ingredients in the agent composer (absolute paths, uploaded
  // once, or "asset:<title>"), with a short name each, plus which of them every scene uses (names, per scene).
  agent_refs?: { image: string; name: string }[];
  agent_scene_refs?: string[][];
  // Flow asset names of agent_refs after upload, so a retry round re-attaches without uploading again.
  agent_ref_assets?: string[];
  continue_from?: string;
  attach?: string[];
  continue_mode?: "exact" | "likeness";
  retries?: number;
  download_quality?: "original" | "upscaled";
  output_dir: string;
  file_stem: string;
  // Jobs with the same parallel_group are submitted to Flow back to back and collected together.
  parallel_group?: string;
}

export interface Job {
  id: string;
  status: JobStatus;
  params: SceneParams;
  files: string[];
  attempts: number;
  credits?: number;
  progress?: string;
  note?: string;
  error?: string;
  // Scene numbers a batch still could not make after all its own retries; flow_retry redoes just these.
  failed_scenes?: number[];
  // API engine: provider task ids already submitted for this job, by output label. A retry polls these again instead of
  // paying for a new generation when only the connection failed while waiting.
  api_tasks?: Record<string, string>;
  createdAt: string;
  finishedAt?: string;
}

export type JobRunner = (job: Job) => Promise<string[]>;
export type BatchResult = { files?: string[]; error?: string; credits?: number; note?: string };
export type BatchRunner = (jobs: Job[]) => Promise<Map<string, BatchResult>>;

// Flow is driven like a careful person would: one generation at a time, with a
// randomised pause between them.
const PAUSE_MIN_MS = Number(process.env.FLOW_MCP_PAUSE_MIN_S ?? 25) * 1000;
const PAUSE_MAX_MS = Number(process.env.FLOW_MCP_PAUSE_MAX_S ?? 70) * 1000;
// Parallel batches: how many generations are in flight at once, and the pause between two batches.
const PARALLEL_MAX = Math.max(1, Number(process.env.FLOW_MCP_PARALLEL_MAX ?? 3));
const BATCH_PAUSE_MS = Number(process.env.FLOW_MCP_BATCH_PAUSE_S ?? 25) * 1000;

export class JobQueue {
  private jobs = new Map<string, Job>();
  private working = false;
  private lastFinished = 0;
  pausedReason: string | null = null;

  constructor(private runner: JobRunner, private batchRunner?: BatchRunner) {}

  add(params: SceneParams): Job {
    const job: Job = {
      id: randomUUID().slice(0, 8),
      status: "queued",
      params,
      files: [],
      attempts: 0,
      createdAt: new Date().toISOString(),
    };
    this.jobs.set(job.id, job);
    void this.work();
    return job;
  }

  get busy(): boolean {
    return this.list().some((j) => j.status === "running");
  }

  get(id: string): Job | undefined {
    return this.jobs.get(id);
  }

  list(): Job[] {
    return [...this.jobs.values()];
  }

  // Puts a failed or cancelled job back in line with the same settings and file name.
  retry(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && (job.status === "failed" || job.status === "cancelled")) {
      job.status = "queued";
      job.error = undefined;
      job.finishedAt = undefined;
      void this.work();
    }
    return job;
  }

  cancel(id: string): Job | undefined {
    const job = this.jobs.get(id);
    if (job && job.status === "queued") {
      job.status = "cancelled";
      job.finishedAt = new Date().toISOString();
    }
    return job;
  }

  private async work(): Promise<void> {
    if (this.working) return;
    this.working = true;
    // Let the caller finish queueing the whole call first: add() runs work() for the first scene immediately, and a
    // parallel group read at that moment held only that scene (scene 1 always ran alone, live test 2026-11-05).
    await new Promise((r) => setTimeout(r, 0));
    try {
      for (;;) {
        const job = this.list().find((j) => j.status === "queued");
        if (!job) return;
        const group = job.params.parallel_group && this.batchRunner
          ? this.list().filter((j) => j.status === "queued" && j.params.parallel_group === job.params.parallel_group).slice(0, PARALLEL_MAX)
          : [];
        // The 25-70 s pacing protects the Flow website from "unusual activity" refusals; the API has no such throttle.
        if (this.lastFinished && !apiEnabled()) {
          const pause = group.length > 1 ? BATCH_PAUSE_MS : PAUSE_MIN_MS + Math.random() * (PAUSE_MAX_MS - PAUSE_MIN_MS);
          const remaining = this.lastFinished + pause - Date.now();
          if (remaining > 0) {
            this.pausedReason = `pacing: next generation in ${Math.ceil(remaining / 1000)}s`;
            await new Promise((r) => setTimeout(r, remaining));
            this.pausedReason = null;
          }
        }
        if (job.status !== "queued") continue;
        if (group.length > 1) {
          await this.runBatch(group.filter((j) => j.status === "queued"));
          this.lastFinished = Date.now();
          continue;
        }
        job.status = "running";
        job.attempts++;
        try {
          job.files = await this.runner(job);
          job.status = "done";
          job.error = undefined;
        } catch (err) {
          job.error = err instanceof Error ? err.message : String(err);
          // Failed tiles are already retried inside Flow (its own Retry button); only an agent that produced nothing
          // is re-queued here. Timeouts are never retried automatically: they may still have spent credits.
          const retryable = /agent finished without creating/i.test(job.error);
          job.status = retryable && job.attempts <= (job.params.retries ?? 1) ? "queued" : "failed";
        }
        job.finishedAt = new Date().toISOString();
        this.lastFinished = Date.now();
      }
    } finally {
      this.working = false;
    }
  }

  private async runBatch(jobs: Job[]): Promise<void> {
    for (const j of jobs) {
      j.status = "running";
      j.attempts++;
    }
    let results: Map<string, BatchResult>;
    try {
      results = await this.batchRunner!(jobs);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      results = new Map(jobs.map((j) => [j.id, { error: msg }]));
    }
    for (const j of jobs) {
      const r = results.get(j.id) ?? { error: "no result from the parallel batch" };
      if (r.credits !== undefined) j.credits = r.credits;
      if (r.note) j.note = [j.note, r.note].filter(Boolean).join(" · ");
      if (r.files && !r.error) {
        j.files = r.files;
        j.status = "done";
        j.error = undefined;
      } else {
        j.error = r.error;
        j.status = "failed";
      }
      j.finishedAt = new Date().toISOString();
    }
  }
}
