// Yir (yir.ai), predefined beside Alibaba. Its API could not be verified when this was written, so there are NO guessed
// endpoints: the wire format (base_url, auth, body, poll and result paths) comes from providers.json. Until it is filled
// in, ready() says "not configured" and nothing is ever sent.
import { HttpTaskProvider, type HttpProviderConfig } from "./generic.js";

export class YirProvider extends HttpTaskProvider {
  constructor(cfg: HttpProviderConfig = {}) {
    super("yir", { label: "Yir", speed: "slow", quality: "high", key_env: "YIR_API_KEY", key_file: "yir-key", kinds: ["video", "image"], ...cfg });
  }
}
