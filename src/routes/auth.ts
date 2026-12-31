import type { MiddlewareHandler } from "hono";
import { timingSafeEqualString } from "../crypto/secrets.ts";
import type { Env } from "../types.ts";

export const requireEngineAuth: MiddlewareHandler<{ Bindings: Env }> = async (
  c,
  next,
) => {
  const expectedKey = c.env.ENGINE_API_KEY;
  if (!expectedKey) {
    return c.json({ error: "Engine authentication is not configured" }, 500);
  }

  const header = c.req.header("Authorization") ?? "";
  if (!header.startsWith("Bearer ")) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const token = header.slice("Bearer ".length).trim();
  if (!token) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  const valid = await timingSafeEqualString(token, expectedKey);
  if (!valid) {
    return c.json({ error: "Unauthorized" }, 401);
  }

  await next();
};
