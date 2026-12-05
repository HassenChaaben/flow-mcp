// Two products share this engine and must never be confused with each other:
//   flow         - flow-mcp for flow-film-director (Google Flow, ~/.flow-mcp, port 8787, flow_* tools)
//   prod-studio  - the prod_studio_director tool (Alibaba Cloud API only, ~/.prod_studio_director, port 8797, studio_* tools)
// The profile is fixed at start-up (dist/prod-studio.js sets it); everything that differs reads it from here.
export const PROFILE: "flow" | "prod-studio" = process.env.FLOW_MCP_PROFILE === "prod-studio" ? "prod-studio" : "flow";
export const IS_PROD = PROFILE === "prod-studio";
// Health-check name: a process only ever defers to a sibling of the SAME product.
export const SERVICE = IS_PROD ? "prod-studio" : "flow-mcp";
export const TOOL_PREFIX = IS_PROD ? "studio_" : "flow_";
export const STUDIO_TITLE = IS_PROD ? "Prod Studio" : "Flow Studio";
// Tool names, descriptions and replies are written with flow_*; this maps them to the profile's own names.
export const rename = (text: string): string => (IS_PROD ? text.replace(/\bflow_(?=[a-z])/g, TOOL_PREFIX) : text);
