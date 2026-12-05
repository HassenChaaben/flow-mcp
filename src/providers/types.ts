// The one interface every video/image provider implements. The queue, the scenes and the tools only ever see this
// class, so a provider is added (or swapped) by writing one subclass or one providers.json entry.
import type { Job } from "../queue.js";

export type Kind = "video" | "image";
export type Profile = "quality" | "fast";

export interface Ready {
  ok: boolean;
  reason?: string;
}

// Provider-neutral request. Reference fields are already resolved to an https URL or an absolute file path.
export interface GenRequest {
  kind: Kind;
  prompt: string;
  model?: string;
  profile: Profile;
  first_frame?: string;
  last_frame?: string;
  reference_images?: string[];
  aspect_ratio?: string;
  duration?: number;
  resolution?: string;
  variants: number;
  output_dir: string;
  file_stem: string;
}

export interface Capabilities {
  first_frame: boolean;
  last_frame: boolean;
  reference_images: boolean;
  text_to_video: boolean;
  max_seconds?: number;
}

export abstract class Provider {
  abstract readonly id: string;
  abstract readonly label: string;
  abstract readonly kinds: Kind[];
  // "slow" providers are fine: nothing here assumes seconds-fast answers. "high" is the quality tier to prefer.
  abstract readonly speed: "fast" | "slow";
  abstract readonly quality: "draft" | "high";
  abstract readonly capabilities: Capabilities;

  // Can this provider run `kind` right now (config + key present)? Never calls a paid endpoint.
  abstract ready(kind: Kind): Promise<Ready>;
  // Makes the files for one scene and returns their paths. Writes progress/notes on `job`.
  abstract generate(job: Job, req: GenRequest): Promise<string[]>;
  // The model id for a profile ("quality" = the slow/high one).
  abstract model(kind: Kind, profile: Profile): string | undefined;
}
