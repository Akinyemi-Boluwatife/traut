export type WhatsAppMessageType =
  | "text"
  | "audio"
  | "image"
  | "video"
  | "document"
  | "sticker"
  | "location"
  | "interactive"
  | "reaction"
  | "unknown";

export interface IncomingMessage {
  externalMessageId: string;
  from: string;
  customerName: string | null;
  timestamp: string;
  type: WhatsAppMessageType;
  text: string | null;
  raw: Record<string, unknown>;
}

export interface MessageStatusUpdate {
  externalMessageId: string;
  recipientId: string;
  status: string;
  timestamp: string;
}

export interface NormalizedWebhookEvent {
  phoneNumberId: string | null;
  messages: IncomingMessage[];
  statuses: MessageStatusUpdate[];
}

export interface WebhookVerifyParams {
  mode: string | null;
  verifyToken: string | null;
  challenge: string | null;
}

export interface SendTextInput {
  phoneNumberId: string;
  accessToken: string;
  to: string;
  body: string;
}

export interface SendTextResult {
  messageId: string | null;
}

export interface MarkAsReadInput {
  phoneNumberId: string;
  accessToken: string;
  messageId: string;
}

export interface VerifyCredentialsInput {
  phoneNumberId: string;
  accessToken: string;
}

export interface VerifyCredentialsResult {
  ok: boolean;
  displayPhoneNumber?: string;
  verifiedName?: string;
  error?: string;
}

export interface WhatsAppAdapter {
  verifyWebhook(
    params: WebhookVerifyParams,
    expectedVerifyToken: string,
  ): Promise<string | null>;
  verifySignature(
    rawBody: string,
    signatureHeader: string | null,
    appSecret: string,
  ): Promise<boolean>;
  parseWebhook(payload: unknown): NormalizedWebhookEvent[];
  sendText(input: SendTextInput): Promise<SendTextResult>;
  markAsRead(input: MarkAsReadInput): Promise<void>;
  verifyCredentials(input: VerifyCredentialsInput): Promise<VerifyCredentialsResult>;
}
