import {
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  uniqueIndex,
} from "drizzle-orm/sqlite-core";

export const tenants = sqliteTable("tenants", {
  id: text("id").primaryKey(),
  name: text("name").notNull(),
  businessDescription: text("business_description"),
  systemPrompt: text("system_prompt"),
  aiProvider: text("ai_provider", {
    enum: ["deepseek", "google", "openai", "anthropic"],
  })
    .notNull()
    .default("deepseek"),
  aiModel: text("ai_model").notNull().default("deepseek-chat"),
  debounceMs: integer("debounce_ms").notNull().default(4000),
  handoffKeywords: text("handoff_keywords").notNull().default("[]"),
  nonTextFallbackMessage: text("non_text_fallback_message")
    .notNull()
    .default("Sorry, I can only read text messages right now. Please type your message."),
  whatsappPhoneNumberId: text("whatsapp_phone_number_id"),
  whatsappAccessTokenEnc: text("whatsapp_access_token_enc"),
  whatsappVerifyToken: text("whatsapp_verify_token").notNull(),
  whatsappAppSecretEnc: text("whatsapp_app_secret_enc"),
  isActive: integer("is_active", { mode: "boolean" }).notNull().default(true),
  monthlyMessageLimit: integer("monthly_message_limit"),
  createdAt: text("created_at").notNull(),
  updatedAt: text("updated_at").notNull(),
});

export const knowledgeDocs = sqliteTable(
  "knowledge_docs",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    content: text("content").notNull(),
    category: text("category").notNull().default("general"),
    createdAt: text("created_at").notNull(),
    updatedAt: text("updated_at").notNull(),
  },
  (table) => [index("knowledge_docs_tenant_id_idx").on(table.tenantId)],
);

export const conversations = sqliteTable(
  "conversations",
  {
    id: text("id").primaryKey(),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerPhone: text("customer_phone").notNull(),
    customerName: text("customer_name"),
    mode: text("mode", { enum: ["ai", "human_paused"] }).notNull().default("ai"),
    handoffReason: text("handoff_reason"),
    lastMessagePreview: text("last_message_preview"),
    lastMessageAt: text("last_message_at").notNull(),
    unreadCount: integer("unread_count").notNull().default(0),
  },
  (table) => [
    uniqueIndex("conversations_tenant_phone_idx").on(
      table.tenantId,
      table.customerPhone,
    ),
  ],
);

export const messages = sqliteTable(
  "messages",
  {
    id: text("id").primaryKey(),
    conversationId: text("conversation_id")
      .notNull()
      .references(() => conversations.id, { onDelete: "cascade" }),
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    customerPhone: text("customer_phone").notNull(),
    role: text("role", { enum: ["customer", "assistant", "human_agent"] }).notNull(),
    content: text("content").notNull(),
    messageType: text("message_type").notNull().default("text"),
    externalMessageId: text("external_message_id"),
    createdAt: text("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("messages_tenant_external_id_idx").on(
      table.tenantId,
      table.externalMessageId,
    ),
    index("messages_tenant_phone_created_idx").on(
      table.tenantId,
      table.customerPhone,
      table.createdAt,
    ),
  ],
);

export const usageMonthly = sqliteTable(
  "usage_monthly",
  {
    tenantId: text("tenant_id")
      .notNull()
      .references(() => tenants.id, { onDelete: "cascade" }),
    month: text("month").notNull(),
    inboundMessages: integer("inbound_messages").notNull().default(0),
    outboundAiMessages: integer("outbound_ai_messages").notNull().default(0),
    outboundHumanMessages: integer("outbound_human_messages").notNull().default(0),
    handoffs: integer("handoffs").notNull().default(0),
    inputTokens: integer("input_tokens").notNull().default(0),
    outputTokens: integer("output_tokens").notNull().default(0),
    estimatedCostUsd: real("estimated_cost_usd").notNull().default(0),
  },
  (table) => [primaryKey({ columns: [table.tenantId, table.month] })],
);

export type TenantRow = typeof tenants.$inferSelect;
export type KnowledgeDocRow = typeof knowledgeDocs.$inferSelect;
export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type UsageMonthlyRow = typeof usageMonthly.$inferSelect;
