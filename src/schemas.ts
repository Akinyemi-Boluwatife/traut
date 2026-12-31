import { z } from "zod";
import { currentMonthKey } from "./db/usage.ts";

export const aiProviderSchema = z.enum(["deepseek", "google", "openai", "anthropic"]);
export const monthQuerySchema = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/);

export const createTenantSchema = z.object({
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

export const updateTenantSchema = z.object({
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

export const createKbSchema = z.object({
  id: z.string().min(1).max(128).optional(),
  title: z.string().min(1).max(300),
  content: z.string().min(1).max(50000),
  category: z.string().min(1).max(100).default("general"),
});

export const updateKbSchema = z.object({
  title: z.string().min(1).max(300).optional(),
  content: z.string().min(1).max(50000).optional(),
  category: z.string().min(1).max(100).optional(),
});

export const ownerReplySchema = z.object({
  body: z.string().min(1).max(4096),
});

export const setModeSchema = z.object({
  mode: z.enum(["ai", "human_paused"]),
  reason: z.string().max(500).optional(),
});

export const simulateSchema = z.object({
  message: z.string().min(1).max(4000),
  history: z
    .array(
      z.object({
        role: z.enum(["customer", "assistant"]),
        content: z.string().min(1).max(4000),
      }),
    )
    .max(40)
    .optional(),
});

export function resolveMonth(raw: string | undefined): string | null {
  if (!raw) return currentMonthKey();
  const parsed = monthQuerySchema.safeParse(raw);
  return parsed.success ? parsed.data : null;
}
