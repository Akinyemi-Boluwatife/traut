import { generateText, type ModelMessage } from "ai";
import { and, asc, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { z } from "zod";
import { CloudApiAdapter } from "./adapters/whatsapp/cloud-api.ts";
import {
  buildSystemPrompt,
  findMatchedHandoffKeyword,
  HANDOFF_REPLY_DEFAULT,
} from "./agent/prompt.ts";
import { createLanguageModel, estimateCostUsd } from "./ai/provider.ts";
import { decryptSecret, encryptSecret } from "./crypto/secrets.ts";
import { conversations, knowledgeDocs, messages, tenants, usageMonthly } from "./db/schema.ts";
import { getTenantRow, parseHandoffKeywords, toPublicTenant } from "./db/tenant-repo.ts";
import { currentMonthKey, emptyUsage, getTenantUsage } from "./db/usage.ts";
import { ChatThreadDO } from "./do/chat-thread.ts";
import { D1KnowledgeRetriever } from "./kb/retriever.ts";
import { requireEngineAuth } from "./routes/auth.ts";
import type { Env, UsageMetrics } from "./types.ts";

const aiProviderSchema = z.enum(["deepseek", "google", "openai", "anthropic"]);
const monthQuerySchema = z.string().regex(/^\d{4}-\d{2}$/);

const createTenantSchema = z.object({
  id: z.string().min(1).max(128).regex(/^[a-zA-Z0-9_-]+$/).optional(),
  name: z.string().min(1).max(200),
  businessDescription: z.string().max(4000).nullable().optional(),
  systemPrompt: z.string().max(8000).nullable().optional(),
  aiProvider: aiProviderSchema.default("deepseek"),
  aiModel: z.string().min(1).max(200).default("deepseek-chat"),
  debounceMs: z.number().int().min(0).max(60000).default(4000),
  handoffKeywords: z.array(z.string().min(1).max(100)).default([]),
  nonTextFallbackMessage: z
    .string()
    .min(1)
    .max(1000)
    .default("Sorry, I can only read text messages right now. Please type your message."),
  whatsappPhoneNumberId: z.string().min(1).max(128).nullable().optional(),
  whatsappAccessToken: z.string().min(1).max(2048).nullable().optional(),
  whatsappVerifyToken: z.string().min(1).max(512),
  whatsappAppSecret: z.string().min(1).max(512).nullable().optional(),
  isActive: z.boolean().default(true),
  monthlyMessageLimit: z.number().int().min(0).nullable().default(null),
});

const updateTenantSchema = z.object({
  name: z.string().min(1).max(200).optional(),
  businessDescription: z.string().max(4000).nullable().optional(),
  systemPrompt: z.string().max(8000).nullable().optional(),
  aiProvider: aiProviderSchema.optional(),
  aiModel: z.string().min(1).max(200).optional(),
  debounceMs: z.number().int().min(0).max(60000).optional(),
  handoffKeywords: z.array(z.string().min(1).max(100)).optional(),
  nonTextFallbackMessage: z.string().min(1).max(1000).optional(),
  whatsappPhoneNumberId: z.string().min(1).max(128).nullable().optional(),
  whatsappAccessToken: z.string().min(1).max(2048).nullable().optional(),
  whatsappVerifyToken: z.string().min(1).max(512).optional(),
  whatsappAppSecret: z.string().min(1).max(512).nullable().optional(),
  isActive: z.boolean().optional(),
  monthlyMessageLimit: z.number().int().min(0).nullable().optional(),
});

const createKbSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(300),
  content: z.string().min(1).max(50000),
  category: z.string().min(1).max(100).default("general"),
});

const updateKbSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  content: z.string().min(1).max(50000).optional(),
  category: z.string().min(1).max(100).optional(),
});

const ownerReplySchema = z.object({
  body: z.string().min(1).max(4096),
});

const setModeSchema = z.object({
  mode: z.enum(["ai", "human_paused"]),
  reason: z.string().max(500).optional(),
});

const simulateSchema = z.object({
  message: z.string().min(1).max(4000),
  history: z
    .array(
      z.object({
        role: z.enum(["customer", "assistant"]),
        content: z.string().min(1).max(4000),
      }),
    )
    .max(20)
    .optional(),
});

function threadStub(env: Env, tenantId: string, customerPhone: string) {
  return env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);
}

function adapterFromEnv(env: Env): CloudApiAdapter {
  return new CloudApiAdapter({
    apiBaseUrl: env.WHATSAPP_API_BASE_URL,
    apiVersion: env.WHATSAPP_API_VERSION,
  });
}

function resolveMonth(raw: string | undefined): string | null {
  if (!raw) return currentMonthKey();
  const parsed = monthQuerySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}

const app = new Hono<{ Bindings: Env }>();

app.get("/health", (c) => {
  return c.json({ ok: true, service: "traut", version: "0.1.0" });
});

app.get("/webhooks/whatsapp/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const adapter = adapterFromEnv(c.env);
  const challenge = await adapter.verifyWebhook(
    {
      mode: c.req.query("hub.mode") ?? null,
      verifyToken: c.req.query("hub.verify_token") ?? null,
      challenge: c.req.query("hub.challenge") ?? null,
    },
    tenant.whatsappVerifyToken,
  );

  if (!challenge) {
    return c.json({ error: "Forbidden" }, 403);
  }
  return c.text(challenge, 200);
});

app.post("/webhooks/whatsapp/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  if (!tenant.whatsappAppSecretEnc) {
    return c.json({ error: "Tenant webhook secret is not configured" }, 403);
  }

  const rawBody = await c.req.text();
  const appSecret = await decryptSecret(
    tenant.whatsappAppSecretEnc,
    c.env.ENCRYPTION_KEY,
  );
  const adapter = adapterFromEnv(c.env);
  const signature = c.req.header("X-Hub-Signature-256") ?? null;
  const validSignature = await adapter.verifySignature(
    rawBody,
    signature,
    appSecret,
  );
  if (!validSignature) {
    return c.json({ error: "Invalid signature" }, 401);
  }

  let payload: unknown;
  try {
    payload = JSON.parse(rawBody);
  } catch {
    return c.json({ error: "Invalid JSON payload" }, 400);
  }

  const events = adapter.parseWebhook(payload);
  let dispatched = 0;

  for (const event of events) {
    for (const msg of event.messages) {
      const stub = threadStub(c.env, tenantId, msg.from);
      await stub.ingestMessage({
        tenantId,
        customerPhone: msg.from,
        customerName: msg.customerName,
        externalMessageId: msg.externalMessageId,
        messageType: msg.type,
        content: msg.text ?? "",
        createdAt: msg.timestamp,
      });
      dispatched += 1;
    }
  }

  return c.json({ ok: true, dispatched });
});

app.use("/v1/*", requireEngineAuth);

app.post("/v1/tenants", async (c) => {
  const parsed = createTenantSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }
  const input = parsed.data;
  const id = input.id ?? crypto.randomUUID();
  const now = new Date().toISOString();

  const existing = await getTenantRow(c.env.DB, id);
  if (existing) {
    return c.json({ error: "Tenant ID already exists" }, 409);
  }

  const whatsappAccessTokenEnc = input.whatsappAccessToken
    ? await encryptSecret(input.whatsappAccessToken, c.env.ENCRYPTION_KEY)
    : null;
  const whatsappAppSecretEnc = input.whatsappAppSecret
    ? await encryptSecret(input.whatsappAppSecret, c.env.ENCRYPTION_KEY)
    : null;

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

app.get("/v1/tenants", async (c) => {
  const orm = drizzle(c.env.DB);
  const rows = await orm.select().from(tenants).orderBy(desc(tenants.createdAt));
  return c.json({ tenants: rows.map(toPublicTenant) });
});

app.get("/v1/tenants/:tenantId", async (c) => {
  const tenant = await getTenantRow(c.env.DB, c.req.param("tenantId"));
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  return c.json(toPublicTenant(tenant));
});

app.patch("/v1/tenants/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const existing = await getTenantRow(c.env.DB, tenantId);
  if (!existing) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const parsed = updateTenantSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }
  const input = parsed.data;
  const now = new Date().toISOString();

  const whatsappAccessTokenEnc =
    input.whatsappAccessToken === undefined
      ? existing.whatsappAccessTokenEnc
      : input.whatsappAccessToken === null
        ? null
        : await encryptSecret(input.whatsappAccessToken, c.env.ENCRYPTION_KEY);

  const whatsappAppSecretEnc =
    input.whatsappAppSecret === undefined
      ? existing.whatsappAppSecretEnc
      : input.whatsappAppSecret === null
        ? null
        : await encryptSecret(input.whatsappAppSecret, c.env.ENCRYPTION_KEY);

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

app.delete("/v1/tenants/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const existing = await getTenantRow(c.env.DB, tenantId);
  if (!existing) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  const orm = drizzle(c.env.DB);
  await orm.delete(tenants).where(eq(tenants.id, tenantId));
  return c.json({ ok: true, id: tenantId });
});

app.post("/v1/tenants/:tenantId/simulate", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const parsed = simulateSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const { message, history = [] } = parsed.data;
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

app.post("/v1/tenants/:tenantId/whatsapp/test", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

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
  const adapter = adapterFromEnv(c.env);
  const result = await adapter.verifyCredentials({
    phoneNumberId: tenant.whatsappPhoneNumberId,
    accessToken,
  });
  return c.json(result);
});

app.get("/v1/tenants/:tenantId/kb", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  const orm = drizzle(c.env.DB);
  const docs = await orm
    .select()
    .from(knowledgeDocs)
    .where(eq(knowledgeDocs.tenantId, tenantId))
    .orderBy(desc(knowledgeDocs.updatedAt));
  return c.json({ docs });
});

app.post("/v1/tenants/:tenantId/kb", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const parsed = createKbSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const now = new Date().toISOString();
  const id = parsed.data.id ?? crypto.randomUUID();
  const doc = {
    id,
    tenantId,
    title: parsed.data.title,
    content: parsed.data.content,
    category: parsed.data.category,
    createdAt: now,
    updatedAt: now,
  };

  const orm = drizzle(c.env.DB);
  await orm.insert(knowledgeDocs).values(doc);
  return c.json(doc, 201);
});

app.get("/v1/tenants/:tenantId/kb/search", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const q = c.req.query("q") ?? "";
  const rawLimit = Number(c.req.query("limit") ?? "5");
  const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? Math.min(rawLimit, 50) : 5;

  const retriever = new D1KnowledgeRetriever(c.env.DB);
  const results = await retriever.search(tenantId, q, limit);
  return c.json({ query: q, results });
});

app.patch("/v1/tenants/:tenantId/kb/:docId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const docId = c.req.param("docId");
  const orm = drizzle(c.env.DB);
  const existingRows = await orm
    .select()
    .from(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)))
    .limit(1);
  const existing = existingRows[0];
  if (!existing) {
    return c.json({ error: "Knowledge document not found" }, 404);
  }

  const parsed = updateKbSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const updated = {
    title: parsed.data.title ?? existing.title,
    content: parsed.data.content ?? existing.content,
    category: parsed.data.category ?? existing.category,
    updatedAt: new Date().toISOString(),
  };

  await orm
    .update(knowledgeDocs)
    .set(updated)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)));

  return c.json({ ...existing, ...updated });
});

app.delete("/v1/tenants/:tenantId/kb/:docId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const docId = c.req.param("docId");
  const orm = drizzle(c.env.DB);
  const existingRows = await orm
    .select({ id: knowledgeDocs.id })
    .from(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)))
    .limit(1);
  if (existingRows.length === 0) {
    return c.json({ error: "Knowledge document not found" }, 404);
  }
  await orm
    .delete(knowledgeDocs)
    .where(and(eq(knowledgeDocs.id, docId), eq(knowledgeDocs.tenantId, tenantId)));
  return c.json({ ok: true, id: docId });
});

app.get("/v1/tenants/:tenantId/conversations", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  const orm = drizzle(c.env.DB);
  const rows = await orm
    .select()
    .from(conversations)
    .where(eq(conversations.tenantId, tenantId))
    .orderBy(desc(conversations.lastMessageAt));
  return c.json({ conversations: rows });
});

app.get("/v1/tenants/:tenantId/conversations/:customerPhone/messages", async (c) => {
  const tenantId = c.req.param("tenantId");
  const customerPhone = c.req.param("customerPhone");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }
  const orm = drizzle(c.env.DB);
  const rows = await orm
    .select({
      id: messages.id,
      role: messages.role,
      content: messages.content,
      messageType: messages.messageType,
      externalMessageId: messages.externalMessageId,
      createdAt: messages.createdAt,
    })
    .from(messages)
    .where(
      and(
        eq(messages.tenantId, tenantId),
        eq(messages.customerPhone, customerPhone),
      ),
    )
    .orderBy(asc(messages.createdAt), asc(sql`rowid`));
  return c.json({ messages: rows });
});

app.post("/v1/tenants/:tenantId/conversations/:customerPhone/reply", async (c) => {
  const tenantId = c.req.param("tenantId");
  const customerPhone = c.req.param("customerPhone");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const parsed = ownerReplySchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  let externalMessageId: string | null = null;
  if (tenant.whatsappPhoneNumberId && tenant.whatsappAccessTokenEnc) {
    const accessToken = await decryptSecret(
      tenant.whatsappAccessTokenEnc,
      c.env.ENCRYPTION_KEY,
    );
    const adapter = adapterFromEnv(c.env);
    const sent = await adapter.sendText({
      phoneNumberId: tenant.whatsappPhoneNumberId,
      accessToken,
      to: customerPhone,
      body: parsed.data.body,
    });
    externalMessageId = sent.messageId;
  }

  const stub = threadStub(c.env, tenantId, customerPhone);
  const message = await stub.recordOwnerReply({
    tenantId,
    customerPhone,
    body: parsed.data.body,
    externalMessageId,
  });

  return c.json({ ok: true, mode: "human_paused", message }, 201);
});

app.post("/v1/tenants/:tenantId/conversations/:customerPhone/mode", async (c) => {
  const tenantId = c.req.param("tenantId");
  const customerPhone = c.req.param("customerPhone");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const parsed = setModeSchema.safeParse(await c.req.json().catch(() => null));
  if (!parsed.success) {
    return c.json({ error: "Validation failed", details: parsed.error.flatten() }, 400);
  }

  const stub = threadStub(c.env, tenantId, customerPhone);
  const state = await stub.setMode({
    mode: parsed.data.mode,
    reason: parsed.data.reason,
    tenantId,
    customerPhone,
  });

  return c.json({ ok: true, state });
});

app.get("/v1/tenants/:tenantId/usage", async (c) => {
  const tenantId = c.req.param("tenantId");
  const tenant = await getTenantRow(c.env.DB, tenantId);
  if (!tenant) {
    return c.json({ error: "Tenant not found" }, 404);
  }

  const month = resolveMonth(c.req.query("month"));
  if (!month) {
    return c.json({ error: "Invalid month format; expected YYYY-MM" }, 400);
  }

  const usage = await getTenantUsage(c.env.DB, tenantId, month);
  return c.json(usage);
});

app.get("/v1/usage/summary", async (c) => {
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

app.onError((err, c) => {
  console.error(JSON.stringify({ level: "error", message: err.message }));
  return c.json({ error: "Internal server error" }, 500);
});

export { ChatThreadDO };
export default app;
