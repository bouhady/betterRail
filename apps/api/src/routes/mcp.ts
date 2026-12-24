/**
 * mcp.ts — `/mcp`: the Model Context Protocol endpoint (Streamable HTTP), for AI assistants.
 *
 * Open like the rest of the read-only API, and stateless: each POST is answered by a server of its own
 * (mcp/server.ts), so no Durable Object or session is involved. Older clients, which open with
 * `initialize`, are answered the same way.
 */
import { createMcpHandler } from "@modelcontextprotocol/server"
import { Elysia } from "elysia"

import { logNames, logger } from "../logs"
import { createMcpServer } from "../mcp/server"
import { createRateLimiter } from "../utils/rate-limiter"
import { rateLimited } from "./helpers"

const handler = createMcpHandler(createMcpServer, {
  maxRequestBodySize: 64 * 1024,
  onerror: (error) => logger.warn(logNames.mcp.requestFailed, { error }),
})

// A hosted assistant's users can all share its address, hence more than the app's own routes allow
const limiter = createRateLimiter(10 * 60 * 1000, 3000)

export const mcpRoutes = new Elysia().all("/mcp", ({ request }) => handler.fetch(request), {
  // Left unread for the handler, which reads it under its own size limit. Dynamic mode (app.ts) ignores `parse: "none"`.
  parse: () => ({}),
  beforeHandle: rateLimited(limiter),
})
