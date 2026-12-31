import type { ChatThreadDO } from "./do/chat-thread.ts";

export type AiProvider = "deepseek" | "google" | "openai" | "anthropic";
export type ConversationMode = "ai" | "human_paused";
export type MessageRole = "customer" | "assistant" | "human_agent";

export interface Env {
  DB: D1Database;
  CHAT_THREAD: DurableObjectNamespace<ChatThreadDO>;
  ENGINE_API_KEY: string;
  ENCRYPTION_KEY: string;
  DEEPSEEK_API_KEY?: string;
  GOOGLE_GENERATIVE_AI_API_KEY?: string;
  OPENAI_API_KEY?: string;
  ANTHROPIC_API_KEY?: string;
  AI_GATEWAY_BASE_URL?: string;
  DEEPSEEK_BASE_URL?: string;
  GOOGLE_BASE_URL?: string;
  OPENAI_BASE_URL?: string;
  ANTHROPIC_BASE_URL?: string;
  WHATSAPP_API_BASE_URL?: string;
  WHATSAPP_API_VERSION?: string;
}

export interface TenantPublic {
  id: string;
  name: string;
  businessDescription: string | null;
  systemPrompt: string | null;
  aiProvider: AiProvider;
  aiModel: string;
  debounceMs: number;
  handoffKeywords: string[];
  nonTextFallbackMessage: string;
  whatsappPhoneNumberId: string | null;
  hasAccessToken: boolean;
  whatsappVerifyToken: string;
  hasAppSecret: boolean;
  isActive: boolean;
  monthlyMessageLimit: number | null;
  createdAt: string;
  updatedAt: string;
}

export interface UsageMetrics {
  month: string;
  inboundMessages: number;
  outboundAiMessages: number;
  outboundHumanMessages: number;
  handoffs: number;
  inputTokens: number;
  outputTokens: number;
  estimatedCostUsd: number;
}
