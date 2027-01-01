import { Hono } from "hono";
import { ChatThreadDO } from "./do/chat-thread.ts";
import { requireEngineAuth } from "./routes/auth.ts";
import { conversationRoutes } from "./routes/conversations.ts";
import { kbRoutes } from "./routes/kb.ts";
import { tenantRoutes } from "./routes/tenants.ts";
import { usageRoutes } from "./routes/usage.ts";
import { webhookRoutes } from "./routes/webhooks.ts";
import type { Env } from "./types.ts";

const app = new Hono<{ Bindings: Env }>();

app.use("*", async (c, next) => {
  await next();
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  if (c.req.path.startsWith("/v1/")) {
    c.header("Cache-Control", "no-store");
  }
});

app.get("/health", (c) => {
  return c.json({ ok: true, service: "traut", version: "0.1.0" });
});

app.route("/webhooks", webhookRoutes);

app.use("/v1/*", requireEngineAuth);
app.route("/v1/tenants", tenantRoutes);
app.route("/v1/tenants/:tenantId/kb", kbRoutes);
app.route("/v1/tenants/:tenantId/conversations", conversationRoutes);
app.route("/v1/usage", usageRoutes);

app.notFound((c) => {
  return c.json({ error: "Not found" }, 404);
});

app.onError((err, c) => {
  console.error(
    JSON.stringify({
      level: "error",
      method: c.req.method,
      path: c.req.path,
      message: err.message,
    }),
  );
  return c.json({ error: "Internal server error" }, 500);
});

export { ChatThreadDO };
export default app;
