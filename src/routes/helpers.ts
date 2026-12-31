import type { Context } from "hono";
import type { z } from "zod";
import { getTenantRow } from "../db/tenant-repo.ts";
import type { TenantRow } from "../db/schema.ts";
import type { Env } from "../types.ts";

export type AppContext = Context<{ Bindings: Env }>;

export function threadStub(env: Env, tenantId: string, customerPhone: string) {
  return env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);
}

export async function parseJsonBody<T>(
  c: AppContext,
  schema: z.ZodType<T>,
): Promise<{ ok: true; data: T } | { ok: false; response: Response }> {
  const parsed = schema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return {
      ok: false,
      response: c.json(
        { error: "Validation failed", details: parsed.error.flatten() },
        400,
      ),
    };
  }
  return { ok: true, data: parsed.data };
}

export async function loadTenantOr404(
  c: AppContext,
  tenantId: string,
): Promise<{ ok: true; tenant: TenantRow } | { ok: false; response: Response }> {
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return {
      ok: false,
      response: c.json({ error: "Tenant not found" }, 404),
    };
  }
  return { ok: true, tenant };
}
