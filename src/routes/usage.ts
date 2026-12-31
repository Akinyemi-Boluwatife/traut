import { asc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { tenants, usageMonthly } from "../db/schema.ts";
import { emptyUsage } from "../db/usage.ts";
import { resolveMonth } from "../schemas.ts";
import type { Env, UsageMetrics } from "../types.ts";

export const usageRoutes = new Hono<{ Bindings: Env }>();

usageRoutes.get("/summary", async (c) => {
  const month = resolveMonth(c.req.query("month"));
  if (!month) {
    return c.json({ error: "Invalid month format; expected YYYY-MM" }, 400);
  }

  const orm = drizzle(c.env.DB);
  const [tenantRows, usageRows] = await Promise.all([
    orm.select().from(tenants).orderBy(asc(tenants.name)),
    orm.select().from(usageMonthly).where(eq(usageMonthly.month, month)),
  ]);

  const usageByTenant = new Map<string, UsageMetrics>();
  for (const row of usageRows) {
    usageByTenant.set(row.tenantId, {
      month: row.month,
      inboundMessages: row.inboundMessages,
      outboundAiMessages: row.outboundAiMessages,
      outboundHumanMessages: row.outboundHumanMessages,
      handoffs: row.handoffs,
      inputTokens: row.inputTokens,
      outputTokens: row.outputTokens,
      estimatedCostUsd: row.estimatedCostUsd,
    });
  }

  const totals = emptyUsage(month);
  const byTenant = tenantRows.map((tenant) => {
    const usage = usageByTenant.get(tenant.id) ?? emptyUsage(month);
    totals.inboundMessages += usage.inboundMessages;
    totals.outboundAiMessages += usage.outboundAiMessages;
    totals.outboundHumanMessages += usage.outboundHumanMessages;
    totals.handoffs += usage.handoffs;
    totals.inputTokens += usage.inputTokens;
    totals.outputTokens += usage.outputTokens;
    totals.estimatedCostUsd = Number(
      (totals.estimatedCostUsd + usage.estimatedCostUsd).toFixed(6),
    );
    return {
      tenantId: tenant.id,
      tenantName: tenant.name,
      isActive: tenant.isActive,
      monthlyMessageLimit: tenant.monthlyMessageLimit,
      ...usage,
    };
  });

  return c.json({ month, totals, byTenant });
});
