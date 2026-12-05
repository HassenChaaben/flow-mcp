#!/usr/bin/env node
// prod_studio_director's own server: Alibaba Cloud API engine only, its own home, output folder, port and tool names,
// so it never shares state with flow-mcp (Google Flow). `node dist/prod-studio.js --studio` starts only the panel.
import { homedir } from "node:os";
import { join } from "node:path";

const env = process.env;
env.FLOW_MCP_PROFILE = "prod-studio";
env.FLOW_MCP_HOME = env.PROD_STUDIO_HOME ?? join(homedir(), ".prod_studio_director");
env.FLOW_MCP_OUTPUT = env.PROD_STUDIO_OUTPUT ?? join(homedir(), "prod-studio-out");
env.FLOW_MCP_PORT = env.PROD_STUDIO_PORT ?? "8797";
env.FLOW_MCP_ENGINE = "api";
await import(process.argv.includes("--studio") ? "./studio.js" : "./index.js");
