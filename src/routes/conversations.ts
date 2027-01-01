import { and, asc, desc, eq, sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/d1";
import { Hono } from "hono";
import { createWhatsAppAdapter } from "../adapters/whatsapp/cloud-api.ts";
import { decryptSecret } from "../crypto/secrets.ts";
import { conversations, messages } from "../db/schema.ts";
import { ownerReplySchema, setModeSchema } from "../schemas.ts";
import type { Env } from "../types.ts";
import { loadTenantOr404, parseJsonBody, threadStub } from "./helpers.ts";

const CUSTOMER_PHONE_RE = /^[\d+][\d\s-]{2,63}$/;

export const conversationRoutes = new Hono<{ Bindings: Env }>();

conversationRoutes.get("/", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const orm = drizzle(c.env.DB);
  const rows = await orm
    .select()
    .from(conversations)
    .where(eq(conversations.tenantId, tenantId))
    .orderBy(desc(conversations.lastMessageAt));
  return c.json({ conversations: rows });
});

conversationRoutes.get("/:customerPhone/messages", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const customerPhone = c.req.param("customerPhone");
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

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

conversationRoutes.post("/:customerPhone/reply", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const customerPhone = c.req.param("customerPhone").trim();
  if (!CUSTOMER_PHONE_RE.test(customerPhone)) {
    return c.json({ error: "Invalid customer phone format" }, 400);
  }
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;
  const { tenant } = loaded;

  const body = await parseJsonBody(c, ownerReplySchema);
  if (!body.ok) return body.response;

  let externalMessageId: string | null = null;
  if (tenant.whatsappPhoneNumberId && tenant.whatsappAccessTokenEnc) {
    const accessToken = await decryptSecret(
      tenant.whatsappAccessTokenEnc,
      c.env.ENCRYPTION_KEY,
    );
    const adapter = createWhatsAppAdapter(c.env);
    const sent = await adapter.sendText({
      phoneNumberId: tenant.whatsappPhoneNumberId,
      accessToken,
      to: customerPhone,
      body: body.data.body,
    });
    externalMessageId = sent.messageId;
  }

  const stub = threadStub(c.env, tenantId, customerPhone);
  const message = await stub.recordOwnerReply({
    tenantId,
    customerPhone,
    body: body.data.body,
    externalMessageId,
  });

  return c.json({ ok: true, mode: "human_paused", message }, 201);
});

conversationRoutes.post("/:customerPhone/mode", async (c) => {
  const tenantId = c.req.param("tenantId")!;
  const customerPhone = c.req.param("customerPhone").trim();
  if (!CUSTOMER_PHONE_RE.test(customerPhone)) {
    return c.json({ error: "Invalid customer phone format" }, 400);
  }
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;

  const body = await parseJsonBody(c, setModeSchema);
  if (!body.ok) return body.response;

  const stub = threadStub(c.env, tenantId, customerPhone);
  const state = await stub.setMode({
    mode: body.data.mode,
    reason: body.data.reason,
    tenantId,
    customerPhone,
  });

  return c.json({ ok: true, state });
});
