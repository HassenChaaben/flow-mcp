# Providers (video and image)

Every provider implements one class, `Provider` (`src/providers/types.ts`). The queue and the tools only see that class,
so you can change the video or image provider at any time, even between two scenes.

## Alibaba Cloud (predefined, `dashscope`)
Your keys: save the key yourself in `~/.flow-mcp/dashscope-key` (or set `DASHSCOPE_API_KEY`), never in a chat. Endpoint
and models live in `~/.flow-mcp/api-engine.json` (`enabled: true`, `base_url`, `video_model`, `t2v_model`, `image_model`).
Nothing changed for existing setups. Details: `API-ENGINE.md` in the skill repo.

## Yir (predefined, `yir`)
Predefined and selectable, but its API is not known to this tool yet, so there are NO guessed endpoints. It reports
"not configured" and sends nothing until `providers.json` has its wire format (see the generic format below) and the key
is in `~/.flow-mcp/yir-key` or `YIR_API_KEY`.

## Switching
- `flow_provider` `{action: "list"}` shows providers and readiness; `{action: "set", kind: "video", id: "yir"}` switches
  (next scene, no restart); `{action: "test", id}` is a free readiness check.
- Per scene: `provider: "<id>"`, `profile: "quality" | "fast"` (quality = the provider's slow, high-quality model).
- Order: scene `provider` > env `FLOW_MCP_VIDEO_PROVIDER` / `FLOW_MCP_IMAGE_PROVIDER` > `providers.json` `active` > `dashscope`.

## Adding any provider (no code)
`~/.flow-mcp/providers.json`:
```json
{ "active": { "video": "dashscope", "image": "dashscope" },
  "providers": { "myprov": {
    "label": "My provider", "base_url": "https://api.example.com", "key_env": "MYPROV_KEY",
    "auth_header": "x-api-key", "auth_prefix": "", "speed": "slow", "quality": "high",
    "models": { "fast": "m-fast", "high": "m-high" }, "poll_seconds": 10, "task_timeout_minutes": 30,
    "video": { "submit_path": "/v2/jobs",
      "body": { "model": "{{model}}", "text": "{{prompt}}", "seconds": "{{duration}}", "start": "{{first_frame}}" },
      "task_id_path": "data.id", "poll_path": "/v2/jobs/{{task_id}}", "status_path": "data.state",
      "done_values": ["finished"], "failed_values": ["error"],
      "result_paths": ["data.outputs[0].url"], "error_path": "data.reason", "progress_path": "data.pct" } } } }
```
Template names: `prompt model duration resolution aspect_ratio variants first_frame last_frame reference_images`. A name that
has no value drops its key. Keys stay in env vars or key files, never in this file. For anything this format cannot
express, subclass `Provider` (see `src/providers/dashscope.ts`) and register it in `registry.ts`.
