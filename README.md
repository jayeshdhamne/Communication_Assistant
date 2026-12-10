# Communication Assistant (SOW 00-04)

Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

## Open Source Components Preamble
Used exactly as published and never modified:
- `node` (v22.x) — MIT License
- `typescript` (^5.7.2) — Apache-2.0 License
- `express` (^4.21.2) — MIT License
- `ajv` (^8.17.1) & `ajv-formats` (^3.0.1) — MIT License
- `canonicalize` (^2.0.0) — Apache-2.0 License
- `pg` (^8.13.3) — MIT License
- `@supabase/supabase-js` (^2.49.1) — MIT License
- `uuid` (^11.1.0) — MIT License
- `js-yaml` (^4.1.0) — MIT License
- `dotenv` (^16.4.7) — BSD-2-Clause License
- `react` & `react-dom` (^18.3.1) — MIT License
- `@assistant-ui/react` (^0.7.90) — MIT License
- `lucide-react` (^0.469.0) — ISC License
- `vite` (^6.0.6) & `@vitejs/plugin-react` (^4.3.4) — MIT License
- `vitest` (^2.1.8) & `tsx` (^4.19.2) — MIT License

---

## One-Page Guide to Using the Service

1. **Sign In**: Open the Workshop UI and sign in with your Supabase Auth email/password. Each signed-in owner only sees their own receptionists, changes, test callers, and call records.
2. **Connect Telnyx**: In **1. Connect Telnyx**, enter your Telnyx API v2 key, Ed25519 public key, and test phone number. Credentials are encrypted at rest and never enter chat, Templates, events, or logs.
3. **Register a Template**: In **2. Register Receptionist Template**, upload or paste `specs/lotus-front-desk.receptionist-template.json` and click **Register Template**.
4. **Add Agreed Test Callers**: In **3. Agreed Test Callers**, add the people who agreed in writing to call and be called. Calls from unlisted numbers receive a one-sentence test-line notice and end.
5. **Create & Operate Receptionists in Workshop Chat**: Ask the Workshop AI to create a receptionist from your registered Template GUID, inspect call records (`list_calls` / `get_call`), propose a greeting/knowledge change (`propose_change`), or request an outbound call (`request_outbound_call`).
6. **Approve or Reject (Human-Only)**: Pending changes and outbound call requests appear under **4. Owner Approvals**. Only clicking **Approve** or **Reject** moves a change live (creating a new Template + new Telnyx assistant + moving the number) or places an outbound call.
7. **Live Calls & Bookings**: Inbound callers on the test list are greeted as an AI, answered strictly from Template knowledge, and can book `free-consultation` in Calnode via n8n (`book_consultation`) or transfer to an ID in `transfer_to` (`transfer_call`).

---

## EC2 Run Commands

```bash
npm install
npm --prefix web install
npm run validate:specs
npm run build
npm test
```

Start the local Gateway stub (until Lotus AI Works supplies the real Gateway) and the Communication Assistant service:

```bash
pm2 start dist/gateway-stub.js --name sow4-gateway-stub
pm2 start dist/server.js --name sow4-service
pm2 save
```
