import { generateText, type ModelMessage } from "ai";
import { desc, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { createWhatsAppAdapter } from "../adapters/whatsapp/cloud-api.ts";
import {
  buildSystemPrompt,
  findMatchedHandoffKeyword,
  HANDOFF_REPLY_DEFAULT,
} from "../agent/prompt.ts";
import { createLanguageModel, estimateCostUsd } from "../ai/provider.ts";
import { decryptSecret, encryptSecret } from "../crypto/secrets.ts";
import { tenants } from "../db/schema.ts";
import { getTenantRow, parseHandoffKeywords, toPublicTenant } from "../db/tenant-repo.ts";
import { getTenantUsage } from "../db/usage.ts";
import { D1KnowledgeRetriever } from "../kb/retriever.ts";
import {
  createTenantSchema,
  resolveMonth,
  simulateSchema,
  updateTenantSchema,
} from "../schemas.ts";
import type { Env } from "../types.ts";
import { loadTenantOr404, parseJsonBody } from "./helpers.ts";

export const tenantRoutes = new Hono<{ Bindings: Env }>();

tenantRoutes.post("/", async (c) => {
  const body = await parseJsonBody(c, createTenantSchema);
  if (!body.ok) return body.response;
  const input = body.data;

  const id = input.id ?? crypto.randomUUID();
  const existing = await getTenantRow(c.env.DB, id);
  if (existing) {
    return c.json({ error: "Tenant ID already exists" }, 409);
  }

  const now = new Date().toISOString();
  const [whatsappAccessTokenEnc, whatsappAppSecretEnc] = await Promise.all([
    input.whatsappAccessToken
      ? encryptSecret(input.whatsappAccessToken, c.env.ENCRYPTION_KEY)
      : Promise.resolve(null),
    input.whatsappAppSecret
      ? encryptSecret(input.whatsappAppSecret, c.env.ENCRYPTION_KEY)
      : Promise.resolve(null),
  ]);

  const orm = drizzle(c.env.DB);
  await orm.insert(tenants).values({
    id,
    name: input.name,
    businessDescription: input.businessDescription ?? null,
    systemPrompt: input.systemPrompt ?? null,
    aiProvider: input.aiProvider,
    aiModel: input.aiModel,
    debounceMs: input.debounceMs,
    handoffKeywords: JSON.stringify(input.handoffKeywords),
    nonTextFallbackMessage: input.nonTextFallbackMessage,
    whatsappPhoneNumberId: input.whatsappPhoneNumberId ?? null,
    whatsappAccessTokenEnc,
    whatsappVerifyToken: input.whatsappVerifyToken,
    whatsappAppSecretEnc,
    isActive: input.isActive,
    monthlyMessageLimit: input.monthlyMessageLimit,
    createdAt: now,
    updatedAt: now,
  });

  const created = await getTenantRow(c.env.DB, id);
  return c.json(toPublicTenant(created!), 201);
});

tenantRoutes.get("/", async (c) => {
  const orm = drizzle(c.env.DB);
  const rows = await orm.select().from(tenants).orderBy(desc(tenants.createdAt));
  return c.json({ tenants: rows.map(toPublicTenant) });
});

tenantRoutes.get("/:tenantId", async (c) => {
  const loaded = await loadTenantOr404(c, c.req.param("tenantId"));
  if (!loaded.ok) return loaded.response;
  return c.json(toPublicTenant(loaded.tenant));
});

tenantRoutes.patch("/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;
  const existing = loaded.tenant;

  const body = await parseJsonBody(c, updateTenantSchema);
  if (!body.ok) return body.response;
  const input = body.data;
  const now = new Date().toISOString();

  const [whatsappAccessTokenEnc, whatsappAppSecretEnc] = await Promise.all([
    input.whatsappAccessToken === undefined
      ? Promise.resolve(existing.whatsappAccessTokenEnc)
      : input.whatsappAccessToken === null
        ? Promise.resolve(null)
        : encryptSecret(input.whatsappAccessToken, c.env.ENCRYPTION_KEY),
    input.whatsappAppSecret === undefined
      ? Promise.resolve(existing.whatsappAppSecretEnc)
      : input.whatsappAppSecret === null
        ? Promise.resolve(null)
        : encryptSecret(input.whatsappAppSecret, c.env.ENCRYPTION_KEY),
  ]);

  const orm = drizzle(c.env.DB);
  await orm
    .update(tenants)
    .set({
      name: input.name ?? existing.name,
      businessDescription:
        input.businessDescription !== undefined
          ? input.businessDescription
          : existing.businessDescription,
      systemPrompt:
        input.systemPrompt !== undefined ? input.systemPrompt : existing.systemPrompt,
      aiProvider: input.aiProvider ?? existing.aiProvider,
      aiModel: input.aiModel ?? existing.aiModel,
      debounceMs: input.debounceMs ?? existing.debounceMs,
      handoffKeywords:
        input.handoffKeywords !== undefined
          ? JSON.stringify(input.handoffKeywords)
          : existing.handoffKeywords,
      nonTextFallbackMessage:
        input.nonTextFallbackMessage ?? existing.nonTextFallbackMessage,
      whatsappPhoneNumberId:
        input.whatsappPhoneNumberId !== undefined
          ? input.whatsappPhoneNumberId
          : existing.whatsappPhoneNumberId,
      whatsappAccessTokenEnc,
      whatsappVerifyToken: input.whatsappVerifyToken ?? existing.whatsappVerifyToken,
      whatsappAppSecretEnc,
      isActive: input.isActive ?? existing.isActive,
      monthlyMessageLimit:
        input.monthlyMessageLimit !== undefined
          ? input.monthlyMessageLimit
          : existing.monthlyMessageLimit,
      updatedAt: now,
    })
    .where(eq(tenants.id, tenantId));

  const updated = await getTenantRow(c.env.DB, tenantId);
  return c.json(toPublicTenant(updated!));
});

tenantRoutes.delete("/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const orm = drizzle(c.env.DB);
  await orm.delete(tenants).where(eq(tenants.id, tenantId));
  return c.json({ ok: true, id: tenantId });
});

tenantRoutes.post("/:tenantId/simulate", async (c) => {
  const loaded = await loadTenantOr404(c, c.req.param("tenantId"));
  if (!loaded.ok) return loaded.response;
  const { tenant } = loaded;

  const body = await parseJsonBody(c, simulateSchema);
  if (!body.ok) return body.response;
  const { message, history = [] } = body.data;

  const retriever = new D1KnowledgeRetriever(c.env.DB);
  const kbDocs = await retriever.getContext(tenant.id, message, 6);
  const matchedKbDocs = kbDocs.map((doc) => ({
    id: doc.id,
    title: doc.title,
    category: doc.category,
  }));

  const keywords = parseHandoffKeywords(tenant.handoffKeywords);
  const matchedKeyword = findMatchedHandoffKeyword(message, keywords);
  if (matchedKeyword) {
    return c.json({
      reply: HANDOFF_REPLY_DEFAULT,
      handoffTriggered: true,
      handoffReason: `keyword:${matchedKeyword}`,
      matchedKbDocs,
      inputTokens: 0,
      outputTokens: 0,
      estimatedCostUsd: 0,
    });
  }

  const aiMessages: ModelMessage[] = [
    ...history.map((item) => ({
      role: (item.role === "customer" ? "user" : "assistant") as "user" | "assistant",
      content: item.content,
    })),
    { role: "user", content: message },
  ];

  const model = createLanguageModel({
    provider: tenant.aiProvider,
    model: tenant.aiModel,
    env: c.env,
  });

  const result = await generateText({
    model,
    system: buildSystemPrompt(
      tenant.name,
      tenant.businessDescription,
      tenant.systemPrompt,
      kbDocs,
    ),
    messages: aiMessages,
  });

  const inputTokens = result.usage.inputTokens ?? 0;
  const outputTokens = result.usage.outputTokens ?? 0;
  const estimatedCostUsd = estimateCostUsd(
    tenant.aiProvider,
    tenant.aiModel,
    inputTokens,
    outputTokens,
  );

  return c.json({
    reply: result.text.trim(),
    handoffTriggered: false,
    handoffReason: null,
    matchedKbDocs,
    inputTokens,
    outputTokens,
    estimatedCostUsd,
  });
});

tenantRoutes.post("/:tenantId/whatsapp/test", async (c) => {
  const loaded = await loadTenantOr404(c, c.req.param("tenantId"));
  if (!loaded.ok) return loaded.response;
  const { tenant } = loaded;

  if (!tenant.whatsappPhoneNumberId || !tenant.whatsappAccessTokenEnc) {
    return c.json({
      ok: false,
      error: "WhatsApp phone number ID and access token must be configured",
    });
  }

  const accessToken = await decryptSecret(
    tenant.whatsappAccessTokenEnc,
    c.env.ENCRYPTION_KEY,
  );
  const adapter = createWhatsAppAdapter(c.env);
  const result = await adapter.verifyCredentials({
    phoneNumberId: tenant.whatsappPhoneNumberId,
    accessToken,
  });
  return c.json(result);
});

tenantRoutes.get("/:tenantId/usage", async (c) => {
  const tenantId = c.req.param("tenantId");
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const month = resolveMonth(c.req.query("month"));
  if (!month) {
    return c.json({ error: "Invalid month format; expected YYYY-MM" }, 400);
  }

  const usage = await getTenantUsage(c.env.DB, tenantId, month);
  return c.json(usage);
});
