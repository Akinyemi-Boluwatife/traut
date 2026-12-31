# Contributing to traut

Contributions are welcome. Keep changes focused, typed, and covered by tests running in the Workers runtime.

## Local Development

```bash
npm install
cp .dev.vars.example .dev.vars
npm run db:migrate:local
npm run dev
```

Before opening a pull request, run:

```bash
npm run typecheck
npm test
npm run build
```

## Adding a Messaging Adapter

Messaging channels implement the `WhatsAppAdapter` interface in `src/adapters/whatsapp/types.ts`:

- `verifyWebhook(params, expectedVerifyToken)`: validates webhook subscription challenges using constant-time comparison.
- `verifySignature(rawBody, signatureHeader, appSecret)`: validates webhook HMAC-SHA256 signatures before parsing payloads.
- `parseWebhook(payload)`: normalizes incoming webhook payloads into `NormalizedWebhookEvent[]`, preserving text and non-text message types.
- `sendText(input)`: sends an outbound text message and returns `{ messageId }`.
- `markAsRead(input)`: marks an inbound message as read.
- `verifyCredentials(input)`: checks API credentials without throwing on provider errors and returns `{ ok, displayPhoneNumber?, verifiedName?, error? }`.

Follow `src/adapters/whatsapp/cloud-api.ts` as the reference implementation. Do not log or persist plaintext access tokens or app secrets; encrypt stored credentials with `src/crypto/secrets.ts`.

## Pull Requests

- Keep commit messages and PR descriptions concise.
- Add or update Vitest tests in `test/` for behavior changes.
- Ensure CI passes before requesting review.
