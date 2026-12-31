import { DurableObject } from "cloudflare:workers";
import { generateText, type ModelMessage } from "ai";
import { CloudApiAdapter } from "../adapters/whatsapp/cloud-api.ts";
import { createLanguageModel, estimateCostUsd } from "../ai/provider.ts";
import { decryptSecret } from "../crypto/secrets.ts";
import { getTenantRow, parseHandoffKeywords } from "../db/tenant-repo.ts";
import { currentMonthKey, getTenantUsage, incrementUsage } from "../db/usage.ts";
import { D1KnowledgeRetriever, type KnowledgeDocMatch } from "../kb/retriever.ts";
import type { ConversationMode, Env, MessageRole } from "../types.ts";

const DEFAULT_DEBOUNCE_MS = 4000;
const MAX_HISTORY_MESSAGES = 20;
const HANDOFF_REPLY_DEFAULT =
  "I am transferring you to a human agent who will assist you shortly.";

export interface ThreadState {
  tenantId: string | null;
  customerPhone: string | null;
  customerName: string | null;
  mode: ConversationMode;
  handoffReason: string | null;
  updatedAt: string | null;
}

export interface ThreadMessage {
  id: string;
  role: MessageRole;
  content: string;
  messageType: string;
  externalMessageId: string | null;
  createdAt: string;
}

export interface IngestMessageInput {
  tenantId: string;
  customerPhone: string;
  customerName?: string | null;
  externalMessageId: string;
  messageType: string;
  content: string;
  createdAt?: string;
}

export type IngestMessageStatus =
  | "queued"
  | "duplicate"
  | "paused"
  | "tenant_inactive"
  | "quota_exceeded"
  | "non_text_replied";

export interface IngestMessageResult {
  status: IngestMessageStatus;
  messageId?: string;
  alarmAt?: number;
}

export interface RecordOwnerReplyInput {
  tenantId: string;
  customerPhone: string;
  customerName?: string | null;
  body: string;
  externalMessageId?: string | null;
}

export interface SetModeInput {
  mode: ConversationMode;
  reason?: string;
  tenantId?: string;
  customerPhone?: string;
}

function conversationIdFor(tenantId: string, customerPhone: string): string {
  return `${tenantId}:${customerPhone}`;
}

function previewText(text: string): string {
  return text.length > 140 ? `${text.slice(0, 137)}...` : text;
}

function findMatchedHandoffKeyword(
  text: string,
  keywords: string[],
): string | null {
  const lower = text.toLowerCase();
  for (const keyword of keywords) {
    const normalized = keyword.trim().toLowerCase();
    if (normalized.length > 0 && lower.includes(normalized)) {
      return keyword.trim();
    }
  }
  return null;
}

function buildSystemPrompt(
  tenantName: string,
  businessDescription: string | null,
  systemPrompt: string | null,
  kbDocs: KnowledgeDocMatch[],
): string {
  const sections: string[] = [
    systemPrompt?.trim() ||
      `You are a helpful WhatsApp assistant for ${tenantName}. Keep replies concise and accurate.`,
  ];

  if (businessDescription?.trim()) {
    sections.push(`Business context:\n${businessDescription.trim()}`);
  }

  if (kbDocs.length > 0) {
    const formattedDocs = kbDocs
      .map((doc) => `### ${doc.title} (${doc.category})\n${doc.content}`)
      .join("\n\n");
    sections.push(`Knowledge base:\n${formattedDocs}`);
  }

  return sections.join("\n\n");
}

function createWhatsAppAdapter(env: Env): CloudApiAdapter {
  return new CloudApiAdapter({
    apiBaseUrl: env.WHATSAPP_API_BASE_URL,
    apiVersion: env.WHATSAPP_API_VERSION,
  });
}

export class ChatThreadDO extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      this.ctx.storage.sql.exec(`
        CREATE TABLE IF NOT EXISTS thread_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          tenant_id TEXT,
          customer_phone TEXT,
          customer_name TEXT,
          mode TEXT NOT NULL DEFAULT 'ai',
          handoff_reason TEXT,
          updated_at TEXT
        );
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          role TEXT NOT NULL,
          content TEXT NOT NULL,
          message_type TEXT NOT NULL DEFAULT 'text',
          external_message_id TEXT UNIQUE,
          created_at TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS pending_batch (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          external_message_id TEXT UNIQUE NOT NULL,
          content TEXT NOT NULL,
          message_type TEXT NOT NULL,
          created_at TEXT NOT NULL
        );
      `);
    });
  }

  private readStateRow(): ThreadState {
    const rows = this.ctx.storage.sql
      .exec<{
        tenant_id: string | null;
        customer_phone: string | null;
        customer_name: string | null;
        mode: ConversationMode;
        handoff_reason: string | null;
        updated_at: string | null;
      }>("SELECT * FROM thread_state WHERE id = 1")
      .toArray();
    const row = rows[0];
    if (!row) {
      return {
        tenantId: null,
        customerPhone: null,
        customerName: null,
        mode: "ai",
        handoffReason: null,
        updatedAt: null,
      };
    }
    return {
      tenantId: row.tenant_id,
      customerPhone: row.customer_phone,
      customerName: row.customer_name,
      mode: row.mode,
      handoffReason: row.handoff_reason,
      updatedAt: row.updated_at,
    };
  }

  private upsertThreadState(next: Partial<ThreadState>): ThreadState {
    const current = this.readStateRow();
    const merged: ThreadState = {
      tenantId: next.tenantId ?? current.tenantId,
      customerPhone: next.customerPhone ?? current.customerPhone,
      customerName:
        next.customerName !== undefined ? next.customerName : current.customerName,
      mode: next.mode ?? current.mode,
      handoffReason:
        next.handoffReason !== undefined ? next.handoffReason : current.handoffReason,
      updatedAt: new Date().toISOString(),
    };
    this.ctx.storage.sql.exec(
      `INSERT INTO thread_state (id, tenant_id, customer_phone, customer_name, mode, handoff_reason, updated_at)
       VALUES (1, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         tenant_id = excluded.tenant_id,
         customer_phone = excluded.customer_phone,
         customer_name = excluded.customer_name,
         mode = excluded.mode,
         handoff_reason = excluded.handoff_reason,
         updated_at = excluded.updated_at`,
      merged.tenantId,
      merged.customerPhone,
      merged.customerName,
      merged.mode,
      merged.handoffReason,
      merged.updatedAt,
    );
    return merged;
  }

  private insertLocalMessage(msg: ThreadMessage): void {
    this.ctx.storage.sql.exec(
      `INSERT INTO messages (id, role, content, message_type, external_message_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      msg.id,
      msg.role,
      msg.content,
      msg.messageType,
      msg.externalMessageId,
      msg.createdAt,
    );
  }

  private async upsertD1Conversation(params: {
    tenantId: string;
    customerPhone: string;
    customerName: string | null;
    mode: ConversationMode;
    handoffReason: string | null;
    lastMessagePreview?: string;
    lastMessageAt: string;
    unreadDelta?: number;
    resetUnread?: boolean;
  }): Promise<string> {
    const convId = conversationIdFor(params.tenantId, params.customerPhone);
    const unreadExpr = params.resetUnread
      ? "0"
      : `conversations.unread_count + ${params.unreadDelta ?? 0}`;
    const preview = params.lastMessagePreview ?? null;

    await this.env.DB.prepare(
      `INSERT INTO conversations (
        id, tenant_id, customer_phone, customer_name, mode, handoff_reason,
        last_message_preview, last_message_at, unread_count
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tenant_id, customer_phone) DO UPDATE SET
        customer_name = COALESCE(excluded.customer_name, conversations.customer_name),
        mode = excluded.mode,
        handoff_reason = excluded.handoff_reason,
        last_message_preview = COALESCE(excluded.last_message_preview, conversations.last_message_preview),
        last_message_at = excluded.last_message_at,
        unread_count = ${unreadExpr}`,
    )
      .bind(
        convId,
        params.tenantId,
        params.customerPhone,
        params.customerName,
        params.mode,
        params.handoffReason,
        preview,
        params.lastMessageAt,
        params.resetUnread ? 0 : Math.max(0, params.unreadDelta ?? 0),
      )
      .run();

    return convId;
  }

  private async persistD1Message(
    convId: string,
    tenantId: string,
    customerPhone: string,
    msg: ThreadMessage,
  ): Promise<void> {
    await this.env.DB.prepare(
      `INSERT OR IGNORE INTO messages (
        id, conversation_id, tenant_id, customer_phone, role, content,
        message_type, external_message_id, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
      .bind(
        msg.id,
        convId,
        tenantId,
        customerPhone,
        msg.role,
        msg.content,
        msg.messageType,
        msg.externalMessageId,
        msg.createdAt,
      )
      .run();
  }

  private async trySendWhatsAppText(
    phoneNumberId: string | null,
    encryptedAccessToken: string | null,
    to: string,
    body: string,
  ): Promise<string | null> {
    if (!phoneNumberId || !encryptedAccessToken) {
      return null;
    }
    const accessToken = await decryptSecret(
      encryptedAccessToken,
      this.env.ENCRYPTION_KEY,
    );
    const adapter = createWhatsAppAdapter(this.env);
    const sent = await adapter.sendText({
      phoneNumberId,
      accessToken,
      to,
      body,
    });
    return sent.messageId;
  }

  async getState(): Promise<ThreadState> {
    return this.readStateRow();
  }

  async getMessages(limit = 50): Promise<ThreadMessage[]> {
    const safeLimit = Math.max(1, Math.min(limit, 500));
    const rows = this.ctx.storage.sql
      .exec<{
        id: string;
        role: MessageRole;
        content: string;
        message_type: string;
        external_message_id: string | null;
        created_at: string;
      }>(
        `SELECT id, role, content, message_type, external_message_id, created_at
         FROM (
           SELECT rowid AS _rowid, id, role, content, message_type, external_message_id, created_at
           FROM messages
           ORDER BY created_at DESC, rowid DESC
           LIMIT ?
         )
         ORDER BY created_at ASC, _rowid ASC`,
        safeLimit,
      )
      .toArray();
    return rows.map((row) => ({
      id: row.id,
      role: row.role,
      content: row.content,
      messageType: row.message_type,
      externalMessageId: row.external_message_id,
      createdAt: row.created_at,
    }));
  }

  async ingestMessage(input: IngestMessageInput): Promise<IngestMessageResult> {
    const existing = this.ctx.storage.sql
      .exec<{ id: string }>(
        "SELECT id FROM messages WHERE external_message_id = ? LIMIT 1",
        input.externalMessageId,
      )
      .toArray();
    if (existing.length > 0) {
      return { status: "duplicate", messageId: existing[0].id };
    }

    const createdAt = input.createdAt ?? new Date().toISOString();
    const state = this.upsertThreadState({
      tenantId: input.tenantId,
      customerPhone: input.customerPhone,
      customerName: input.customerName ?? undefined,
    });

    const messageId = crypto.randomUUID();
    const inboundMsg: ThreadMessage = {
      id: messageId,
      role: "customer",
      content: input.content,
      messageType: input.messageType,
      externalMessageId: input.externalMessageId,
      createdAt,
    };
    this.insertLocalMessage(inboundMsg);

    const convId = await this.upsertD1Conversation({
      tenantId: input.tenantId,
      customerPhone: input.customerPhone,
      customerName: state.customerName,
      mode: state.mode,
      handoffReason: state.handoffReason,
      lastMessagePreview: previewText(
        input.content || `[${input.messageType}]`,
      ),
      lastMessageAt: createdAt,
      unreadDelta: 1,
    });
    await this.persistD1Message(
      convId,
      input.tenantId,
      input.customerPhone,
      inboundMsg,
    );
    await incrementUsage(this.env.DB, input.tenantId, { inboundMessages: 1 });

    const tenant = await getTenantRow(this.env.DB, input.tenantId);
    if (!tenant || !tenant.isActive) {
      return { status: "tenant_inactive", messageId };
    }

    if (state.mode !== "ai") {
      return { status: "paused", messageId };
    }

    if (input.messageType !== "text" && input.messageType !== "interactive") {
      const month = currentMonthKey();
      if (tenant.monthlyMessageLimit !== null) {
        const usage = await getTenantUsage(this.env.DB, tenant.id, month);
        if (usage.outboundAiMessages >= tenant.monthlyMessageLimit) {
          return { status: "quota_exceeded", messageId };
        }
      }

      const fallback = tenant.nonTextFallbackMessage;
      const sentExternalId = await this.trySendWhatsAppText(
        tenant.whatsappPhoneNumberId,
        tenant.whatsappAccessTokenEnc,
        input.customerPhone,
        fallback,
      );

      const replyAt = new Date().toISOString();
      const replyMsg: ThreadMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: fallback,
        messageType: "text",
        externalMessageId: sentExternalId,
        createdAt: replyAt,
      };
      this.insertLocalMessage(replyMsg);
      await this.persistD1Message(
        convId,
        input.tenantId,
        input.customerPhone,
        replyMsg,
      );
      await this.upsertD1Conversation({
        tenantId: input.tenantId,
        customerPhone: input.customerPhone,
        customerName: state.customerName,
        mode: state.mode,
        handoffReason: state.handoffReason,
        lastMessagePreview: previewText(fallback),
        lastMessageAt: replyAt,
      });
      await incrementUsage(
        this.env.DB,
        tenant.id,
        { outboundAiMessages: 1 },
        month,
      );

      return { status: "non_text_replied", messageId };
    }

    this.ctx.storage.sql.exec(
      `INSERT OR IGNORE INTO pending_batch (external_message_id, content, message_type, created_at)
       VALUES (?, ?, ?, ?)`,
      input.externalMessageId,
      input.content,
      input.messageType,
      createdAt,
    );

    const debounceMs = Math.max(0, tenant.debounceMs ?? DEFAULT_DEBOUNCE_MS);
    const alarmAt = Date.now() + debounceMs;
    await this.ctx.storage.setAlarm(alarmAt);
    return { status: "queued", messageId, alarmAt };
  }

  async recordOwnerReply(input: RecordOwnerReplyInput): Promise<ThreadMessage> {
    await this.ctx.storage.deleteAlarm();
    this.ctx.storage.sql.exec("DELETE FROM pending_batch");

    const current = this.readStateRow();
    const reason = current.handoffReason ?? "manual_reply";
    const state = this.upsertThreadState({
      tenantId: input.tenantId,
      customerPhone: input.customerPhone,
      customerName: input.customerName ?? undefined,
      mode: "human_paused",
      handoffReason: reason,
    });

    const createdAt = new Date().toISOString();
    const replyMsg: ThreadMessage = {
      id: crypto.randomUUID(),
      role: "human_agent",
      content: input.body,
      messageType: "text",
      externalMessageId: input.externalMessageId ?? null,
      createdAt,
    };
    this.insertLocalMessage(replyMsg);

    const convId = await this.upsertD1Conversation({
      tenantId: input.tenantId,
      customerPhone: input.customerPhone,
      customerName: state.customerName,
      mode: "human_paused",
      handoffReason: reason,
      lastMessagePreview: previewText(input.body),
      lastMessageAt: createdAt,
      resetUnread: true,
    });
    await this.persistD1Message(
      convId,
      input.tenantId,
      input.customerPhone,
      replyMsg,
    );

    const usageDelta: { outboundHumanMessages: number; handoffs?: number } = {
      outboundHumanMessages: 1,
    };
    if (current.mode === "ai") {
      usageDelta.handoffs = 1;
    }
    await incrementUsage(this.env.DB, input.tenantId, usageDelta);

    return replyMsg;
  }

  async setMode(input: SetModeInput): Promise<ThreadState> {
    const previous = this.readStateRow();
    const nextReason =
      input.mode === "ai" ? null : (input.reason ?? previous.handoffReason ?? "manual");

    if (input.mode === "human_paused") {
      await this.ctx.storage.deleteAlarm();
      this.ctx.storage.sql.exec("DELETE FROM pending_batch");
    }

    const updated = this.upsertThreadState({
      tenantId: input.tenantId ?? previous.tenantId ?? undefined,
      customerPhone: input.customerPhone ?? previous.customerPhone ?? undefined,
      mode: input.mode,
      handoffReason: nextReason,
    });

    if (updated.tenantId && updated.customerPhone) {
      await this.upsertD1Conversation({
        tenantId: updated.tenantId,
        customerPhone: updated.customerPhone,
        customerName: updated.customerName,
        mode: updated.mode,
        handoffReason: updated.handoffReason,
        lastMessageAt: updated.updatedAt ?? new Date().toISOString(),
        resetUnread: input.mode === "human_paused",
      });
      if (previous.mode === "ai" && input.mode === "human_paused") {
        await incrementUsage(this.env.DB, updated.tenantId, { handoffs: 1 });
      }
    }

    return updated;
  }

  async alarm(): Promise<void> {
    // Drain pending_batch synchronously before any await so concurrent ingests cannot be lost.
    const batch = this.ctx.storage.sql
      .exec<{
        id: number;
        content: string;
        message_type: string;
        created_at: string;
      }>("SELECT id, content, message_type, created_at FROM pending_batch ORDER BY id ASC")
      .toArray();
    if (batch.length === 0) return;
    this.ctx.storage.sql.exec("DELETE FROM pending_batch");

    const state = this.readStateRow();
    if (state.mode !== "ai" || !state.tenantId || !state.customerPhone) {
      return;
    }

    const tenant = await getTenantRow(this.env.DB, state.tenantId);
    if (!tenant || !tenant.isActive) {
      return;
    }

    const combinedText = batch
      .map((item) => item.content.trim())
      .filter((text) => text.length > 0)
      .join("\n");
    if (!combinedText) return;

    const convId = conversationIdFor(state.tenantId, state.customerPhone);
    const keywords = parseHandoffKeywords(tenant.handoffKeywords);
    const matchedKeyword = findMatchedHandoffKeyword(combinedText, keywords);

    if (matchedKeyword) {
      const handoffReason = `keyword:${matchedKeyword}`;
      const handoffAt = new Date().toISOString();
      this.upsertThreadState({
        mode: "human_paused",
        handoffReason,
      });
      await this.upsertD1Conversation({
        tenantId: state.tenantId,
        customerPhone: state.customerPhone,
        customerName: state.customerName,
        mode: "human_paused",
        handoffReason,
        lastMessageAt: handoffAt,
      });
      await incrementUsage(this.env.DB, tenant.id, { handoffs: 1 });

      const sentExternalId = await this.trySendWhatsAppText(
        tenant.whatsappPhoneNumberId,
        tenant.whatsappAccessTokenEnc,
        state.customerPhone,
        HANDOFF_REPLY_DEFAULT,
      );

      const handoffMsg: ThreadMessage = {
        id: crypto.randomUUID(),
        role: "assistant",
        content: HANDOFF_REPLY_DEFAULT,
        messageType: "text",
        externalMessageId: sentExternalId,
        createdAt: handoffAt,
      };
      this.insertLocalMessage(handoffMsg);
      await this.persistD1Message(
        convId,
        state.tenantId,
        state.customerPhone,
        handoffMsg,
      );
      await this.upsertD1Conversation({
        tenantId: state.tenantId,
        customerPhone: state.customerPhone,
        customerName: state.customerName,
        mode: "human_paused",
        handoffReason,
        lastMessagePreview: previewText(HANDOFF_REPLY_DEFAULT),
        lastMessageAt: handoffAt,
      });
      await incrementUsage(this.env.DB, tenant.id, { outboundAiMessages: 1 });
      return;
    }

    const month = currentMonthKey();
    if (tenant.monthlyMessageLimit !== null) {
      const usage = await getTenantUsage(this.env.DB, tenant.id, month);
      if (usage.outboundAiMessages >= tenant.monthlyMessageLimit) {
        return;
      }
    }

    const retriever = new D1KnowledgeRetriever(this.env.DB);
    const kbDocs = await retriever.getContext(tenant.id, combinedText, 6);
    const history = await this.getMessages(MAX_HISTORY_MESSAGES);

    const aiMessages: ModelMessage[] = history.map((msg) => ({
      role: msg.role === "customer" ? "user" : "assistant",
      content: msg.content,
    }));

    if (this.readStateRow().mode !== "ai") {
      return;
    }

    const model = createLanguageModel({
      provider: tenant.aiProvider,
      model: tenant.aiModel,
      env: this.env,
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

    if (this.readStateRow().mode !== "ai") {
      return;
    }

    const replyText = result.text.trim();
    if (!replyText) return;

    const inputTokens = result.usage.inputTokens ?? 0;
    const outputTokens = result.usage.outputTokens ?? 0;
    const estimatedCostUsd = estimateCostUsd(
      tenant.aiProvider,
      tenant.aiModel,
      inputTokens,
      outputTokens,
    );

    const sentExternalId = await this.trySendWhatsAppText(
      tenant.whatsappPhoneNumberId,
      tenant.whatsappAccessTokenEnc,
      state.customerPhone,
      replyText,
    );

    const replyAt = new Date().toISOString();
    const assistantMsg: ThreadMessage = {
      id: crypto.randomUUID(),
      role: "assistant",
      content: replyText,
      messageType: "text",
      externalMessageId: sentExternalId,
      createdAt: replyAt,
    };
    this.insertLocalMessage(assistantMsg);
    await this.persistD1Message(
      convId,
      state.tenantId,
      state.customerPhone,
      assistantMsg,
    );
    const latestState = this.readStateRow();
    await this.upsertD1Conversation({
      tenantId: state.tenantId,
      customerPhone: state.customerPhone,
      customerName: latestState.customerName,
      mode: latestState.mode,
      handoffReason: latestState.handoffReason,
      lastMessagePreview: previewText(replyText),
      lastMessageAt: replyAt,
    });
    await incrementUsage(
      this.env.DB,
      tenant.id,
      {
        outboundAiMessages: 1,
        inputTokens,
        outputTokens,
        estimatedCostUsd,
      },
      month,
    );
  }
}
