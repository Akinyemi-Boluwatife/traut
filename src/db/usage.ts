import type { UsageMetrics } from "../types.ts";

export function currentMonthKey(date = new Date()): string {
  const year = date.getUTCFullYear();
  const month = String(date.getUTCMonth() + 1).padStart(2, "0");
  return `${year}-${month}`;
}

export interface UsageIncrement {
  inboundMessages?: number;
  outboundAiMessages?: number;
  outboundHumanMessages?: number;
  handoffs?: number;
  inputTokens?: number;
  outputTokens?: number;
  estimatedCostUsd?: number;
}

export function emptyUsage(month: string): UsageMetrics {
  return {
    month,
    inboundMessages: 0,
    outboundAiMessages: 0,
    outboundHumanMessages: 0,
    handoffs: 0,
    inputTokens: 0,
    outputTokens: 0,
    estimatedCostUsd: 0,
  };
}

export async function incrementUsage(
  db: D1Database,
  tenantId: string,
  delta: UsageIncrement,
  month = currentMonthKey(),
): Promise<void> {
  await db
    .prepare(
      `INSERT INTO usage_monthly (
        tenant_id, month, inbound_messages, outbound_ai_messages,
        outbound_human_messages, handoffs, input_tokens, output_tokens, estimated_cost_usd
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, month) DO UPDATE SET
        inbound_messages = inbound_messages + excluded.inbound_messages,
        outbound_ai_messages = outbound_ai_messages + excluded.outbound_ai_messages,
        outbound_human_messages = outbound_human_messages + excluded.outbound_human_messages,
        handoffs = handoffs + excluded.handoffs,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        estimated_cost_usd = estimated_cost_usd + excluded.estimated_cost_usd`,
    )
    .bind(
      tenantId,
      month,
      delta.inboundMessages ?? 0,
      delta.outboundAiMessages ?? 0,
      delta.outboundHumanMessages ?? 0,
      delta.handoffs ?? 0,
      delta.inputTokens ?? 0,
      delta.outputTokens ?? 0,
      delta.estimatedCostUsd ?? 0,
    )
    .run();
}

export async function getTenantUsage(
  db: D1Database,
  tenantId: string,
  month: string,
): Promise<UsageMetrics> {
  const row = await db
    .prepare(
      `SELECT month, inbound_messages, outbound_ai_messages, outbound_human_messages,
              handoffs, input_tokens, output_tokens, estimated_cost_usd
       FROM usage_monthly
       WHERE tenant_id = ? AND month = ?`,
    )
    .bind(tenantId, month)
    .first<{
      month: string;
      inbound_messages: number;
      outbound_ai_messages: number;
      outbound_human_messages: number;
      handoffs: number;
      input_tokens: number;
      output_tokens: number;
      estimated_cost_usd: number;
    }>();

  if (!row) return emptyUsage(month);
  return {
    month: row.month,
    inboundMessages: row.inbound_messages,
    outboundAiMessages: row.outbound_ai_messages,
    outboundHumanMessages: row.outbound_human_messages,
    handoffs: row.handoffs,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    estimatedCostUsd: row.estimated_cost_usd,
  };
}
