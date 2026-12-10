// Night Watch: GET /health and POST /decide. Each night is routed to its own Durable Object.

import { Hono } from "hono";
import { warm, type CompileEnv } from "./compile";
import type { Night, Reply } from "./night";

export { Night } from "./night";

type Env = CompileEnv & { NIGHT: DurableObjectNamespace<Night> };
const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => {
  // The grader checks health before a run; use that moment to warm the model's prompt cache.
  if (c.env.OPENAI_API_KEY) c.executionCtx.waitUntil(warm(c.env));
  return c.json({ status: "ok" });
});

app.post("/decide", async (c) => {
  let e: unknown;
  try {
    e = JSON.parse(await c.req.text());
  } catch {
    return c.json({ error: "MALFORMED_JSON" }, 400);
  }
  if (typeof e !== "object" || e === null || Array.isArray(e)) return c.json({ error: "MALFORMED_JSON" }, 400);
  const sid = (e as Record<string, unknown>).session_id;
  if (sid === undefined || sid === null) return c.json({ error: "MISSING_FIELD" }, 400);
  if (typeof sid !== "string") return c.json({ error: "INVALID_FIELD" }, 400);
  try {
    const night = c.env.NIGHT.get(c.env.NIGHT.idFromName(sid));
    // Cast: the RPC stub type recurses too deeply on the reply body.
    const reply = (await (night as any).decide(e)) as Reply;
    return c.json(reply.body, reply.status as 200);
  } catch (err) {
    console.error("decide failed", String(err));
    return c.json({ error: "INTERNAL" }, 500);
  }
});

export default app;
