#!/usr/bin/env node
// Standalone Studio: runs the panel without Claude. If Claude's MCP process already serves it, just opens that.
import { LocalCore } from "./core.js";
import { PORT, startServer } from "./server.js";
import { openUrl } from "./platform.js";
import { STUDIO_TITLE } from "./profile.js";

const role = await startServer(new LocalCore());
const url = `http://127.0.0.1:${PORT}`;
if (role === "none") {
  console.error(`Port ${PORT} is used by another program. Set FLOW_MCP_PORT to a free port.`);
  process.exit(1);
}
console.log(role === "owner" ? `${STUDIO_TITLE} running at ${url} (Ctrl+C to stop)` : `${STUDIO_TITLE} is already served at ${url}`);
if (!process.env.FLOW_MCP_NO_OPEN && !process.env.PROD_STUDIO_NO_OPEN) openUrl(url);
if (role === "client") process.exit(0);
