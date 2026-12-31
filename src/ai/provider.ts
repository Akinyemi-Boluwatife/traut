import { createAnthropic } from "@ai-sdk/anthropic";
import { createDeepSeek } from "@ai-sdk/deepseek";
import { createGoogleGenerativeAI } from "@ai-sdk/google";
import { createOpenAI } from "@ai-sdk/openai";
import type { LanguageModel } from "ai";
import type { AiProvider, Env } from "../types.ts";

export interface ModelRequest {
  provider: AiProvider;
  model: string;
  env: Env;
}

export type ModelFactoryOverride = (request: ModelRequest) => LanguageModel;

let modelFactoryOverride: ModelFactoryOverride | null = null;

export function setModelFactoryOverride(
  override: ModelFactoryOverride | null,
): void {
  modelFactoryOverride = override;
}

function resolveGatewayBaseUrl(
  provider: AiProvider,
  env: Env,
): string | undefined {
  const providerOverride: Record<AiProvider, string | undefined> = {
    deepseek: env.DEEPSEEK_BASE_URL,
    google: env.GOOGLE_BASE_URL,
    openai: env.OPENAI_BASE_URL,
    anthropic: env.ANTHROPIC_BASE_URL,
  };

  if (providerOverride[provider]) {
    return providerOverride[provider].replace(/\/+$/, "");
  }

  if (!env.AI_GATEWAY_BASE_URL) {
    return undefined;
  }

  const base = env.AI_GATEWAY_BASE_URL.replace(/\/+$/, "");
  const suffixMap: Record<AiProvider, string> = {
    deepseek: "deepseek",
    google: "google-ai-studio/v1beta",
    openai: "openai",
    anthropic: "anthropic",
  };
  const suffix = suffixMap[provider];
  return base.endsWith(`/${suffix}`) ? base : `${base}/${suffix}`;
}

export function createLanguageModel(request: ModelRequest): LanguageModel {
  if (modelFactoryOverride) {
    return modelFactoryOverride(request);
  }

  const { provider, model, env } = request;
  const baseURL = resolveGatewayBaseUrl(provider, env);

  switch (provider) {
    case "deepseek": {
      if (!env.DEEPSEEK_API_KEY) {
        throw new Error("DEEPSEEK_API_KEY is not configured");
      }
      const deepseek = createDeepSeek({
        apiKey: env.DEEPSEEK_API_KEY,
        ...(baseURL ? { baseURL } : {}),
      });
      return deepseek(model);
    }
    case "google": {
      if (!env.GOOGLE_GENERATIVE_AI_API_KEY) {
        throw new Error("GOOGLE_GENERATIVE_AI_API_KEY is not configured");
      }
      const google = createGoogleGenerativeAI({
        apiKey: env.GOOGLE_GENERATIVE_AI_API_KEY,
        ...(baseURL ? { baseURL } : {}),
      });
      return google(model);
    }
    case "openai": {
      if (!env.OPENAI_API_KEY) {
        throw new Error("OPENAI_API_KEY is not configured");
      }
      const openai = createOpenAI({
        apiKey: env.OPENAI_API_KEY,
        ...(baseURL ? { baseURL } : {}),
      });
      return openai(model);
    }
    case "anthropic": {
      if (!env.ANTHROPIC_API_KEY) {
        throw new Error("ANTHROPIC_API_KEY is not configured");
      }
      const anthropic = createAnthropic({
        apiKey: env.ANTHROPIC_API_KEY,
        ...(baseURL ? { baseURL } : {}),
      });
      return anthropic(model);
    }
  }
}

interface ModelPricePerMillion {
  input: number;
  output: number;
}

const DEFAULT_PROVIDER_PRICING: Record<AiProvider, ModelPricePerMillion> = {
  deepseek: { input: 0.27, output: 1.1 },
  google: { input: 0.3, output: 2.5 },
  openai: { input: 0.4, output: 1.6 },
  anthropic: { input: 3.0, output: 15.0 },
};

const MODEL_PRICING: Record<string, ModelPricePerMillion> = {
  "deepseek-chat": { input: 0.27, output: 1.1 },
  "deepseek-reasoner": { input: 0.55, output: 2.19 },
  "gemini-2.5-flash": { input: 0.3, output: 2.5 },
  "gemini-2.5-pro": { input: 1.25, output: 10.0 },
  "gpt-4o-mini": { input: 0.15, output: 0.6 },
  "gpt-4o": { input: 2.5, output: 10.0 },
  "gpt-4.1-mini": { input: 0.4, output: 1.6 },
  "claude-3-5-haiku-latest": { input: 0.8, output: 4.0 },
  "claude-sonnet-4-0": { input: 3.0, output: 15.0 },
};

export function estimateCostUsd(
  provider: AiProvider,
  model: string,
  inputTokens: number,
  outputTokens: number,
): number {
  const rate = MODEL_PRICING[model] ?? DEFAULT_PROVIDER_PRICING[provider];
  const cost =
    (Math.max(0, inputTokens) / 1_000_000) * rate.input +
    (Math.max(0, outputTokens) / 1_000_000) * rate.output;
  return Number(cost.toFixed(6));
}
