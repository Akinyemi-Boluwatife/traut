import { env, exports } from "cloudflare:workers";
import { runDurableObjectAlarm, runInDurableObject } from "cloudflare:test";
import { MockLanguageModelV4 } from "ai/test";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setModelFactoryOverride } from "../src/ai/provider.ts";
import {
  computeHmacSha256Hex,
  decryptSecret,
  encryptSecret,
  timingSafeEqualString,
} from "../src/crypto/secrets.ts";
import { D1KnowledgeRetriever } from "../src/kb/retriever.ts";

const AUTH_HEADER = `Bearer ${env.ENGINE_API_KEY}`;
const APP_SECRET = "meta-app-secret-test-value";
const VERIFY_TOKEN = "meta-verify-token-test";
const ACCESS_TOKEN = "EAAG_TEST_ACCESS_TOKEN";
const PHONE_NUMBER_ID = "123456789012345";

function authedHeaders(extra: Record<string, string> = {}): HeadersInit {
  return {
    Authorization: AUTH_HEADER,
    "Content-Type": "application/json",
    ...extra,
  };
}

async function signWebhook(rawBody: string, secret = APP_SECRET): Promise<string> {
  const hex = await computeHmacSha256Hex(rawBody, secret);
  return `sha256=${hex}`;
}

function makeTextWebhookPayload(params: {
  id: string;
  from: string;
  body: string;
  name?: string;
  timestamp?: string;
}): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15550000000",
                phone_number_id: PHONE_NUMBER_ID,
              },
              contacts: params.name
                ? [{ profile: { name: params.name }, wa_id: params.from }]
                : [],
              messages: [
                {
                  from: params.from,
                  id: params.id,
                  timestamp: params.timestamp ?? String(Math.floor(Date.now() / 1000)),
                  type: "text",
                  text: { body: params.body },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

function makeNonTextWebhookPayload(params: {
  id: string;
  from: string;
  type: "audio" | "image" | "video" | "document" | "sticker";
}): string {
  return JSON.stringify({
    object: "whatsapp_business_account",
    entry: [
      {
        id: "waba-1",
        changes: [
          {
            field: "messages",
            value: {
              messaging_product: "whatsapp",
              metadata: {
                display_phone_number: "15550000000",
                phone_number_id: PHONE_NUMBER_ID,
              },
              messages: [
                {
                  from: params.from,
                  id: params.id,
                  timestamp: String(Math.floor(Date.now() / 1000)),
                  type: params.type,
                  [params.type]: { id: "media-123" },
                },
              ],
            },
          },
        ],
      },
    ],
  });
}

async function workerFetch(
  path: string,
  init?: RequestInit,
): Promise<Response> {
  return exports.default.fetch(`https://traut.test${path}`, init);
}

async function createTenant(overrides: Record<string, unknown> = {}) {
  const id = (overrides.id as string) ?? `tenant-${crypto.randomUUID()}`;
  const res = await workerFetch("/v1/tenants", {
    method: "POST",
    headers: authedHeaders(),
    body: JSON.stringify({
      id,
      name: "Acme Coffee",
      businessDescription: "Specialty coffee roaster in Austin.",
      systemPrompt: "Answer clearly and concisely.",
      aiProvider: "deepseek",
      aiModel: "deepseek-chat",
      debounceMs: 4000,
      handoffKeywords: ["human", "agent", "refund"],
      nonTextFallbackMessage: "Please send text only for now.",
      whatsappPhoneNumberId: PHONE_NUMBER_ID,
      whatsappAccessToken: ACCESS_TOKEN,
      whatsappVerifyToken: VERIFY_TOKEN,
      whatsappAppSecret: APP_SECRET,
      isActive: true,
      monthlyMessageLimit: null,
      ...overrides,
    }),
  });
  expect(res.status).toBe(201);
  return (await res.json()) as Record<string, unknown>;
}

describe("crypto/secrets", () => {
  it("encrypts and decrypts secrets with AES-GCM and rejects tampering", async () => {
    const encrypted = await encryptSecret("top-secret-token", env.ENCRYPTION_KEY);
    expect(encrypted).not.toContain("top-secret-token");
    expect(encrypted.startsWith("v1:")).toBe(true);

    const decrypted = await decryptSecret(encrypted, env.ENCRYPTION_KEY);
    expect(decrypted).toBe("top-secret-token");

    const tampered = `${encrypted.slice(0, -2)}AA`;
    await expect(decryptSecret(tampered, env.ENCRYPTION_KEY)).rejects.toThrow();
  });

  it("compares strings in constant time", async () => {
    expect(await timingSafeEqualString("abc123", "abc123")).toBe(true);
    expect(await timingSafeEqualString("abc123", "abc124")).toBe(false);
    expect(await timingSafeEqualString("short", "much-longer-string")).toBe(false);
  });
});

describe("traut engine", () => {
  const sentMessages: Array<{ url: string; body: Record<string, unknown> }> = [];
  let aiCalls: Array<{ system: string | undefined; userMessages: string[] }> = [];
  let nextAiReply = "Mock AI reply";
  let nextMetaVerifyResponse: { status: number; body: Record<string, unknown> } | null = null;

  beforeEach(() => {
    sentMessages.length = 0;
    aiCalls = [];
    nextAiReply = "Mock AI reply";
    nextMetaVerifyResponse = null;

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      if (url.startsWith("https://graph.facebook.com/")) {
        if ((init?.method ?? "GET").toUpperCase() === "GET" && nextMetaVerifyResponse) {
          const mock = nextMetaVerifyResponse;
          nextMetaVerifyResponse = null;
          return new Response(JSON.stringify(mock.body), {
            status: mock.status,
            headers: { "Content-Type": "application/json" },
          });
        }
        const parsed = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
        sentMessages.push({ url, body: parsed });
        return new Response(
          JSON.stringify({ messages: [{ id: `wamid.out.${sentMessages.length}` }] }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      throw new Error(`Unexpected outbound fetch to ${url}`);
    });

    setModelFactoryOverride(
      () =>
        new MockLanguageModelV4({
          provider: "mock",
          modelId: "mock-model",
          doGenerate: async (options) => {
            const systemParts = options.prompt
              .filter((p) => p.role === "system")
              .map((p) => p.content);
            const userMessages = options.prompt
              .filter((p) => p.role === "user")
              .map((p) =>
                p.content
                  .map((part) => (part.type === "text" ? part.text : ""))
                  .join(""),
              );
            aiCalls.push({
              system: systemParts.join("\n"),
              userMessages,
            });
            return {
              content: [{ type: "text", text: nextAiReply }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 120,
                  noCache: 120,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {
                  total: 40,
                  text: 40,
                  reasoning: 0,
                },
              },
              warnings: [],
            };
          },
        }),
    );
  });

  afterEach(() => {
    setModelFactoryOverride(null);
    vi.restoreAllMocks();
  });

  it("serves health check without authentication", async () => {
    const res = await workerFetch("/health");
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      ok: true,
      service: "traut",
      version: "0.1.0",
    });
  });

  it("rejects unauthorized requests on /v1/* routes", async () => {
    expect((await workerFetch("/v1/tenants")).status).toBe(401);
    expect(
      (
        await workerFetch("/v1/tenants", {
          headers: { Authorization: "Basic dXNlcjpwYXNz" },
        })
      ).status,
    ).toBe(401);
    expect(
      (
        await workerFetch("/v1/tenants", {
          headers: { Authorization: "Bearer wrong-token" },
        })
      ).status,
    ).toBe(401);
  });

  it("redacts stored tenant secrets and supports tenant CRUD", async () => {
    const created = await createTenant();
    const tenantId = created.id as string;

    expect(created.hasAccessToken).toBe(true);
    expect(created.hasAppSecret).toBe(true);
    expect(created.whatsappAccessToken).toBeUndefined();
    expect(created.whatsappAppSecret).toBeUndefined();

    const listRes = await workerFetch("/v1/tenants", { headers: authedHeaders() });
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { tenants: Array<{ id: string }> };
    expect(listBody.tenants.some((t) => t.id === tenantId)).toBe(true);

    const patchRes = await workerFetch(`/v1/tenants/${tenantId}`, {
      method: "PATCH",
      headers: authedHeaders(),
      body: JSON.stringify({ name: "Acme Roasters", monthlyMessageLimit: 50 }),
    });
    expect(patchRes.status).toBe(200);
    const patched = (await patchRes.json()) as { name: string; monthlyMessageLimit: number };
    expect(patched.name).toBe("Acme Roasters");
    expect(patched.monthlyMessageLimit).toBe(50);

    const delRes = await workerFetch(`/v1/tenants/${tenantId}`, {
      method: "DELETE",
      headers: authedHeaders(),
    });
    expect(delRes.status).toBe(200);

    const getMissing = await workerFetch(`/v1/tenants/${tenantId}`, {
      headers: authedHeaders(),
    });
    expect(getMissing.status).toBe(404);
  });

  it("verifies Meta webhook challenge and rejects invalid signatures", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;

    const okChallenge = await workerFetch(
      `/webhooks/whatsapp/${tenantId}?hub.mode=subscribe&hub.verify_token=${VERIFY_TOKEN}&hub.challenge=challenge-999`,
    );
    expect(okChallenge.status).toBe(200);
    expect(await okChallenge.text()).toBe("challenge-999");

    const badToken = await workerFetch(
      `/webhooks/whatsapp/${tenantId}?hub.mode=subscribe&hub.verify_token=wrong&hub.challenge=challenge-999`,
    );
    expect(badToken.status).toBe(403);

    const payload = makeTextWebhookPayload({
      id: "wamid.bad-sig",
      from: "15551110001",
      body: "Hello",
    });

    const missingSig = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: payload,
    });
    expect(missingSig.status).toBe(401);

    const invalidSig = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": `sha256=${"0".repeat(64)}`,
      },
      body: payload,
    });
    expect(invalidSig.status).toBe(401);
  });

  it("batches rapid text messages via Durable Object alarm and deduplicates retries", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;
    const customerPhone = "15552220001";
    nextAiReply = "We are open from 8am to 6pm daily.";

    const msg1 = makeTextWebhookPayload({
      id: "wamid.batch.1",
      from: customerPhone,
      body: "Hi there",
      name: "Sam",
    });
    const msg2 = makeTextWebhookPayload({
      id: "wamid.batch.2",
      from: customerPhone,
      body: "What are your hours?",
      name: "Sam",
    });

    const res1 = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(msg1),
      },
      body: msg1,
    });
    expect(res1.status).toBe(200);

    const dupRes = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(msg1),
      },
      body: msg1,
    });
    expect(dupRes.status).toBe(200);

    const res2 = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(msg2),
      },
      body: msg2,
    });
    expect(res2.status).toBe(200);

    expect(aiCalls.length).toBe(0);

    const stub = env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);
    const alarmRan = await runDurableObjectAlarm(stub);
    expect(alarmRan).toBe(true);

    expect(aiCalls.length).toBe(1);
    expect(aiCalls[0].userMessages).toEqual(["Hi there", "What are your hours?"]);
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0].body).toMatchObject({
      to: customerPhone,
      text: { body: "We are open from 8am to 6pm daily." },
    });

    const msgsRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations/${customerPhone}/messages`,
      { headers: authedHeaders() },
    );
    expect(msgsRes.status).toBe(200);
    const msgsBody = (await msgsRes.json()) as {
      messages: Array<{ role: string; content: string; externalMessageId: string | null }>;
    };
    expect(msgsBody.messages.map((m) => m.role)).toEqual([
      "customer",
      "customer",
      "assistant",
    ]);

    const usageRes = await workerFetch(`/v1/tenants/${tenantId}/usage`, {
      headers: authedHeaders(),
    });
    expect(usageRes.status).toBe(200);
    const usage = (await usageRes.json()) as {
      inboundMessages: number;
      outboundAiMessages: number;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    };
    expect(usage.inboundMessages).toBe(2);
    expect(usage.outboundAiMessages).toBe(1);
    expect(usage.inputTokens).toBe(120);
    expect(usage.outputTokens).toBe(40);
    expect(usage.estimatedCostUsd).toBeGreaterThan(0);

    const summaryRes = await workerFetch(`/v1/usage/summary?month=${new Date().toISOString().slice(0, 7)}`, {
      headers: authedHeaders(),
    });
    expect(summaryRes.status).toBe(200);
    const summary = (await summaryRes.json()) as {
      byTenant: Array<{ tenantId: string; outboundAiMessages: number }>;
    };
    expect(
      summary.byTenant.find((entry) => entry.tenantId === tenantId)?.outboundAiMessages,
    ).toBe(1);

    const alarmAgain = await runDurableObjectAlarm(stub);
    expect(alarmAgain).toBe(false);
  });

  it("replies with configured fallback for non-text messages without calling AI", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;
    const customerPhone = "15553330001";

    const audioPayload = makeNonTextWebhookPayload({
      id: "wamid.audio.1",
      from: customerPhone,
      type: "audio",
    });

    const res = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(audioPayload),
      },
      body: audioPayload,
    });
    expect(res.status).toBe(200);
    expect(aiCalls.length).toBe(0);
    expect(sentMessages.length).toBe(1);
    expect(sentMessages[0].body).toMatchObject({
      to: customerPhone,
      text: { body: "Please send text only for now." },
    });
  });

  it("supports KB CRUD, FTS5 search, and small-corpus vs large-corpus retrieval", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;

    const shippingRes = await workerFetch(`/v1/tenants/${tenantId}/kb`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        title: "Shipping Policy",
        content: "Orders ship within 48 hours via ground courier.",
        category: "logistics",
      }),
    });
    expect(shippingRes.status).toBe(201);
    const shippingDoc = (await shippingRes.json()) as { id: string };

    const espressoRes = await workerFetch(`/v1/tenants/${tenantId}/kb`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        title: "Espresso Roast Guide",
        content: "Brew at 93C for 28 seconds with a fine grind.",
        category: "brewing",
      }),
    });
    expect(espressoRes.status).toBe(201);

    const searchRes = await workerFetch(
      `/v1/tenants/${tenantId}/kb/search?q=espresso&limit=5`,
      { headers: authedHeaders() },
    );
    expect(searchRes.status).toBe(200);
    const searchBody = (await searchRes.json()) as {
      results: Array<{ title: string }>;
    };
    expect(searchBody.results.length).toBe(1);
    expect(searchBody.results[0].title).toBe("Espresso Roast Guide");

    const retriever = new D1KnowledgeRetriever(env.DB);
    const smallContext = await retriever.getContext(tenantId, "espresso", 5);
    expect(smallContext.length).toBe(2);

    const patchRes = await workerFetch(
      `/v1/tenants/${tenantId}/kb/${shippingDoc.id}`,
      {
        method: "PATCH",
        headers: authedHeaders(),
        body: JSON.stringify({
          content: "Express shipping delivers in 24 hours. ".repeat(220),
        }),
      },
    );
    expect(patchRes.status).toBe(200);

    const largeContext = await retriever.getContext(tenantId, "espresso", 5);
    expect(largeContext.length).toBe(1);
    expect(largeContext[0].title).toBe("Espresso Roast Guide");

    const delRes = await workerFetch(
      `/v1/tenants/${tenantId}/kb/${shippingDoc.id}`,
      { method: "DELETE", headers: authedHeaders() },
    );
    expect(delRes.status).toBe(200);

    const afterDelete = await retriever.search(tenantId, "express", 5);
    expect(afterDelete.length).toBe(0);
  });

  it("handles keyword handoff, manual owner reply, and resuming AI mode", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;
    const customerPhone = "15554440001";

    const handoffPayload = makeTextWebhookPayload({
      id: "wamid.handoff.1",
      from: customerPhone,
      body: "Can I talk to a human agent about my order?",
    });

    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(handoffPayload),
      },
      body: handoffPayload,
    });

    const stub = env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);
    await runDurableObjectAlarm(stub);

    expect(aiCalls.length).toBe(0);
    expect(sentMessages.length).toBe(1);

    const pausedState = await stub.getState();
    expect(pausedState.mode).toBe("human_paused");
    expect(pausedState.handoffReason).toBe("keyword:human");

    const replyRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations/${customerPhone}/reply`,
      {
        method: "POST",
        headers: authedHeaders(),
        body: JSON.stringify({ body: "Hi, this is Alex from support." }),
      },
    );
    expect(replyRes.status).toBe(201);
    expect(sentMessages.length).toBe(2);
    expect(sentMessages[1].body).toMatchObject({
      text: { body: "Hi, this is Alex from support." },
    });

    const whilePausedPayload = makeTextWebhookPayload({
      id: "wamid.handoff.2",
      from: customerPhone,
      body: "Thanks Alex!",
    });
    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(whilePausedPayload),
      },
      body: whilePausedPayload,
    });
    const alarmWhilePaused = await runDurableObjectAlarm(stub);
    expect(alarmWhilePaused).toBe(false);
    expect(aiCalls.length).toBe(0);

    const resumeRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations/${customerPhone}/mode`,
      {
        method: "POST",
        headers: authedHeaders(),
        body: JSON.stringify({ mode: "ai" }),
      },
    );
    expect(resumeRes.status).toBe(200);
    expect((await stub.getState()).mode).toBe("ai");

    const resumedPayload = makeTextWebhookPayload({
      id: "wamid.handoff.3",
      from: customerPhone,
      body: "Do you sell decaf beans?",
    });
    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(resumedPayload),
      },
      body: resumedPayload,
    });
    await runDurableObjectAlarm(stub);
    expect(aiCalls.length).toBe(1);

    const convsRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations`,
      { headers: authedHeaders() },
    );
    const convsBody = (await convsRes.json()) as {
      conversations: Array<{ customerPhone: string; mode: string }>;
    };
    const conv = convsBody.conversations.find((c) => c.customerPhone === customerPhone);
    expect(conv?.mode).toBe("ai");
  });

  it("enforces monthlyMessageLimit quota on AI replies", async () => {
    const tenant = await createTenant({ monthlyMessageLimit: 1 });
    const tenantId = tenant.id as string;
    const customerPhone = "15555550001";

    const first = makeTextWebhookPayload({
      id: "wamid.quota.1",
      from: customerPhone,
      body: "First message",
    });
    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(first),
      },
      body: first,
    });

    const stub = env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);
    await runDurableObjectAlarm(stub);
    expect(aiCalls.length).toBe(1);
    expect(sentMessages.length).toBe(1);

    const second = makeTextWebhookPayload({
      id: "wamid.quota.2",
      from: customerPhone,
      body: "Second message over quota",
    });
    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(second),
      },
      body: second,
    });
    await runDurableObjectAlarm(stub);
    expect(aiCalls.length).toBe(1);
    expect(sentMessages.length).toBe(1);

    const persistedCount = await runInDurableObject(stub, (_instance, state) => {
      return state.storage.sql
        .exec<{ count: number }>("SELECT COUNT(*) as count FROM messages")
        .one().count;
    });
    expect(persistedCount).toBe(3);
  });

  it("aborts an in-flight AI reply if mode switches to human_paused", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;
    const customerPhone = "15556660001";

    const payload = makeTextWebhookPayload({
      id: "wamid.race.1",
      from: customerPhone,
      body: "Help with my subscription",
    });
    await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": await signWebhook(payload),
      },
      body: payload,
    });

    const stub = env.CHAT_THREAD.getByName(`${tenantId}:${customerPhone}`);

    setModelFactoryOverride(
      () =>
        new MockLanguageModelV4({
          provider: "mock",
          modelId: "mock-model",
          doGenerate: async () => {
            await new Promise((resolve) => setTimeout(resolve, 60));
            return {
              content: [{ type: "text", text: "Should not be sent" }],
              finishReason: { unified: "stop", raw: "stop" },
              usage: {
                inputTokens: {
                  total: 50,
                  noCache: 50,
                  cacheRead: 0,
                  cacheWrite: 0,
                },
                outputTokens: {
                  total: 10,
                  text: 10,
                  reasoning: 0,
                },
              },
              warnings: [],
            };
          },
        }),
    );

    const alarmPromise = runDurableObjectAlarm(stub);
    await new Promise((resolve) => setTimeout(resolve, 20));
    const pauseRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations/${customerPhone}/mode`,
      {
        method: "POST",
        headers: authedHeaders(),
        body: JSON.stringify({ mode: "human_paused", reason: "manual" }),
      },
    );
    expect(pauseRes.status).toBe(200);

    const ran = await alarmPromise;
    expect(ran).toBe(true);
    expect(sentMessages.length).toBe(0);

    const state = await stub.getState();
    expect(state.mode).toBe("human_paused");

    const convsRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations`,
      { headers: authedHeaders() },
    );
    const convsBody = (await convsRes.json()) as {
      conversations: Array<{ customerPhone: string; mode: string }>;
    };
    const conv = convsBody.conversations.find((c) => c.customerPhone === customerPhone);
    expect(conv?.mode).toBe("human_paused");
  });

  it("simulates agent replies with KB context and handoff detection without side effects", async () => {
    const tenant = await createTenant({ monthlyMessageLimit: 1 });
    const tenantId = tenant.id as string;
    nextAiReply = "We roast every Tuesday morning.";

    const kbRes = await workerFetch(`/v1/tenants/${tenantId}/kb`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        title: "Roast Schedule",
        content: "Fresh batches are roasted every Tuesday morning.",
        category: "operations",
      }),
    });
    expect(kbRes.status).toBe(201);
    const kbDoc = (await kbRes.json()) as { id: string; title: string; category: string };

    const simRes = await workerFetch(`/v1/tenants/${tenantId}/simulate`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        message: "When do you roast coffee?",
        history: [{ role: "customer", content: "Hi!" }],
      }),
    });
    expect(simRes.status).toBe(200);
    const simBody = (await simRes.json()) as {
      reply: string;
      handoffTriggered: boolean;
      handoffReason: string | null;
      matchedKbDocs: Array<{ id: string; title: string; category: string }>;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    };
    expect(simBody.reply).toBe("We roast every Tuesday morning.");
    expect(simBody.handoffTriggered).toBe(false);
    expect(simBody.handoffReason).toBeNull();
    expect(simBody.matchedKbDocs).toEqual([
      { id: kbDoc.id, title: "Roast Schedule", category: "operations" },
    ]);
    expect(simBody.inputTokens).toBe(120);
    expect(simBody.outputTokens).toBe(40);
    expect(simBody.estimatedCostUsd).toBeGreaterThan(0);
    expect(sentMessages.length).toBe(0);

    const handoffRes = await workerFetch(`/v1/tenants/${tenantId}/simulate`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({ message: "I need a refund please" }),
    });
    expect(handoffRes.status).toBe(200);
    const handoffBody = (await handoffRes.json()) as {
      handoffTriggered: boolean;
      handoffReason: string | null;
      inputTokens: number;
      outputTokens: number;
      estimatedCostUsd: number;
    };
    expect(handoffBody.handoffTriggered).toBe(true);
    expect(handoffBody.handoffReason).toBe("keyword:refund");
    expect(handoffBody.inputTokens).toBe(0);
    expect(handoffBody.outputTokens).toBe(0);
    expect(handoffBody.estimatedCostUsd).toBe(0);

    const usageRes = await workerFetch(`/v1/tenants/${tenantId}/usage`, {
      headers: authedHeaders(),
    });
    const usage = (await usageRes.json()) as {
      inboundMessages: number;
      outboundAiMessages: number;
      handoffs: number;
    };
    expect(usage.inboundMessages).toBe(0);
    expect(usage.outboundAiMessages).toBe(0);
    expect(usage.handoffs).toBe(0);
  });

  it("verifies WhatsApp Cloud API credentials for missing, valid, and failing configs", async () => {
    const unconfigured = await createTenant({
      whatsappPhoneNumberId: null,
      whatsappAccessToken: null,
    });
    const missingRes = await workerFetch(
      `/v1/tenants/${unconfigured.id as string}/whatsapp/test`,
      { method: "POST", headers: authedHeaders() },
    );
    expect(missingRes.status).toBe(200);
    expect(await missingRes.json()).toEqual({
      ok: false,
      error: "WhatsApp phone number ID and access token must be configured",
    });

    const configured = await createTenant();
    const configuredId = configured.id as string;

    nextMetaVerifyResponse = {
      status: 200,
      body: {
        id: PHONE_NUMBER_ID,
        display_phone_number: "+1 555-000-1234",
        verified_name: "Acme Coffee",
      },
    };

    const okRes = await workerFetch(`/v1/tenants/${configuredId}/whatsapp/test`, {
      method: "POST",
      headers: authedHeaders(),
    });
    expect(okRes.status).toBe(200);
    expect(await okRes.json()).toEqual({
      ok: true,
      displayPhoneNumber: "+1 555-000-1234",
      verifiedName: "Acme Coffee",
    });

    nextMetaVerifyResponse = {
      status: 401,
      body: {
        error: { message: "Invalid OAuth access token." },
      },
    };

    const errRes = await workerFetch(`/v1/tenants/${configuredId}/whatsapp/test`, {
      method: "POST",
      headers: authedHeaders(),
    });
    expect(errRes.status).toBe(200);
    expect(await errRes.json()).toEqual({
      ok: false,
      error: "Invalid OAuth access token.",
    });
  });

  it("rejects out-of-range month queries and duplicate KB document IDs", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;

    const badMonthRes = await workerFetch(
      `/v1/tenants/${tenantId}/usage?month=2026-13`,
      { headers: authedHeaders() },
    );
    expect(badMonthRes.status).toBe(400);

    const firstKb = await workerFetch(`/v1/tenants/${tenantId}/kb`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        id: "fixed-doc-id",
        title: "First",
        content: "Body",
      }),
    });
    expect(firstKb.status).toBe(201);

    const duplicateKb = await workerFetch(`/v1/tenants/${tenantId}/kb`, {
      method: "POST",
      headers: authedHeaders(),
      body: JSON.stringify({
        id: "fixed-doc-id",
        title: "Duplicate",
        content: "Body",
      }),
    });
    expect(duplicateKb.status).toBe(409);
  });

  it("ignores webhooks for mismatched phone_number_id, rejects invalid phone params, and sets security headers", async () => {
    const tenant = await createTenant();
    const tenantId = tenant.id as string;

    const wrongPhonePayload = JSON.stringify({
      object: "whatsapp_business_account",
      entry: [
        {
          id: "waba_1",
          changes: [
            {
              field: "messages",
              value: {
                metadata: { phone_number_id: "different_phone_number_id" },
                messages: [
                  {
                    from: "15551234567",
                    id: "wamid.wrong_phone",
                    timestamp: String(Math.floor(Date.now() / 1000)),
                    type: "text",
                    text: { body: "Should be ignored" },
                  },
                ],
              },
            },
          ],
        },
      ],
    });
    const sig = await computeHmacSha256Hex(wrongPhonePayload, APP_SECRET);
    const webhookRes = await workerFetch(`/webhooks/whatsapp/${tenantId}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Hub-Signature-256": `sha256=${sig}`,
      },
      body: wrongPhonePayload,
    });
    expect(webhookRes.status).toBe(200);
    expect(await webhookRes.json()).toEqual({ ok: true, dispatched: 0 });

    const badPhoneRes = await workerFetch(
      `/v1/tenants/${tenantId}/conversations/not-a-phone!/reply`,
      {
        method: "POST",
        headers: authedHeaders(),
        body: JSON.stringify({ body: "Hello" }),
      },
    );
    expect(badPhoneRes.status).toBe(400);
    expect(badPhoneRes.headers.get("X-Content-Type-Options")).toBe("nosniff");
    expect(badPhoneRes.headers.get("Cache-Control")).toBe("no-store");

    await expect(
      decryptSecret("v1:short:AAAA", env.ENCRYPTION_KEY),
    ).rejects.toThrow(/Malformed encrypted secret/);
  });
});
