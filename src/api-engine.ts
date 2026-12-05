// Alibaba Cloud API engine: the same flow-mcp tools, but video/image generation goes to a DashScope-compatible
// MaaS endpoint with an API key instead of driving the Google Flow website in Chrome. Everything downstream
// (queue, output folders, assemble, captions, transcribe, the skill's gates and checks) is unchanged.
//
// Config: ~/.flow-mcp/api-engine.json (see loadConfig for fields). Env overrides:
//   FLOW_MCP_ENGINE=api|browser   force the engine either way
//   DASHSCOPE_API_KEY             the key (or put it in ~/.flow-mcp/dashscope-key, mode 600)
//   FLOW_MCP_API_BASE             endpoint base URL
//   FLOW_MCP_VIDEO_MODEL / FLOW_MCP_T2V_MODEL / FLOW_MCP_IMAGE_MODEL
//
// Wire format (the user's own sample):
//   POST {base}/api/v1/services/aigc/video-generation/video-synthesis
//     X-DashScope-Async: enable, Authorization: Bearer <key>
//     {model, input: {prompt, media: [{type: "first_frame", url}]}, parameters: {resolution: "720P", duration: 5}}
//   GET  {base}/api/v1/tasks/{task_id}  -> output.task_status, output.video_url / output.results[].url
//
// Local keyframes reach the API as base64 data URLs by default; "auto" falls back to the DashScope OSS upload
// policy flow when the endpoint refuses inline data. The key is never logged, echoed or put in a URL.

import { copyFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { extname, join } from "node:path";
import { randomUUID } from "node:crypto";
import type { BatchResult, Job } from "./queue.js";
import { extractLastFrame } from "./chain.js";
import { moveToBin } from "./platform.js";
import { characterLook, rememberCharacter } from "./flow.js";
import * as registry from "./providers/registry.js";
import type { GenRequest } from "./providers/types.js";

const HOME_DIR = process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
const OUTPUT_ROOT = process.env.FLOW_MCP_OUTPUT ?? join(homedir(), "flow-mcp-out");
const CONFIG_FILE = join(HOME_DIR, "api-engine.json");
const KEY_FILE = join(HOME_DIR, "dashscope-key");
const CHARACTERS_FILE = join(HOME_DIR, "api-characters.json");
const PROJECTS_FILE = join(HOME_DIR, "api-projects.json");
const CAST_DIR = join(HOME_DIR, "api-cast");

export interface ApiConfig {
  enabled: boolean;
  base_url: string;
  video_model: string;
  t2v_model: string;
  image_model: string;
  video_endpoint: string;
  image_endpoint: string;
  image_messages: boolean;
  media_upload: "auto" | "base64" | "oss";
  resolution: string;
  duration: number;
  poll_seconds: number;
  task_timeout_minutes: number;
  send_reference_images: boolean;
  model_map: Record<string, string>;
  extra_parameters: Record<string, unknown>;
}

const DEFAULTS: ApiConfig = {
  enabled: false,
  base_url: "",
  video_model: "happyhorse-1.1-i2v",
  t2v_model: "",
  image_model: "",
  video_endpoint: "/api/v1/services/aigc/video-generation/video-synthesis",
  image_endpoint: "/api/v1/services/aigc/text2image/image-synthesis",
  image_messages: false,
  media_upload: "auto",
  resolution: "720P",
  duration: 5,
  poll_seconds: 5,
  task_timeout_minutes: 15,
  send_reference_images: true,
  model_map: {},
  extra_parameters: {},
};

export function loadConfig(): ApiConfig {
  let file: Partial<ApiConfig> = {};
  try {
    file = JSON.parse(readFileSync(CONFIG_FILE, "utf8")) as Partial<ApiConfig>;
  } catch {
    /* no config yet */
  }
  const cfg: ApiConfig = { ...DEFAULTS, ...file };
  if (process.env.FLOW_MCP_API_BASE) cfg.base_url = process.env.FLOW_MCP_API_BASE;
  if (process.env.FLOW_MCP_VIDEO_MODEL) cfg.video_model = process.env.FLOW_MCP_VIDEO_MODEL;
  if (process.env.FLOW_MCP_T2V_MODEL) cfg.t2v_model = process.env.FLOW_MCP_T2V_MODEL;
  if (process.env.FLOW_MCP_IMAGE_MODEL) cfg.image_model = process.env.FLOW_MCP_IMAGE_MODEL;
  cfg.base_url = cfg.base_url.replace(/\/+$/, "");
  return cfg;
}

export function enabled(): boolean {
  const env = (process.env.FLOW_MCP_ENGINE ?? "").toLowerCase();
  if (env === "browser" || env === "flow") return false;
  if (env === "api" || env === "alibaba" || env === "dashscope") return true;
  return loadConfig().enabled === true;
}

// Same shape rules as the Gemini key: one unbroken run, no placeholder text. Never printed.
export function apiKey(): string | undefined {
  const key = (process.env.DASHSCOPE_API_KEY ?? (existsSync(KEY_FILE) ? readFileSync(KEY_FILE, "utf8") : "")).trim();
  if (!key || key.length < 20 || /^(YOUR|PASTE|<|\$)/i.test(key) || /_KEY|KEY_HERE|EXAMPLE/i.test(key)) return undefined;
  return key;
}

function requireReady(cfg: ApiConfig): string {
  if (!cfg.base_url) {
    throw new Error(
      `API engine: no base_url. Put your Alibaba MaaS endpoint in ${CONFIG_FILE}, e.g. ` +
        `{"enabled": true, "base_url": "https://ws-xxxx.ap-southeast-1.maas.aliyuncs.com", "video_model": "happyhorse-1.1-i2v"}.`,
    );
  }
  const key = apiKey();
  if (!key) {
    throw new Error(
      `API engine: no API key. Save it yourself into ${KEY_FILE} (one line, the whole key), or set DASHSCOPE_API_KEY. ` +
        `Never paste it into a chat.`,
    );
  }
  return key;
}

interface ApiBody {
  output?: {
    task_id?: string;
    task_status?: string;
    video_url?: string;
    results?: { url?: string; video_url?: string; orig_url?: string }[];
    choices?: { message?: { content?: { image?: string; text?: string }[] } }[];
    message?: string;
    code?: string;
  };
  code?: string;
  message?: string;
  request_id?: string;
}

async function apiFetch(cfg: ApiConfig, key: string, path: string, init?: RequestInit, extraHeaders?: Record<string, string>): Promise<ApiBody> {
  const res = await fetch(`${cfg.base_url}${path}`, {
    ...init,
    headers: { Authorization: `Bearer ${key}`, ...(init?.body ? { "Content-Type": "application/json" } : {}), ...extraHeaders },
    signal: AbortSignal.timeout(120_000),
  });
  const text = await res.text();
  let body: ApiBody = {};
  try {
    body = JSON.parse(text) as ApiBody;
  } catch {
    /* non-JSON error page */
  }
  if (!res.ok) {
    const detail = body.message ?? body.code ?? text.slice(0, 300);
    throw new Error(`Alibaba API ${res.status} on ${path}: ${detail}`);
  }
  return body;
}

// ---------------------------------------------------------------------------
// Media: local files / asset:<Name> -> a URL the API accepts
// ---------------------------------------------------------------------------

const MIME: Record<string, string> = { ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".webp": "image/webp", ".gif": "image/gif", ".bmp": "image/bmp" };

interface MediaRef {
  type: string;
  url: string;
}
interface ResolvedMedia {
  media: MediaRef[];
  usedOss: boolean;
  usedBase64: boolean;
  localPaths: { type: string; path: string }[];
}

function dataUrl(path: string): string {
  const mime = MIME[extname(path).toLowerCase()] ?? "image/png";
  return `data:${mime};base64,${readFileSync(path).toString("base64")}`;
}

// DashScope upload policy: ask the endpoint for a temporary OSS slot, POST the file there, reference it as oss://.
async function uploadOss(cfg: ApiConfig, key: string, path: string, model: string): Promise<string> {
  const policy = (await apiFetch(cfg, key, `/api/v1/uploads?action=getPolicy&model=${encodeURIComponent(model)}`)) as unknown as {
    data?: { upload_host?: string; upload_dir?: string; policy?: string; signature?: string; oss_access_key_id?: string; x_oss_object_acl?: string; x_oss_forbid_overwrite?: string };
  };
  const d = policy.data;
  if (!d?.upload_host || !d.upload_dir || !d.policy || !d.signature || !d.oss_access_key_id) {
    throw new Error("Alibaba API returned no upload policy; this endpoint may not support local-file uploads. Use public https URLs for frames.");
  }
  const name = `${randomUUID().slice(0, 8)}${extname(path).toLowerCase() || ".png"}`;
  const objectKey = `${d.upload_dir}/${name}`;
  const form = new FormData();
  form.append("OSSAccessKeyId", d.oss_access_key_id);
  form.append("policy", d.policy);
  form.append("Signature", d.signature);
  form.append("key", objectKey);
  form.append("x-oss-object-acl", d.x_oss_object_acl ?? "default");
  form.append("x-oss-forbid-overwrite", d.x_oss_forbid_overwrite ?? "true");
  form.append("success_action_status", "200");
  form.append("file", new Blob([new Uint8Array(readFileSync(path))]), name);
  const res = await fetch(d.upload_host, { method: "POST", body: form, signal: AbortSignal.timeout(180_000) });
  if (!res.ok) throw new Error(`OSS upload failed (${res.status}); the frame could not be sent to the API.`);
  return `oss://${objectKey}`;
}

// Resolves one reference (https URL, asset:<Name>, or absolute local path) to a file path or URL.
function resolveRef(ref: string): { url?: string; path?: string } {
  if (/^https?:\/\//i.test(ref)) return { url: ref };
  if (ref.startsWith("asset:")) {
    const name = ref.slice(6).trim();
    const chars = loadCharacters();
    const entry = chars[name.toLowerCase()];
    if (entry?.image && existsSync(entry.image)) return { path: entry.image };
    const found = findAssetFile(name);
    if (found) return { path: found };
    throw new Error(`API engine: asset "${name}" is not a registered character or a known local file. Create it with flow_character first.`);
  }
  if (!existsSync(ref)) throw new Error(`API engine: file not found: ${ref} (paths must be absolute).`);
  return { path: ref };
}

async function resolveMedia(cfg: ApiConfig, key: string, refs: { type: string; ref: string }[], model: string, forceOss = false): Promise<ResolvedMedia> {
  const out: ResolvedMedia = { media: [], usedOss: false, usedBase64: false, localPaths: [] };
  for (const { type, ref } of refs) {
    const r = resolveRef(ref);
    if (r.url) {
      out.media.push({ type, url: r.url });
      continue;
    }
    const path = r.path!;
    out.localPaths.push({ type, path });
    const mode = forceOss ? "oss" : cfg.media_upload;
    if (mode === "oss") {
      out.media.push({ type, url: await uploadOss(cfg, key, path, model) });
      out.usedOss = true;
    } else {
      out.media.push({ type, url: dataUrl(path) });
      out.usedBase64 = true;
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Tasks: submit, poll, download
// ---------------------------------------------------------------------------

async function submitTask(cfg: ApiConfig, key: string, endpoint: string, body: unknown, oss: boolean): Promise<ApiBody> {
  return apiFetch(cfg, key, endpoint, { method: "POST", body: JSON.stringify(body) }, {
    "X-DashScope-Async": "enable",
    ...(oss ? { "X-DashScope-OssResourceResolve": "enable" } : {}),
  });
}

function outputUrls(output: NonNullable<ApiBody["output"]>): string[] {
  const urls: string[] = [];
  if (output.video_url) urls.push(output.video_url);
  for (const r of output.results ?? []) {
    const u = r.url ?? r.video_url ?? r.orig_url;
    if (u) urls.push(u);
  }
  // New-style image models (wan2.5+/2.7): images arrive in output.choices[].message.content[].image.
  for (const ch of output.choices ?? []) {
    for (const item of ch.message?.content ?? []) if (item.image) urls.push(item.image);
  }
  return urls;
}

// A dropped connection or a provider hiccup while WAITING is not a failed generation: the task keeps running (and is
// billed) at the provider. Seen live: three paid clips lost to one "fetch failed". Waiting retries these until the deadline.
export function isTransient(err: unknown): boolean {
  const e = err as { name?: string; message?: string; cause?: { code?: string } };
  const msg = e?.message ?? "";
  return (
    /fetch failed|ECONNRESET|ECONNREFUSED|ETIMEDOUT|ENOTFOUND|EAI_AGAIN|socket hang up|network/i.test(msg) ||
    e?.name === "TimeoutError" ||
    e?.name === "AbortError" ||
    /Alibaba API (429|5\d\d) /.test(msg) ||
    ["ECONNRESET", "ECONNREFUSED", "ETIMEDOUT", "ENOTFOUND", "EAI_AGAIN", "UND_ERR_SOCKET", "UND_ERR_CONNECT_TIMEOUT"].includes(e?.cause?.code ?? "")
  );
}

async function pollTask(cfg: ApiConfig, key: string, taskId: string, job: Job | undefined, label: string): Promise<NonNullable<ApiBody["output"]>> {
  const deadline = Date.now() + cfg.task_timeout_minutes * 60_000;
  let misses = 0;
  for (;;) {
    let body: ApiBody;
    try {
      body = await apiFetch(cfg, key, `/api/v1/tasks/${taskId}`);
      misses = 0;
    } catch (err) {
      if (!isTransient(err) || Date.now() > deadline) throw new Error(`${err instanceof Error ? err.message : String(err)} (task ${taskId} may still finish: flow_retry resumes it without paying again)`);
      misses++;
      if (job) job.progress = `${label}: connection lost, retrying (${misses}) - task ${taskId.slice(0, 8)} keeps running`;
      await new Promise((r) => setTimeout(r, Math.min(30, 2 ** misses) * 1000));
      continue;
    }
    const out = body.output ?? {};
    const status = (out.task_status ?? "").toUpperCase();
    if (job) job.progress = `${label}: ${status || "SUBMITTED"} (task ${taskId.slice(0, 8)})`;
    if (status === "SUCCEEDED") return out;
    if (status === "FAILED" || status === "CANCELED" || status === "CANCELLED" || status === "UNKNOWN") {
      throw new Error(`Alibaba task ${taskId} ${status}: ${out.message ?? out.code ?? "no detail"}`);
    }
    if (Date.now() > deadline) throw new Error(`Alibaba task ${taskId} still ${status || "running"} after ${cfg.task_timeout_minutes} min. It may still finish - check the console before re-running.`);
    await new Promise((r) => setTimeout(r, cfg.poll_seconds * 1000));
  }
}

const EXT_BY_MIME: Record<string, string> = { "video/mp4": ".mp4", "video/webm": ".webm", "image/png": ".png", "image/jpeg": ".jpg", "image/webp": ".webp", "image/gif": ".gif" };

async function downloadUrl(url: string, stem: string): Promise<string> {
  const res = await fetch(url, { signal: AbortSignal.timeout(300_000) });
  if (!res.ok) throw new Error(`Could not download the result (${res.status}). The task finished; the URL may have expired - re-run the scene.`);
  const buf = Buffer.from(await res.arrayBuffer());
  const urlExt = extname(new URL(url).pathname).toLowerCase();
  const mime = (res.headers.get("content-type") ?? "").split(";")[0].trim();
  const ext = [".mp4", ".webm", ".mov", ".png", ".jpg", ".jpeg", ".webp", ".gif"].includes(urlExt) ? urlExt : EXT_BY_MIME[mime] ?? ".mp4";
  const target = `${stem}${ext}`;
  mkdirSync(join(target, ".."), { recursive: true });
  writeFileSync(target, buf);
  return target;
}

// ---------------------------------------------------------------------------
// Model / parameter mapping
// ---------------------------------------------------------------------------

// Flow model labels ("Veo 3.1 - Fast", "Omni 1.1 Flash") mean nothing to the API. An explicit model_map wins;
// a label that already looks like an API model id is used as-is; anything else falls back to the configured model.
function pickModel(cfg: ApiConfig, requested: string | undefined, fallback: string): { model: string; note?: string } {
  if (!requested) return { model: fallback };
  if (cfg.model_map[requested]) return { model: cfg.model_map[requested], note: `model "${requested}" -> ${cfg.model_map[requested]}` };
  if (/^[a-z0-9][a-z0-9._-]*$/.test(requested)) return { model: requested };
  return { model: fallback, note: `Flow model label "${requested}" ignored; API engine uses ${fallback}` };
}

const IMAGE_SIZES: Record<string, string> = { "16:9": "1280*720", "9:16": "720*1280", "1:1": "1024*1024", "4:3": "1024*768", "3:4": "768*1024" };

function videoBody(cfg: ApiConfig, s: Job["params"], model: string, media: MediaRef[]): unknown {
  const duration = s.duration ?? cfg.duration;
  const resolution = s.resolution ? s.resolution.toUpperCase() : cfg.resolution;
  // wan2.1 / wan2.2 models predate the `media` list: they want img_url (i2v) or first_frame_url + last_frame_url (kf2v).
  if (/^wan2\.[12]-/i.test(model)) {
    const url = (t: string) => media.find((m) => m.type === t)?.url;
    const first = url("first_frame");
    const last = url("last_frame");
    const input: Record<string, unknown> = { prompt: s.prompt };
    if (/kf2v/i.test(model)) Object.assign(input, { first_frame_url: first, ...(last ? { last_frame_url: last } : {}) });
    else if (first) input.img_url = first;
    return { model, input, parameters: { resolution, duration, ...cfg.extra_parameters } };
  }
  return {
    model,
    input: { prompt: s.prompt, ...(media.length ? { media } : {}) },
    parameters: { resolution, duration, ...cfg.extra_parameters },
  };
}

// A 4xx that mentions the inline data means this endpoint wants real URLs: retry once through OSS (auto mode).
const INLINE_REFUSED = /base64|data url|data:image|invalid.*url|url.*invalid|media.*invalid|invalid.*media|download.*fail|fetch.*fail/i;

async function submitVideoWithFallback(cfg: ApiConfig, key: string, s: Job["params"], model: string, refs: { type: string; ref: string }[]): Promise<{ taskId?: string; output?: ApiBody["output"]; note?: string }> {
  let resolved = await resolveMedia(cfg, key, refs, model);
  let body = videoBody(cfg, s, model, resolved.media);
  try {
    const out = await submitTask(cfg, key, cfg.video_endpoint, body, resolved.usedOss);
    return { taskId: out.output?.task_id, output: out.output, note: undefined };
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cfg.media_upload === "auto" && resolved.usedBase64 && INLINE_REFUSED.test(msg)) {
      resolved = await resolveMedia(cfg, key, refs, model, true);
      body = videoBody(cfg, s, model, resolved.media);
      const out = await submitTask(cfg, key, cfg.video_endpoint, body, true);
      return { taskId: out.output?.task_id, output: out.output, note: "inline base64 refused; frames uploaded via OSS" };
    }
    // Some i2v models take no reference images at all: drop them once rather than lose the scene.
    if (cfg.send_reference_images && refs.some((r) => r.type === "reference_image") && /4\d\d/.test(msg) && /reference|media|input/i.test(msg)) {
      const slim = refs.filter((r) => r.type !== "reference_image");
      resolved = await resolveMedia(cfg, key, slim, model);
      body = videoBody(cfg, s, model, resolved.media);
      const out = await submitTask(cfg, key, cfg.video_endpoint, body, resolved.usedOss);
      return { taskId: out.output?.task_id, output: out.output, note: "model refused reference images; they were skipped (identity must come from the first frame)" };
    }
    throw err;
  }
}

// ---------------------------------------------------------------------------
// Generation (the queue runner calls these)
// ---------------------------------------------------------------------------

const BILLING_NOTE = "Alibaba API engine: billed to your cloud account, not Flow credits (credits report 0).";

// Routes one scene to the provider chosen for its kind (scene `provider` > env > providers.json > Alibaba). Alibaba keeps
// its own path below; every other provider runs through the shared Provider interface.
export async function runGeneration(job: Job): Promise<string[]> {
  const s = job.params;
  const provider = registry.pick(s.type === "image" ? "image" : "video", s.provider);
  if (provider.id === "dashscope") return runDashscope(job);
  const kind = s.type === "image" ? "image" : "video";
  const ready = await provider.ready(kind);
  if (!ready.ok) throw new Error(ready.reason);
  job.credits = 0;
  job.note = [job.note, `${provider.label}: billed by the provider, not Flow credits (credits report 0).`].filter(Boolean).join(" · ");
  mkdirSync(s.output_dir, { recursive: true });
  const resolve = (ref: string) => {
    const r = resolveRef(ref);
    return r.url ?? r.path!;
  };
  const req: GenRequest = {
    kind,
    prompt: s.prompt,
    model: s.model && /^[a-z0-9][a-z0-9._-]*$/.test(s.model) ? s.model : undefined,
    profile: s.profile ?? "quality",
    first_frame: s.first_frame ? resolve(s.first_frame) : undefined,
    last_frame: s.last_frame ? resolve(s.last_frame) : undefined,
    reference_images: (s.reference_images ?? []).map(resolve),
    aspect_ratio: s.aspect_ratio,
    duration: s.duration,
    resolution: s.resolution,
    variants: s.variants ?? 1,
    output_dir: s.output_dir,
    file_stem: s.file_stem,
  };
  return provider.generate(job, req);
}

export async function runDashscope(job: Job): Promise<string[]> {
  const cfg = loadConfig();
  const key = requireReady(cfg);
  const s = job.params;
  job.credits = 0;
  job.note = [job.note, BILLING_NOTE].filter(Boolean).join(" · ");
  mkdirSync(s.output_dir, { recursive: true });
  if (s.type === "image") return runImageJob(cfg, key, job);
  return runVideoJob(cfg, key, job);
}

async function runVideoJob(cfg: ApiConfig, key: string, job: Job): Promise<string[]> {
  const s = job.params;
  const hasFrames = Boolean(s.first_frame || s.last_frame);
  const fallback = hasFrames ? cfg.video_model : cfg.t2v_model || cfg.video_model;
  if (!hasFrames && !cfg.t2v_model) {
    throw new Error(
      `API engine: this scene has no first_frame and no t2v_model is configured. The skill's pipeline makes a keyframe first ` +
        `(stage1-start-keyframes.json); animate from it, or set t2v_model in ${CONFIG_FILE}.`,
    );
  }
  const { model, note } = pickModel(cfg, s.model, fallback);
  if (note) job.note = [job.note, note].filter(Boolean).join(" · ");
  const refs: { type: string; ref: string }[] = [];
  if (s.first_frame) refs.push({ type: "first_frame", ref: s.first_frame });
  if (s.last_frame) refs.push({ type: "last_frame", ref: s.last_frame });
  if (cfg.send_reference_images) for (const r of s.reference_images ?? []) refs.push({ type: "reference_image", ref: r });
  else if (s.reference_images?.length) job.note = [job.note, `${s.reference_images.length} reference image(s) skipped (send_reference_images=false)`].filter(Boolean).join(" · ");

  const variants = s.variants ?? 1;
  const files: string[] = [];
  for (let v = 0; v < variants; v++) {
    const label = variants > 1 ? `${s.file_stem}-v${v + 1}` : s.file_stem;
    const known = job.api_tasks?.[label];
    const sub = known ? { taskId: known, output: undefined, note: "resumed the task already submitted (no new charge)" } : await submitVideoWithFallback(cfg, key, s, model, refs);
    if (sub.taskId) job.api_tasks = { ...job.api_tasks, [label]: sub.taskId };
    if (sub.note) job.note = [job.note, sub.note].filter(Boolean).join(" · ");
    const output = sub.taskId ? await pollTask(cfg, key, sub.taskId, job, `scene ${s.file_stem}${variants > 1 ? ` v${v + 1}` : ""}`) : sub.output;
    const urls = outputUrls(output ?? {});
    if (!urls.length) throw new Error(`Alibaba task finished but returned no video URL (output: ${JSON.stringify(output ?? {}).slice(0, 300)}).`);
    files.push(await downloadUrl(urls[0], join(s.output_dir, label)));
  }
  job.progress = undefined;
  return files;
}

async function runImageJob(cfg: ApiConfig, key: string, job: Job): Promise<string[]> {
  const s = job.params;
  if (!cfg.image_model) {
    throw new Error(
      `API engine: no image_model configured, so stills/keyframes cannot be generated. Set "image_model" in ${CONFIG_FILE} ` +
        `to a text-to-image model on your endpoint (e.g. a deployed wanx / qwen-image model). Video scenes with a first_frame work without it.`,
    );
  }
  const { model, note } = pickModel(cfg, s.model, cfg.image_model);
  if (note) job.note = [job.note, note].filter(Boolean).join(" · ");
  const size = IMAGE_SIZES[s.aspect_ratio ?? "16:9"] ?? IMAGE_SIZES["16:9"];
  const variants = s.variants ?? 1;
  if (cfg.image_messages) return runImageJobMessages(cfg, key, job, model, size, variants);
  const refs = (s.reference_images ?? []).map((ref) => ({ type: "reference_image", ref }));
  const body = (media: MediaRef[]) => ({
    model,
    input: { prompt: s.prompt, ...(media.length ? { media } : {}) },
    parameters: { size, n: variants, ...cfg.extra_parameters },
  });
  let resolved = await resolveMedia(cfg, key, cfg.send_reference_images ? refs : [], model);
  let out: ApiBody;
  try {
    out = await submitTask(cfg, key, cfg.image_endpoint, body(resolved.media), resolved.usedOss);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cfg.media_upload === "auto" && resolved.usedBase64 && INLINE_REFUSED.test(msg)) {
      resolved = await resolveMedia(cfg, key, cfg.send_reference_images ? refs : [], model, true);
      out = await submitTask(cfg, key, cfg.image_endpoint, body(resolved.media), true);
      job.note = [job.note, "inline base64 refused; images uploaded via OSS"].filter(Boolean).join(" · ");
    } else if (resolved.media.length && /4\d\d/.test(msg) && /reference|media|input/i.test(msg)) {
      resolved = await resolveMedia(cfg, key, [], model);
      out = await submitTask(cfg, key, cfg.image_endpoint, body([]), false);
      job.note = [job.note, "image model refused reference images; they were skipped"].filter(Boolean).join(" · ");
    } else {
      throw err;
    }
  }
  const output = out.output?.task_id ? await pollTask(cfg, key, out.output.task_id, job, `stills ${s.file_stem}`) : out.output;
  const urls = outputUrls(output ?? {});
  if (!urls.length) throw new Error(`Alibaba image task finished but returned no image URL (output: ${JSON.stringify(output ?? {}).slice(0, 300)}).`);
  const files: string[] = [];
  for (const [i, url] of urls.slice(0, variants).entries()) {
    const label = urls.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    files.push(await downloadUrl(url, join(s.output_dir, label)));
  }
  job.progress = undefined;
  return files;
}

// New-style Wan image models (wan2.5+/2.7): async task, input.messages content items; reference images ride along
// as {image} items, which is how a keyframe keeps the character's face from its photo.
async function runImageJobMessages(cfg: ApiConfig, key: string, job: Job, model: string, size: string, variants: number): Promise<string[]> {
  const s = job.params;
  const refs = (s.reference_images ?? []).map((ref) => ({ type: "reference_image", ref }));
  const build = (media: MediaRef[]) => ({
    model,
    input: { messages: [{ role: "user", content: [{ text: s.prompt }, ...media.map((m) => ({ image: m.url }))] }] },
    parameters: { size, n: variants, ...cfg.extra_parameters },
  });
  let resolved = await resolveMedia(cfg, key, cfg.send_reference_images ? refs : [], model);
  let out: ApiBody;
  try {
    out = await submitTask(cfg, key, cfg.image_endpoint, build(resolved.media), resolved.usedOss);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (cfg.media_upload === "auto" && resolved.usedBase64 && INLINE_REFUSED.test(msg)) {
      resolved = await resolveMedia(cfg, key, cfg.send_reference_images ? refs : [], model, true);
      out = await submitTask(cfg, key, cfg.image_endpoint, build(resolved.media), true);
      job.note = [job.note, "inline base64 refused; images uploaded via OSS"].filter(Boolean).join(" · ");
    } else if (resolved.media.length && /4\d\d/.test(msg) && /reference|media|image|content|input/i.test(msg)) {
      out = await submitTask(cfg, key, cfg.image_endpoint, build([]), false);
      job.note = [job.note, "image model refused reference images; the face comes from the prompt text only"].filter(Boolean).join(" · ");
    } else {
      throw err;
    }
  }
  const output = out.output?.task_id ? await pollTask(cfg, key, out.output.task_id, job, `stills ${s.file_stem}`) : out.output;
  const urls = outputUrls(output ?? {});
  if (!urls.length) throw new Error(`Alibaba image task finished but returned no image URL (output: ${JSON.stringify(output ?? {}).slice(0, 300)}).`);
  const files: string[] = [];
  for (const [i, url] of urls.slice(0, variants).entries()) {
    const label = urls.length > 1 ? `${s.file_stem}-v${i + 1}` : s.file_stem;
    files.push(await downloadUrl(url, join(s.output_dir, label)));
  }
  job.progress = undefined;
  return files;
}

export async function runParallel(all: Job[]): Promise<Map<string, BatchResult>> {
  // Jobs for another provider run side by side through the shared interface; Alibaba jobs keep the batch path below.
  const other = all.filter((j) => registry.pick(j.params.type === "image" ? "image" : "video", j.params.provider).id !== "dashscope");
  const jobs = all.filter((j) => !other.includes(j));
  const otherDone = Promise.all(
    other.map(async (j): Promise<[string, BatchResult]> => {
      try {
        const files = await runGeneration(j);
        return [j.id, { files, credits: 0, note: j.note }];
      } catch (err) {
        return [j.id, { error: err instanceof Error ? err.message : String(err), credits: 0, note: j.note }];
      }
    }),
  );
  const results = await runAlibabaBatch(jobs);
  for (const [id, r] of await otherDone) results.set(id, r);
  return results;
}

async function runAlibabaBatch(jobs: Job[]): Promise<Map<string, BatchResult>> {
  if (!jobs.length) return new Map();
  const cfg = loadConfig();
  const key = requireReady(cfg);
  const results = new Map<string, BatchResult>();
  interface Pending {
    job: Job;
    model: string;
    refs: { type: string; ref: string }[];
    tasks: { taskId?: string; output?: ApiBody["output"]; variant: number }[];
    files: string[];
    notes: string[];
  }
  const pending: Pending[] = [];
  // Submit everything first (the API has no "unusual activity" pacing), then poll together.
  for (const job of jobs) {
    const s = job.params;
    job.credits = 0;
    const p: Pending = { job, model: "", refs: [], tasks: [], files: [], notes: [BILLING_NOTE] };
    pending.push(p);
    try {
      if (s.type === "image") {
        // Image batches go through the single-job path; still parallel at the API level via n variants.
        p.files = await runImageJob(cfg, key, job);
        continue;
      }
      const hasFrames = Boolean(s.first_frame || s.last_frame);
      const fallback = hasFrames ? cfg.video_model : cfg.t2v_model || cfg.video_model;
      if (!hasFrames && !cfg.t2v_model) throw new Error(`API engine: scene ${s.file_stem} has no first_frame and no t2v_model is configured.`);
      const picked = pickModel(cfg, s.model, fallback);
      p.model = picked.model;
      if (picked.note) p.notes.push(picked.note);
      if (s.first_frame) p.refs.push({ type: "first_frame", ref: s.first_frame });
      if (s.last_frame) p.refs.push({ type: "last_frame", ref: s.last_frame });
      if (cfg.send_reference_images) for (const r of s.reference_images ?? []) p.refs.push({ type: "reference_image", ref: r });
      const variants = s.variants ?? 1;
      for (let v = 0; v < variants; v++) {
        const sub = await submitVideoWithFallback(cfg, key, s, p.model, p.refs);
        if (sub.note) p.notes.push(sub.note);
        p.tasks.push({ taskId: sub.taskId, output: sub.output, variant: v });
        await new Promise((r) => setTimeout(r, 1000));
      }
    } catch (err) {
      results.set(job.id, { error: err instanceof Error ? err.message : String(err), credits: 0, note: p.notes.join(" · ") });
      pending.splice(pending.indexOf(p), 1);
    }
  }
  // Poll until every submitted task is done, then download.
  const active = pending.filter((p) => p.tasks.length);
  while (active.length) {
    for (const p of [...active]) {
      const t = p.tasks[0];
      try {
        const output = t.taskId ? await pollTask(cfg, key, t.taskId, p.job, `scene ${p.job.params.file_stem}`) : t.output;
        const urls = outputUrls(output ?? {});
        if (!urls.length) throw new Error("Alibaba task finished but returned no video URL.");
        const variants = p.job.params.variants ?? 1;
        const label = variants > 1 ? `${p.job.params.file_stem}-v${t.variant + 1}` : p.job.params.file_stem;
        mkdirSync(p.job.params.output_dir, { recursive: true });
        p.files.push(await downloadUrl(urls[0], join(p.job.params.output_dir, label)));
        p.tasks.shift();
        if (!p.tasks.length) {
          p.job.progress = undefined;
          results.set(p.job.id, { files: p.files, credits: 0, note: p.notes.join(" · ") });
          active.splice(active.indexOf(p), 1);
        }
      } catch (err) {
        results.set(p.job.id, { error: err instanceof Error ? err.message : String(err), credits: 0, note: p.notes.join(" · ") });
        active.splice(active.indexOf(p), 1);
      }
    }
  }
  for (const p of pending) if (!results.has(p.job.id)) results.set(p.job.id, { files: p.files, credits: 0, note: p.notes.join(" · ") });
  return results;
}

// ---------------------------------------------------------------------------
// Continue / edit / agent batch
// ---------------------------------------------------------------------------

export async function runContinue(job: Job): Promise<string[]> {
  const s = job.params;
  const source = findAssetFile(s.continue_from!);
  if (!source) throw new Error(`API engine: cannot find "${s.continue_from}" among the local outputs. Use the project/file name from flow_assets.`);
  if (s.continue_mode === "likeness") {
    const chars = loadCharacters();
    const refs = (s.attach ?? []).map((n) => chars[n.toLowerCase()]?.image).filter((p): p is string => Boolean(p && existsSync(p)));
    job.params = { ...s, first_frame: undefined, reference_images: refs.length ? refs : undefined, continue_from: undefined };
    if (!refs.length) job.note = [job.note, "likeness mode: no attached character portraits found locally; running from prompt only"].filter(Boolean).join(" · ");
  } else {
    const frame = await extractLastFrame(source);
    job.params = { ...s, first_frame: frame, continue_from: undefined };
    if (s.attach?.length) job.note = [job.note, "exact mode animates the real last frame; attached characters are ignored (the frame carries the likeness)"].filter(Boolean).join(" · ");
  }
  return runGeneration(job);
}

export async function runEdit(_job: Job): Promise<string[]> {
  throw new Error(
    "flow_edit (in-place video editing) is a Flow-website feature and is not available in API engine mode. " +
      "Use the skill's local edits (edit_video.py: cut, speed, text, blur, zoom, color, audio) or regenerate the scene " +
      "from its keyframe with a changed prompt (build_prompts.py --only <id>).",
  );
}

export async function runAgentBatch(job: Job): Promise<string[]> {
  const cfg = loadConfig();
  const key = requireReady(cfg);
  if (!cfg.image_model) throw new Error(`API engine: agent batches make images; set "image_model" in ${CONFIG_FILE} first.`);
  const s = job.params;
  const scenes = s.agent_scenes ?? [];
  const base = Number(s.file_stem.match(/\d+/)?.[0] ?? 1);
  const numbers = s.agent_numbers ?? scenes.map((_, i) => base + i);
  mkdirSync(s.output_dir, { recursive: true });
  const files: string[] = [];
  const failed: number[] = [];
  for (const [i, text] of scenes.entries()) {
    const sceneJob: Job = {
      ...job,
      params: {
        ...s,
        prompt: text,
        type: "image",
        variants: 1,
        reference_images: (s.agent_refs ?? []).map((r) => r.image),
        agent_scenes: undefined,
        file_stem: `scene-${String(numbers[i]).padStart(2, "0")}`,
      },
    };
    try {
      files.push(...(await runImageJob(cfg, key, sceneJob)));
    } catch {
      try {
        files.push(...(await runImageJob(cfg, key, sceneJob)));
      } catch {
        failed.push(numbers[i]);
      }
    }
  }
  job.credits = 0;
  job.note = [job.note, BILLING_NOTE].filter(Boolean).join(" · ");
  if (failed.length) job.failed_scenes = failed;
  if (!files.length) throw new Error("Agent batch finished without creating any image (API engine).");
  return files;
}

// ---------------------------------------------------------------------------
// Characters, projects, assets - all local registries in API mode
// ---------------------------------------------------------------------------

interface CharacterEntry {
  name: string;
  image: string;
  voice?: string;
  personality?: string;
  created: string;
}

function loadCharacters(): Record<string, CharacterEntry> {
  try {
    return JSON.parse(readFileSync(CHARACTERS_FILE, "utf8")) as Record<string, CharacterEntry>;
  } catch {
    return {};
  }
}

function saveCharacters(all: Record<string, CharacterEntry>): void {
  mkdirSync(HOME_DIR, { recursive: true });
  writeFileSync(CHARACTERS_FILE, JSON.stringify(all, null, 2));
}

export async function createCharacter(c: { name: string; image?: string; describe?: string; aspect_ratio?: string; personality?: string; voice?: string }): Promise<{ name: string; url: string; portrait?: string }> {
  const cfg = loadConfig();
  let imagePath: string | undefined;
  if (c.image) {
    const r = resolveRef(c.image);
    imagePath = r.path ?? undefined;
    if (r.url) {
      // A public URL: fetch it once so the character is a stable local file.
      mkdirSync(CAST_DIR, { recursive: true });
      imagePath = await downloadUrl(r.url, join(CAST_DIR, c.name.replace(/[^\w.-]+/g, "_")));
    }
  } else if (c.describe) {
    if (!cfg.image_model) throw new Error(`API engine: drawing a portrait from a description needs "image_model" in ${CONFIG_FILE}. Pass an image instead.`);
    const key = requireReady(cfg);
    mkdirSync(CAST_DIR, { recursive: true });
    const portraitJob = {
      id: "char",
      status: "running",
      files: [],
      attempts: 1,
      createdAt: "",
      params: { prompt: c.describe, type: "image", max_credits: 0, aspect_ratio: (c.aspect_ratio ?? "3:4") as "3:4", output_dir: CAST_DIR, file_stem: c.name.replace(/[^\w.-]+/g, "_") },
    } as unknown as Job;
    const made = await runImageJob(cfg, key, portraitJob);
    imagePath = made[0];
  }
  if (!imagePath || !existsSync(imagePath)) throw new Error("API engine: no portrait image for the character.");
  // Keep a stable copy: the original photo may move or be cleaned again later.
  mkdirSync(CAST_DIR, { recursive: true });
  const ext = extname(imagePath).toLowerCase() || ".png";
  const stable = join(CAST_DIR, `${c.name.replace(/[^\w.-]+/g, "_")}${ext}`);
  if (imagePath !== stable) copyFileSync(imagePath, stable);
  const all = loadCharacters();
  all[c.name.toLowerCase()] = { name: c.name, image: stable, voice: c.voice, personality: c.personality, created: new Date().toISOString() };
  saveCharacters(all);
  return { name: c.name, url: `local:${stable}`, portrait: stable };
}

export async function editCharacter(name: string, change?: string, _job?: Job, renameTo?: string): Promise<{ name: string; portrait?: string; note?: string }> {
  const all = loadCharacters();
  const entry = all[name.toLowerCase()];
  if (!entry) throw new Error(`API engine: no character "${name}". Create it with flow_character first.`);
  if (renameTo) {
    delete all[name.toLowerCase()];
    entry.name = renameTo;
    all[renameTo.toLowerCase()] = entry;
    saveCharacters(all);
    return { name: renameTo, portrait: entry.image, note: "renamed locally; scenes now use asset:" + renameTo };
  }
  if (change) {
    const cfg = loadConfig();
    if (!cfg.image_model) {
      throw new Error(
        "API engine: redrawing a portrait needs an image_model. Update the look text only (character_edit with look=), " +
          "or create a new character from a new picture.",
      );
    }
    const key = requireReady(cfg);
    const look = characterLook(name) ?? "";
    const portraitJob = {
      id: "char-edit",
      status: "running",
      files: [],
      attempts: 1,
      createdAt: "",
      params: { prompt: `${look} Change: ${change}. Keep everything else exactly the same.`, type: "image", max_credits: 0, aspect_ratio: "3:4" as const, reference_images: [entry.image], output_dir: CAST_DIR, file_stem: `${entry.name.replace(/[^\w.-]+/g, "_")}-edit` },
    } as unknown as Job;
    const made = await runImageJob(cfg, key, portraitJob);
    entry.image = made[0];
    saveCharacters(all);
    return { name, portrait: entry.image, note: "portrait redrawn by the image model" };
  }
  return { name, portrait: entry.image };
}

export async function listCharacters(): Promise<string[]> {
  return Object.values(loadCharacters()).map((c) => c.name);
}

interface ProjectEntry {
  id: string;
  name: string;
  created: string;
}

function loadProjects(): ProjectEntry[] {
  try {
    return JSON.parse(readFileSync(PROJECTS_FILE, "utf8")) as ProjectEntry[];
  } catch {
    return [];
  }
}

export async function openOrCreateProject(name: string, projectId?: string): Promise<{ project_id: string; url: string; created: boolean; renamed: boolean; note?: string }> {
  const cfg = loadConfig();
  const all = loadProjects();
  let entry = projectId ? all.find((p) => p.id === projectId) : undefined;
  if (!entry) entry = all.find((p) => p.name === name);
  const created = !entry;
  if (!entry) {
    entry = { id: randomUUID(), name, created: new Date().toISOString() };
    all.push(entry);
    mkdirSync(HOME_DIR, { recursive: true });
    writeFileSync(PROJECTS_FILE, JSON.stringify(all, null, 2));
  }
  return {
    project_id: entry.id,
    url: cfg.base_url || "local",
    created,
    renamed: false,
    note: "API engine: a project is a local folder under flow-mcp-out; no website project is opened.",
  };
}

export interface ApiAsset {
  name: string;
  kind: "image" | "video" | "scene";
  id?: string;
}

const MEDIA_EXT = /\.(mp4|webm|mov|jpe?g|png|webp|gif)$/i;

// In API mode the "grid" is the local output tree: every generated file, newest first.
export async function listAssets(): Promise<ApiAsset[]> {
  if (!existsSync(OUTPUT_ROOT)) return [];
  const out: { asset: ApiAsset; mtime: number }[] = [];
  for (const d of readdirSync(OUTPUT_ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = join(OUTPUT_ROOT, d.name);
    for (const f of readdirSync(dir)) {
      if (!MEDIA_EXT.test(f) || f.endsWith("-lastframe.jpg")) continue;
      const path = join(dir, f);
      out.push({
        asset: { name: `${d.name}/${f.replace(MEDIA_EXT, "")}`, kind: /\.(mp4|webm|mov)$/i.test(f) ? "video" : "image", id: path },
        mtime: statSync(path).mtimeMs,
      });
    }
  }
  return out.sort((a, b) => b.mtime - a.mtime).map((o) => o.asset);
}

// Accepts "project/name", a bare file name, or a title prefix - the same forgiving lookup the website path uses.
export function findAssetFile(name: string): string | undefined {
  if (existsSync(name) && statSync(name).isFile()) return name;
  const needle = name.toLowerCase();
  let best: { path: string; mtime: number } | undefined;
  if (!existsSync(OUTPUT_ROOT)) return undefined;
  for (const d of readdirSync(OUTPUT_ROOT, { withFileTypes: true })) {
    if (!d.isDirectory()) continue;
    const dir = join(OUTPUT_ROOT, d.name);
    for (const f of readdirSync(dir)) {
      if (!MEDIA_EXT.test(f)) continue;
      const full = `${d.name}/${f.replace(MEDIA_EXT, "")}`.toLowerCase();
      const bare = f.replace(MEDIA_EXT, "").toLowerCase();
      if (full === needle || bare === needle || full.startsWith(needle) || bare.startsWith(needle)) {
        const path = join(dir, f);
        const mtime = statSync(path).mtimeMs;
        if (!best || mtime > best.mtime) best = { path, mtime };
      }
    }
  }
  return best?.path;
}

export async function downloadAsset(name: string, targetStem: string, _quality: "original" | "upscaled"): Promise<string[]> {
  const path = findAssetFile(name);
  if (!path) throw new Error(`API engine: no local asset called "${name}". Run flow_assets to list what exists.`);
  const target = `${targetStem}${extname(path).toLowerCase()}`;
  mkdirSync(join(target, ".."), { recursive: true });
  copyFileSync(path, target);
  return [target];
}

export async function trashAsset(name: string): Promise<{ trashed: string }> {
  const path = findAssetFile(name);
  if (!path) throw new Error(`API engine: no local asset called "${name}".`);
  moveToBin(path);
  return { trashed: name };
}

// ---------------------------------------------------------------------------
// Status
// ---------------------------------------------------------------------------

export async function state(_detailed = false): Promise<{ providers?: { video: string; image: string }; url: string; signedIn: boolean; inProject: boolean; plan?: string; credits_remaining?: number; composer?: string; hint?: string; engine: string }> {
  const cfg = loadConfig();
  const key = apiKey();
  return {
    url: cfg.base_url || "(no base_url configured)",
    signedIn: Boolean(key),
    inProject: true,
    providers: { video: registry.activeId("video"), image: registry.activeId("image") },
    plan: `Alibaba Cloud API engine - video: ${cfg.video_model || "(none)"}${cfg.t2v_model ? `, t2v: ${cfg.t2v_model}` : ""}${cfg.image_model ? `, image: ${cfg.image_model}` : ", image: (none)"}`,
    composer: cfg.video_model,
    engine: "api",
    hint: !cfg.base_url
      ? `Set base_url in ${CONFIG_FILE} to your Alibaba MaaS endpoint.`
      : !key
        ? `No API key. Save it into ${KEY_FILE} or set DASHSCOPE_API_KEY (never paste it into a chat).`
        : undefined,
  };
}