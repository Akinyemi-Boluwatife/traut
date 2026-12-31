# Security Policy

## Reporting a Vulnerability

Do not open public issues for security vulnerabilities. Report suspected issues privately to the repository maintainer via GitHub Security Advisories on this repository.

Include a clear description of the issue, affected endpoints or files, reproduction steps, and potential impact.

## Security Model

- All `/v1/*` routes require `Authorization: Bearer <ENGINE_API_KEY>` checked via SHA-256 digest `crypto.subtle.timingSafeEqual`.
- Inbound Meta webhooks on `POST /webhooks/whatsapp/:tenantId` require a valid `X-Hub-Signature-256` HMAC-SHA256 signature computed with the tenant's encrypted app secret.
- Stored tenant WhatsApp access tokens and app secrets are encrypted at rest with AES-GCM (256-bit key, random 12-byte IV) via `ENCRYPTION_KEY`.
- Never commit `.env*` or `.dev.vars` files or real credentials.
