import { Hono } from "hono";
import { createWhatsAppAdapter } from "../adapters/whatsapp/cloud-api.ts";
import { decryptSecret } from "../crypto/secrets.ts";
import type { Env } from "../types.ts";
import { loadTenantOr404, threadStub } from "./helpers.ts";

export const webhookRoutes = new Hono<{ Bindings: Env }>();

webhookRoutes.get("/whatsapp/:tenantId", async (c) => {
  const loaded = await loadTenantOr404(c, c.req.param("tenantId"));
  if (!loaded.ok) return loaded.response;

  const adapter = createWhatsAppAdapter(c.env);
  const challenge = await adapter.verifyWebhook(
    {
      mode: c.req.query("hub.mode") ?? null,
      verifyToken: c.req.query("hub.verify_token") ?? null,
      challenge: c.req.query("hub.challenge") ?? null,
    },
    loaded.tenant.whatsappVerifyToken,
  );

  if (!challenge) {
    return c.json({ error: "Forbidden" }, 403);
  }
  c.header("X-Content-Type-Options", "nosniff");
  return c.text(challenge, 200);
});

webhookRoutes.post("/whatsapp/:tenantId", async (c) => {
  const tenantId = c.req.param("tenantId");
  const loaded = await loadTenantOr404(c, tenantId);
  if (!loaded.ok) return loaded.response;
  const { tenant } = loaded;

  if (!tenant.whatsappAppSecretEnc) {
    return c.json({ error: "Tenant webhook secret is not configured" }, 403);
  }

  const rawBody = await c.req.text();
  const appSecret = await decryptSecret(
    tenant.whatsappAppSecretEnc,
    c.env.ENCRYPTION_KEY,
  );
  const adapter = createWhatsAppAdapter(c.env);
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
    if (
      tenant.whatsappPhoneNumberId &&
      event.phoneNumberId &&
      event.phoneNumberId !== tenant.whatsappPhoneNumberId
    ) {
      continue;
    }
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
