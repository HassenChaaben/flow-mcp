// Alibaba Cloud (DashScope) as a Provider. The wire format, OSS fallback and polling stay in api-engine.ts, unchanged;
// this adapter puts them behind the shared interface. api-engine is imported lazily because it imports the registry.
import type { Job } from "../queue.js";
import { Provider, type Capabilities, type GenRequest, type Kind, type Profile, type Ready } from "./types.js";

export class DashScopeProvider extends Provider {
  readonly id = "dashscope";
  readonly label = "Alibaba Cloud (DashScope)";
  readonly kinds: Kind[] = ["video", "image"];
  readonly speed = "slow" as const;
  readonly quality = "high" as const;
  readonly capabilities: Capabilities = { first_frame: true, last_frame: true, reference_images: true, text_to_video: false };

  async ready(kind: Kind): Promise<Ready> {
    const m = await import("../api-engine.js");
    const cfg = m.loadConfig();
    if (!cfg.base_url) return { ok: false, reason: "Alibaba: no base_url in ~/.flow-mcp/api-engine.json." };
    if (!m.apiKey()) return { ok: false, reason: "Alibaba: no API key. Save it into ~/.flow-mcp/dashscope-key or set DASHSCOPE_API_KEY (never paste it into a chat)." };
    if (kind === "image" && !cfg.image_model) return { ok: false, reason: 'Alibaba: no "image_model" in api-engine.json.' };
    return { ok: true };
  }

  // Alibaba's model choice (video_model / t2v_model / image_model / model_map) stays in api-engine.ts.
  model(_kind: Kind, _profile: Profile): string | undefined {
    return undefined;
  }

  async generate(job: Job, _req: GenRequest): Promise<string[]> {
    return (await import("../api-engine.js")).runDashscope(job);
  }
}

