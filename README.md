# traut

Self-hostable WhatsApp AI agent engine built on Cloudflare Workers, Hono, Drizzle ORM, D1, SQLite FTS5, and Durable Objects.

## Architecture

- **Worker API (`src/index.ts`)**: Hono HTTP router serving `/health`, Meta WhatsApp webhooks (`/webhooks/whatsapp/:tenantId`), and authenticated tenant/KB/conversation/usage APIs (`/v1/*`).
- **WhatsApp Adapter (`src/adapters/whatsapp/`)**: `WhatsAppAdapter` interface with a Meta Cloud API implementation covering webhook challenge verification, HMAC-SHA256 `X-Hub-Signature-256` verification, inbound message normalization (text and non-text types), and outbound Graph API `sendText` / `markAsRead`.
- **Thread Coordination (`src/do/chat-thread.ts`)**: One SQLite-backed `ChatThreadDO` Durable Object per `(tenantId, customerPhone)` pair. Deduplicates inbound messages by `externalMessageId`, replies to non-text messages with a configured fallback, batches rapid text messages via Durable Object alarms (`debounceMs`, default `4000`), enforces handoff keywords and monthly quotas, retrieves KB context, invokes the AI SDK, and persists replies and usage to both DO SQLite and D1.
- **Knowledge Base (`src/kb/retriever.ts`)**: D1 + SQLite FTS5 virtual table (`knowledge_docs_fts`) kept in sync via SQLite triggers. Falls back to returning all tenant KB documents when a tenant's corpus is smaller than 8,000 characters.
- **Multi-Provider AI (`src/ai/provider.ts`)**: Vercel AI SDK factory supporting DeepSeek (default), Google, OpenAI, and Anthropic, with optional Cloudflare AI Gateway base URL routing and token cost estimation.
- **Secrets (`src/crypto/secrets.ts`)**: Web Crypto AES-GCM encryption for stored tenant WhatsApp tokens and app secrets, plus constant-time SHA-256 digest comparison for bearer tokens, verify tokens, and webhook signatures.

## API Endpoints

- `GET /health`: unauthenticated health check.
- `GET /webhooks/whatsapp/:tenantId`: Meta webhook challenge verification.
- `POST /webhooks/whatsapp/:tenantId`: HMAC-SHA256 verified Meta webhook ingestion.
- All `/v1/*` routes require `Authorization: Bearer <ENGINE_API_KEY>`:
  - `POST/GET /v1/tenants`, `GET/PATCH/DELETE /v1/tenants/:tenantId`
  - `POST /v1/tenants/:tenantId/simulate`: dry-run agent test (handoff keywords, KB retrieval, AI reply, token/cost estimate) with no WhatsApp send, DO mutation, or quota increment.
  - `POST /v1/tenants/:tenantId/whatsapp/test`: verifies stored WhatsApp phone number ID and access token against the Meta Graph API.
  - `GET/POST /v1/tenants/:tenantId/kb`, `PATCH/DELETE /v1/tenants/:tenantId/kb/:docId`, `GET /v1/tenants/:tenantId/kb/search?q=<query>&limit=<n>`
  - `GET /v1/tenants/:tenantId/conversations`, `GET /v1/tenants/:tenantId/conversations/:customerPhone/messages`
  - `POST /v1/tenants/:tenantId/conversations/:customerPhone/reply`, `POST /v1/tenants/:tenantId/conversations/:customerPhone/mode`
  - `GET /v1/tenants/:tenantId/usage?month=YYYY-MM`, `GET /v1/usage/summary?month=YYYY-MM`

## Environment Variables

Copy `.dev.vars.example` to `.dev.vars` for local development.

| Variable | Required | Description |
| --- | --- | --- |
| `ENGINE_API_KEY` | Yes | Bearer token required on all `/v1/*` routes |
| `ENCRYPTION_KEY` | Yes | Base64-encoded 32-byte key for AES-GCM encryption of tenant secrets (`openssl rand -base64 32`) |
| `DEEPSEEK_API_KEY` | Optional | API key for `aiProvider: "deepseek"` |
| `GOOGLE_GENERATIVE_AI_API_KEY` | Optional | API key for `aiProvider: "google"` |
| `OPENAI_API_KEY` | Optional | API key for `aiProvider: "openai"` |
| `ANTHROPIC_API_KEY` | Optional | API key for `aiProvider: "anthropic"` |
| `AI_GATEWAY_BASE_URL` | Optional | Cloudflare AI Gateway base URL applied across providers unless overridden |
| `DEEPSEEK_BASE_URL` | Optional | Provider-specific base URL override |
| `GOOGLE_BASE_URL` | Optional | Provider-specific base URL override |
| `OPENAI_BASE_URL` | Optional | Provider-specific base URL override |
| `ANTHROPIC_BASE_URL` | Optional | Provider-specific base URL override |
| `WHATSAPP_API_BASE_URL` | Optional | Meta Graph API base URL (default `https://graph.facebook.com`) |
| `WHATSAPP_API_VERSION` | Optional | Meta Graph API version (default `v22.0`) |

## Local Development

```bash
npm install
cp .dev.vars.example .dev.vars
# Edit .dev.vars and set ENGINE_API_KEY and ENCRYPTION_KEY
npm run db:migrate:local
npm run dev
```

## Testing and Typechecking

```bash
npm run typecheck
npm test
```

## Database Migrations

Schema definitions live in `src/db/schema.ts`, and SQL migrations live in `drizzle/`.

```bash
npm run db:generate
npm run db:migrate:local
```

Note: `monthlyMessageLimit` caps `outboundAiMessages` per UTC calendar month (`YYYY-MM`).

## Deploy with `cf`

1. Create a D1 database and update `cloudflare.config.ts` with its `id` if desired:
   ```bash
   cf d1 create traut-db
   ```
2. Apply migrations to the remote D1 database:
   ```bash
   cf d1 migrations apply traut-db
   ```
3. Deploy the Worker and upload secrets:
   ```bash
   cf deploy --secrets-file .dev.vars
   ```

## License

MIT
