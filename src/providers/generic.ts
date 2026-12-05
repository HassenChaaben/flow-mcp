// A provider described entirely by JSON: any REST service that takes a job, hands back a task id, and is polled until
// it names result URLs. Submit body and paths are templates, so a new provider needs no code.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import type { Job } from "../queue.js";
import { Provider, type Capabilities, type GenRequest, type Kind, type Profile, type Ready } from "./types.js";
import { downloadTo, mediaUrl, sleep } from "./net.js";

export interface EndpointConfig {
  submit_path: string;
  method?: string;
  body: Record<string, unknown>;
  task_id_path: string;
  poll_path: string; // may contain {{task_id}}
  status_path: string;
  done_values: string[];
  failed_values: string[];
  result_paths: string[]; // each resolves to a URL or an array of URLs
  error_path?: string;
  progress_path?: string;
}

export interface HttpProviderConfig {
  type?: string;
  enabled?: boolean;
  label?: string;
  kinds?: Kind[];
  speed?: "fast" | "slow";
  quality?: "draft" | "high";
  base_url?: string;
  key_env?: string;
  key_file?: string; // under ~/.flow-mcp
  auth_header?: string;
  auth_prefix?: string;
  headers?: Record<string, string>;
  models?: { fast?: string; high?: string; image_fast?: string; image_high?: string };
  poll_seconds?: number;
  task_timeout_minutes?: number;
  video?: EndpointConfig;
  image?: EndpointConfig;
}

const HOME_DIR = () => process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");

export function getPath(obj: unknown, path: string): unknown {
  let cur: unknown = obj;
  for (const part of path.replace(/\[(\d+)\]/g, ".$1").split(".").filter(Boolean)) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

// "{{x}}" as a whole string keeps the value's type (numbers stay numbers); undefined/null values drop the key.
export function fill(t: unknown, vars: Record<string, unknown>): unknown {
  if (typeof t === "string") {
    const whole = /^\{\{(\w+)\}\}$/.exec(t);
    if (whole) return vars[whole[1]];
    return t.replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""));
  }
  if (Array.isArray(t)) return t.map((x) => fill(x, vars)).filter((x) => x !== undefined && x !== null);
  if (t && typeof t === "object") {
    const o: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(t)) {
      const f = fill(v, vars);
      if (f !== undefined && f !== null) o[k] = f;
    }
    return o;
  }
  return t;
}

export class HttpTaskProvider extends Provider {
  readonly id: string;
  readonly label: string;
  readonly kinds: Kind[];
  readonly speed: "fast" | "slow";
  readonly quality: "draft" | "high";
  readonly capabilities: Capabilities = { first_frame: true, last_frame: true, reference_images: true, text_to_video: true };

  constructor(id: string, protected cfg: HttpProviderConfig) {
    super();
    this.id = id;
    this.label = cfg.label ?? id;
    this.speed = cfg.speed ?? "slow";
    this.quality = cfg.quality ?? "high";
    this.kinds = cfg.kinds ?? (["video", "image"] as Kind[]).filter((k) => Boolean(cfg[k]));
  }

  protected key(): string | undefined {
    const fromEnv = this.cfg.key_env ? process.env[this.cfg.key_env] : undefined;
    const file = join(HOME_DIR(), this.cfg.key_file ?? `${this.id}-key`);
    const raw = (fromEnv ?? (existsSync(file) ? readFileSync(file, "utf8") : "")).trim();
    return raw.length >= 8 && !/^(YOUR|PASTE|<|\$)/i.test(raw) ? raw : undefined;
  }

  protected notConfigured(kind: Kind): string {
    return `${this.label} is not configured for ${kind}: add base_url and a "${kind}" endpoint for "${this.id}" in providers.json, and its key (${this.cfg.key_env ?? `~/.flow-mcp/${this.cfg.key_file ?? this.id + "-key"}`}).`;
  }

  async ready(kind: Kind): Promise<Ready> {
    if (this.cfg.enabled === false) return { ok: false, reason: `${this.label} is disabled in providers.json.` };
    if (!this.cfg.base_url || !this.cfg[kind]) return { ok: false, reason: this.notConfigured(kind) };
    if (!this.key()) return { ok: false, reason: `${this.label}: no API key. Save it yourself (never in a chat): ${this.cfg.key_env ?? `~/.flow-mcp/${this.cfg.key_file ?? this.id + "-key"}`}.` };
    return { ok: true };
  }

  model(kind: Kind, profile: Profile): string | undefined {
    const m = this.cfg.models ?? {};
    const pick = kind === "image" ? (profile === "fast" ? m.image_fast : m.image_high) : profile === "fast" ? m.fast : m.high;
    return pick ?? (profile === "fast" ? m.fast ?? m.high : m.high ?? m.fast);
  }

  private async http(path: string, method: string, body?: unknown): Promise<unknown> {
    const key = this.key()!;
    const header = this.cfg.auth_header ?? "Authorization";
    const prefix = this.cfg.auth_prefix ?? "Bearer ";
    const res = await fetch(`${this.cfg.base_url!.replace(/\/+$/, "")}${path}`, {
      method,
      headers: { [header]: `${prefix}${key}`, ...(body !== undefined ? { "Content-Type": "application/json" } : {}), ...this.cfg.headers },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    const text = await res.text();
    let json: unknown = {};
    try {
      json = JSON.parse(text);
    } catch {
      /* non-JSON */
    }
    if (!res.ok) throw new Error(`${this.label} API ${res.status} on ${path}: ${text.slice(0, 300)}`);
    return json;
  }

  async generate(job: Job, req: GenRequest): Promise<string[]> {
    const r = await this.ready(req.kind);
    if (!r.ok) throw new Error(r.reason);
    const ep = this.cfg[req.kind]!;
    const model = req.model ?? this.model(req.kind, req.profile);
    const vars: Record<string, unknown> = {
      prompt: req.prompt,
      model,
      duration: req.duration,
      resolution: req.resolution,
      aspect_ratio: req.aspect_ratio,
      variants: req.variants,
      first_frame: req.first_frame ? mediaUrl(req.first_frame) : undefined,
      last_frame: req.last_frame ? mediaUrl(req.last_frame) : undefined,
      reference_images: req.reference_images?.length ? req.reference_images.map(mediaUrl) : undefined,
    };
    const files: string[] = [];
    for (let v = 0; v < req.variants; v++) {
      const label = req.variants > 1 ? `${req.file_stem}-v${v + 1}` : req.file_stem;
      const sub = await this.http(ep.submit_path, ep.method ?? "POST", fill(ep.body, vars));
      const taskId = getPath(sub, ep.task_id_path);
      if (taskId === undefined || taskId === null) throw new Error(`${this.label}: the submit reply had no task id at "${ep.task_id_path}" (reply: ${JSON.stringify(sub).slice(0, 200)}).`);
      const urls = await this.waitFor(job, ep, String(taskId), label);
      files.push(await downloadTo(urls[0], `${req.output_dir}/${label}`));
    }
    job.progress = undefined;
    return files;
  }

  private async waitFor(job: Job, ep: EndpointConfig, taskId: string, label: string): Promise<string[]> {
    // A slow, high-quality provider gets a long leash; the timeout is the config's, default 30 minutes.
    const deadline = Date.now() + (this.cfg.task_timeout_minutes ?? 30) * 60_000;
    for (;;) {
      const body = await this.http(ep.poll_path.replace("{{task_id}}", encodeURIComponent(taskId)), "GET");
      const state = String(getPath(body, ep.status_path) ?? "");
      const pct = ep.progress_path ? getPath(body, ep.progress_path) : undefined;
      job.progress = `${this.label} ${label}: ${state || "submitted"}${pct !== undefined ? ` ${pct}%` : ""}`;
      if (ep.failed_values.includes(state)) throw new Error(`${this.label} task ${taskId} failed: ${String((ep.error_path ? getPath(body, ep.error_path) : undefined) ?? "no detail")}`);
      if (ep.done_values.includes(state)) {
        const urls = ep.result_paths.flatMap((p) => {
          const v = getPath(body, p);
          return (Array.isArray(v) ? v : [v]).filter((u): u is string => typeof u === "string" && /^https?:\/\//.test(u));
        });
        if (!urls.length) throw new Error(`${this.label} task ${taskId} finished but no result URL was found at ${ep.result_paths.join(", ")}.`);
        return urls;
      }
      if (Date.now() > deadline) throw new Error(`${this.label} task ${taskId} still "${state}" after ${this.cfg.task_timeout_minutes ?? 30} min. It may still finish - check the provider before re-running.`);
      await sleep((this.cfg.poll_seconds ?? 10) * 1000);
    }
  }
}
