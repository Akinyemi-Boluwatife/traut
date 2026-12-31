import { timingSafeEqualString, verifyHmacSha256Hex } from "../../crypto/secrets.ts";
import type { Env } from "../../types.ts";
import type {
  IncomingMessage,
  MarkAsReadInput,
  MessageStatusUpdate,
  NormalizedWebhookEvent,
  SendTextInput,
  SendTextResult,
  VerifyCredentialsInput,
  VerifyCredentialsResult,
  WebhookVerifyParams,
  WhatsAppAdapter,
  WhatsAppMessageType,
} from "./types.ts";

const KNOWN_MESSAGE_TYPES = new Set<WhatsAppMessageType>([
  "text",
  "audio",
  "image",
  "video",
  "document",
  "sticker",
  "location",
  "interactive",
  "reaction",
]);

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function asString(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function normalizeMessageType(rawType: string | null): WhatsAppMessageType {
  if (rawType && KNOWN_MESSAGE_TYPES.has(rawType as WhatsAppMessageType)) {
    return rawType as WhatsAppMessageType;
  }
  return "unknown";
}

function extractTimestamp(rawTimestamp: unknown): string {
  const str = asString(rawTimestamp);
  if (!str) return new Date().toISOString();
  const seconds = Number(str);
  if (Number.isFinite(seconds) && seconds > 0) {
    return new Date(seconds * 1000).toISOString();
  }
  return new Date().toISOString();
}

function extractText(msg: Record<string, unknown>, type: WhatsAppMessageType): string | null {
  if (type === "text") {
    const textObj = asRecord(msg.text);
    return asString(textObj?.body);
  }
  if (type === "interactive") {
    const interactive = asRecord(msg.interactive);
    const buttonReply = asRecord(interactive?.button_reply);
    const listReply = asRecord(interactive?.list_reply);
    return asString(buttonReply?.title) ?? asString(listReply?.title);
  }
  return null;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 15_000;

export interface CloudApiAdapterOptions {
  apiBaseUrl?: string;
  apiVersion?: string;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export class CloudApiAdapter implements WhatsAppAdapter {
  private readonly apiBaseUrl: string;
  private readonly apiVersion: string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: CloudApiAdapterOptions = {}) {
    this.apiBaseUrl = (options.apiBaseUrl ?? "https://graph.facebook.com").replace(
      /\/+$/,
      "",
    );
    this.apiVersion = options.apiVersion ?? "v22.0";
    this.fetchImpl = options.fetchImpl ?? fetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async verifyWebhook(
    params: WebhookVerifyParams,
    expectedVerifyToken: string,
  ): Promise<string | null> {
    if (
      params.mode !== "subscribe" ||
      !params.verifyToken ||
      !params.challenge ||
      !expectedVerifyToken
    ) {
      return null;
    }
    const matches = await timingSafeEqualString(
      params.verifyToken,
      expectedVerifyToken,
    );
    return matches ? params.challenge : null;
  }

  async verifySignature(
    rawBody: string,
    signatureHeader: string | null,
    appSecret: string,
  ): Promise<boolean> {
    if (!signatureHeader || !appSecret) return false;
    const prefix = "sha256=";
    if (!signatureHeader.toLowerCase().startsWith(prefix)) return false;
    const signatureHex = signatureHeader.slice(prefix.length).trim();
    if (!/^[0-9a-f]{64}$/i.test(signatureHex)) return false;
    return verifyHmacSha256Hex(rawBody, signatureHex, appSecret);
  }

  parseWebhook(payload: unknown): NormalizedWebhookEvent[] {
    const root = asRecord(payload);
    if (!root || !Array.isArray(root.entry)) return [];

    const events: NormalizedWebhookEvent[] = [];

    for (const rawEntry of root.entry) {
      const entry = asRecord(rawEntry);
      if (!entry || !Array.isArray(entry.changes)) continue;

      for (const rawChange of entry.changes) {
        const change = asRecord(rawChange);
        const value = asRecord(change?.value);
        if (!value) continue;

        const metadata = asRecord(value.metadata);
        const phoneNumberId = asString(metadata?.phone_number_id);

        const contactNames = new Map<string, string>();
        if (Array.isArray(value.contacts)) {
          for (const rawContact of value.contacts) {
            const contact = asRecord(rawContact);
            const waId = asString(contact?.wa_id);
            const profile = asRecord(contact?.profile);
            const name = asString(profile?.name);
            if (waId && name) {
              contactNames.set(waId, name);
            }
          }
        }

        const messages: IncomingMessage[] = [];
        if (Array.isArray(value.messages)) {
          for (const rawMsg of value.messages) {
            const msg = asRecord(rawMsg);
            if (!msg) continue;
            const externalMessageId = asString(msg.id);
            const from = asString(msg.from);
            if (!externalMessageId || !from) continue;

            const type = normalizeMessageType(asString(msg.type));
            messages.push({
              externalMessageId,
              from,
              customerName: contactNames.get(from) ?? null,
              timestamp: extractTimestamp(msg.timestamp),
              type,
              text: extractText(msg, type),
              raw: msg,
            });
          }
        }

        const statuses: MessageStatusUpdate[] = [];
        if (Array.isArray(value.statuses)) {
          for (const rawStatus of value.statuses) {
            const st = asRecord(rawStatus);
            if (!st) continue;
            const externalMessageId = asString(st.id);
            const recipientId = asString(st.recipient_id);
            const status = asString(st.status);
            if (!externalMessageId || !recipientId || !status) continue;

            statuses.push({
              externalMessageId,
              recipientId,
              status,
              timestamp: extractTimestamp(st.timestamp),
            });
          }
        }

        if (messages.length > 0 || statuses.length > 0) {
          events.push({ phoneNumberId, messages, statuses });
        }
      }
    }

    return events;
  }

  async sendText(input: SendTextInput): Promise<SendTextResult> {
    const url = `${this.apiBaseUrl}/${this.apiVersion}/${encodeURIComponent(input.phoneNumberId)}/messages`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        recipient_type: "individual",
        to: input.to,
        type: "text",
        text: { body: input.body },
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `WhatsApp sendText failed (${response.status}): ${errorText.slice(0, 300)}`,
      );
    }

    const body = (await response.json().catch(() => null)) as
      | { messages?: Array<{ id?: string }> }
      | null;
    const messageId = body?.messages?.[0]?.id ?? null;
    return { messageId };
  }

  async markAsRead(input: MarkAsReadInput): Promise<void> {
    const url = `${this.apiBaseUrl}/${this.apiVersion}/${encodeURIComponent(input.phoneNumberId)}/messages`;
    const response = await this.fetchImpl(url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${input.accessToken}`,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({
        messaging_product: "whatsapp",
        status: "read",
        message_id: input.messageId,
      }),
      signal: AbortSignal.timeout(this.timeoutMs),
    });

    if (!response.ok) {
      const errorText = await response.text().catch(() => "");
      throw new Error(
        `WhatsApp markAsRead failed (${response.status}): ${errorText.slice(0, 300)}`,
      );
    }
  }

  async verifyCredentials(
    input: VerifyCredentialsInput,
  ): Promise<VerifyCredentialsResult> {
    const url = `${this.apiBaseUrl}/${this.apiVersion}/${encodeURIComponent(input.phoneNumberId)}?fields=id,display_phone_number,verified_name`;
    let response: Response;
    try {
      response = await this.fetchImpl(url, {
        method: "GET",
        headers: {
          Authorization: `Bearer ${input.accessToken}`,
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      return {
        ok: false,
        error: error instanceof Error ? error.message : "Network error",
      };
    }

    const body = (await response.json().catch(() => undefined)) as
      | {
          id?: string;
          display_phone_number?: string;
          verified_name?: string;
          error?: { message?: string };
        }
      | undefined;

    if (!response.ok) {
      return {
        ok: false,
        error:
          body?.error?.message ??
          `Meta Graph API returned status ${response.status}`,
      };
    }

    if (!body) {
      return {
        ok: false,
        error: "Invalid JSON response from Meta Graph API",
      };
    }

    return {
      ok: true,
      ...(body.display_phone_number
        ? { displayPhoneNumber: body.display_phone_number }
        : {}),
      ...(body.verified_name ? { verifiedName: body.verified_name } : {}),
    };
  }
}

export function createWhatsAppAdapter(
  env: Pick<Env, "WHATSAPP_API_BASE_URL" | "WHATSAPP_API_VERSION">,
): CloudApiAdapter {
  return new CloudApiAdapter({
    apiBaseUrl: env.WHATSAPP_API_BASE_URL,
    apiVersion: env.WHATSAPP_API_VERSION,
  });
}

export const defaultWhatsAppAdapter = new CloudApiAdapter();
