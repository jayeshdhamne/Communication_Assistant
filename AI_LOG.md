# AI_LOG.md — SOW 00-04: Communication Assistant

Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

This log records AI-assisted design, implementation, and verification steps as they happen. No secrets, API keys, tokens, or private phone numbers are ever recorded here or passed to AI tools.

## 2026-12-11
- **Setup & Spec Preservation**: Saved all 7 supplied contract files verbatim under `specs/`.
- **Spec Cross-Check**: Verified JSON syntax for all 5 supplied JSON files and verified that all 7 `knowledge` items in `specs/lotus-front-desk.receptionist-template.json` match the 7 `facts` in `specs/lotus-ai-works.business.json` word-for-word.
- **Deliverable 1 (`communication-assistant.openapi.yaml`)**: Authored `communication-assistant.openapi.yaml` (OpenAPI 3.1.0, Draft 2020-12 dialect) in the style of `specs/instantiation.openapi.yaml`, defining all 13 operations from the SOW 00-04 Operations table, `Idempotency-Key` support, owner-only approval annotations, and RFC 9457 `Problem` responses.
- **EC2 Environment Prep**: Backed up SOW 3 (`~/backups/sow3-backup-2026-12-10.tar.gz`), stopped `telephony` PM2 process to free port 3000, upgraded EC2 to Node `v22.24.0`, started `safi-clickhouse` (`clickhouse/clickhouse-server:24.8-alpine`) and created the `events` table, unpublished all 3 SOW 3 n8n workflows, and added the `standard` model profile to LiteLLM (`safi-litellm`).
- **Backend & Gateway Stub (`src/`, `db/`)**:
  - Added `db/schema.sql` for the isolated `lotus-ai-communication-assistant` Supabase database with RLS enabled.
  - Built TypeScript + Ajv Draft 2020-12 backend implementing all 13 operations, AES-256-GCM encryption for Telnyx keys, Ed25519 Telnyx webhook signature verification, secret/phone-number leak guards (`secret-found`, `rule-violation`), daily call/cost/minute limits, ClickHouse `events` validation & insertion, and a local `instantiation.openapi.yaml` Gateway stub (`src/gateway-stub.ts`).
  - Caught and handled `lotus-front-desk.receptionist-template.json` fact #7 containing Lotus AI Works' public contact phone number (`+1 408-465-7878`) while rejecting all non-business phone numbers in Templates, Gateway payloads, and events.
- **Workshop UI (`web/`)**: Built React + Vite + `@assistant-ui/react` Workshop app with Supabase Auth sign-in, dedicated `connect_telnyx` form, Template registration, agreed test callers list, human-only Approve/Reject panels, and LiteLLM `standard` tool-calling chat.
- **n8n Workflow (`n8n/book_consultation.workflow.json`)**: Exported SOW 00-04 booking workflow targeting `http://calnode:3000/v1/bookings` with `free-consultation` and `America/Los_Angeles` defaults.
- **Tests (`tests/sow4.test.ts`) & Docs (`README.md`)**: Wrote Vitest tests covering `A01`, `A03`, `A04`, `A05`, `A06`, `A07` (3 rule-breaking tests), `A16`, `A17`, `A18`, `A19`, `A22`, `A24`, `A25`, and `A26`, plus `README.md` with open-source preamble and 1-page usage guide.
- **EC2 Deployment & Verification**: Fixed YAML quoting, Express v5 parameter typing, and AI-disclosure regex; ran `npm run validate:specs`, `npm run build`, and `npm test` (7/7 tests passing) on EC2 Node `v22.24.0`; imported/published `sow4BookConsult1` in `safi-n8n`; verified Calnode `free-consultation` slots and LiteLLM `standard` profile; started `sow4-gateway-stub` and `sow4-service` in PM2 behind Caddy (`https://52.206.54.6.sslip.io/health`); added `call_control_id` context resolution for live Telnyx `book_consultation` and `transfer_call` tool calls and inbound `call.answered` assistant start.
