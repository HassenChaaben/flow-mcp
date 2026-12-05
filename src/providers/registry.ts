// Which provider makes the next video or image. providers.json is re-read on every call, so switching needs no restart.
// Order: scene `provider` > env FLOW_MCP_VIDEO_PROVIDER / FLOW_MCP_IMAGE_PROVIDER > providers.json "active" > dashscope.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { DashScopeProvider } from "./dashscope.js";
import { HttpTaskProvider, type HttpProviderConfig } from "./generic.js";
import { YirProvider } from "./yir.js";
import { Provider, type Kind, type Ready } from "./types.js";

interface ProvidersFile {
  active?: Partial<Record<Kind, string>>;
  providers?: Record<string, HttpProviderConfig>;
}

const dir = () => process.env.FLOW_MCP_HOME ?? join(homedir(), ".flow-mcp");
const file = () => join(dir(), "providers.json");

function load(): ProvidersFile {
  try {
    return JSON.parse(readFileSync(file(), "utf8")) as ProvidersFile;
  } catch {
    return {};
  }
}

const dashscope = new DashScopeProvider();

function build(id: string, f: ProvidersFile): Provider | undefined {
  if (id === "dashscope") return dashscope;
  const cfg = f.providers?.[id];
  if (id === "yir") return new YirProvider(cfg);
  if (!cfg) return undefined;
  return new HttpTaskProvider(id, cfg);
}

export function ids(f: ProvidersFile = load()): string[] {
  return [...new Set(["dashscope", "yir", ...Object.keys(f.providers ?? {})])];
}

export function get(id: string): Provider {
  const p = build(id, load());
  if (!p) throw new Error(`Unknown provider "${id}". Known: ${ids().join(", ")}.`);
  return p;
}

export function activeId(kind: Kind, override?: string): string {
  if (override) return override;
  const env = process.env[kind === "video" ? "FLOW_MCP_VIDEO_PROVIDER" : "FLOW_MCP_IMAGE_PROVIDER"];
  return env || load().active?.[kind] || "dashscope";
}

export function pick(kind: Kind, override?: string): Provider {
  const p = get(activeId(kind, override));
  if (!p.kinds.includes(kind)) throw new Error(`Provider "${p.id}" does not make ${kind}s.`);
  return p;
}

export async function setActive(kind: Kind, id: string): Promise<void> {
  get(id); // throws on an unknown id
  const f = load();
  f.active = { ...f.active, [kind]: id };
  mkdirSync(dir(), { recursive: true });
  writeFileSync(file(), JSON.stringify(f, null, 2), "utf8");
}

export async function list() {
  return ids().map((id) => get(id));
}

// Safe to show: ids, labels and readiness reasons only. Keys are never read into this output.
export async function describe() {
  const f = load();
  const out = [];
  for (const p of await list()) {
    const [video, image]: Ready[] = await Promise.all([p.kinds.includes("video") ? p.ready("video") : { ok: false, reason: "no video" }, p.kinds.includes("image") ? p.ready("image") : { ok: false, reason: "no image" }]);
    out.push({ id: p.id, label: p.label, speed: p.speed, quality: p.quality, video, image });
  }
  return { active: { video: activeId("video"), image: activeId("image") }, config_file: existsSync(file()) ? file() : `${file()} (not created yet)`, providers: out, note: f.providers ? undefined : "Alibaba is the default; add others in providers.json." };
}
