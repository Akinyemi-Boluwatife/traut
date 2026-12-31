import { eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { tenants, type TenantRow } from "./schema.ts";
import type { TenantPublic } from "../types.ts";

export function parseHandoffKeywords(raw: string): string[] {
  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed)) {
      return parsed.filter((item): item is string => typeof item === "string");
    }
    return [];
  } catch {
    return [];
  }
}

export function toPublicTenant(row: TenantRow): TenantPublic {
  return {
    id: row.id,
    name: row.name,
    businessDescription: row.businessDescription,
    systemPrompt: row.systemPrompt,
    aiProvider: row.aiProvider,
    aiModel: row.aiModel,
    debounceMs: row.debounceMs,
    handoffKeywords: parseHandoffKeywords(row.handoffKeywords),
    nonTextFallbackMessage: row.nonTextFallbackMessage,
    whatsappPhoneNumberId: row.whatsappPhoneNumberId,
    hasAccessToken: Boolean(row.whatsappAccessTokenEnc),
    whatsappVerifyToken: row.whatsappVerifyToken,
    hasAppSecret: Boolean(row.whatsappAppSecretEnc),
    isActive: row.isActive,
    monthlyMessageLimit: row.monthlyMessageLimit,
    createdAt: row.createdAt,
    updatedAt: row.updatedAt,
  };
}

export async function getTenantRow(
  db: D1Database,
  tenantId: string,
): Promise<TenantRow | null> {
  const orm = drizzle(db);
  const rows = await orm
    .select()
    .from(tenants)
    .where(eq(tenants.id, tenantId))
    .limit(1);
  return rows[0] ?? null;
}
