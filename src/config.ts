// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import crypto from 'node:crypto';
import 'dotenv/config';

export interface AppConfig {
  port: number;
  publicBaseUrl: string;
  gatewayBaseUrl: string;
  gatewayStubPort: number;
  supabaseUrl: string;
  supabaseAnonKey: string;
  supabaseServiceRoleKey: string;
  supabaseDbUrl: string;
  secretEncryptionKey: string;
  clickhouseUrl: string;
  clickhouseDatabase: string;
  clickhouseUser: string;
  clickhousePassword: string;
  litellmUrl: string;
  litellmApiKey: string;
  litellmModel: string;
  n8nBookingWebhookUrl: string;
  n8nWebhookSecret: string;
  calnodeUrl: string;
  receptionistToolSecret: string;
  transferTargets: Record<string, string>;
  telnyxPublicKey: string;
  allowMockTelephony: boolean;
}

function parseTransferTargets(raw: string | undefined): Record<string, string> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const out: Record<string, string> = {};
    for (const [k, v] of Object.entries(parsed)) {
      if (typeof v === 'string' && v.trim().length > 0) {
        out[k] = v.trim();
      }
    }
    return out;
  } catch {
    return {};
  }
}

export function loadConfig(): AppConfig {
  const defaultEncKey = crypto.createHash('sha256').update('dev-only-key-replace-in-env').digest('hex');
  return {
    port: Number(process.env.PORT ?? 3000),
    publicBaseUrl: (process.env.PUBLIC_BASE_URL ?? 'http://127.0.0.1:3000').replace(/\/$/, ''),
    gatewayBaseUrl: (process.env.GATEWAY_BASE_URL ?? 'http://127.0.0.1:3100/v1').replace(/\/$/, ''),
    gatewayStubPort: Number(process.env.GATEWAY_STUB_PORT ?? 3100),
    supabaseUrl: (process.env.SUPABASE_URL ?? '').replace(/\/$/, ''),
    supabaseAnonKey: process.env.SUPABASE_ANON_KEY ?? '',
    supabaseServiceRoleKey: process.env.SUPABASE_SERVICE_ROLE_KEY ?? '',
    supabaseDbUrl: process.env.SUPABASE_DB_URL ?? '',
    secretEncryptionKey: process.env.SECRET_ENCRYPTION_KEY ?? defaultEncKey,
    clickhouseUrl: (process.env.CLICKHOUSE_URL ?? 'http://127.0.0.1:8123').replace(/\/$/, ''),
    clickhouseDatabase: process.env.CLICKHOUSE_DATABASE ?? 'default',
    clickhouseUser: process.env.CLICKHOUSE_USER ?? 'default',
    clickhousePassword: process.env.CLICKHOUSE_PASSWORD ?? '',
    litellmUrl: (process.env.LITELLM_URL ?? 'http://127.0.0.1:4100/v1').replace(/\/$/, ''),
    litellmApiKey: process.env.LITELLM_API_KEY ?? '',
    litellmModel: process.env.LITELLM_MODEL ?? 'standard',
    n8nBookingWebhookUrl: process.env.N8N_BOOKING_WEBHOOK_URL ?? 'http://127.0.0.1:5678/webhook/sow4-book-consultation',
    n8nWebhookSecret: process.env.N8N_WEBHOOK_SECRET ?? '',
    calnodeUrl: (process.env.CALNODE_URL ?? 'http://127.0.0.1:4000').replace(/\/$/, ''),
    receptionistToolSecret: process.env.RECEPTIONIST_TOOL_SECRET ?? 'dev-tool-secret',
    transferTargets: parseTransferTargets(process.env.TRANSFER_TARGETS_JSON),
    telnyxPublicKey: process.env.TELNYX_PUBLIC_KEY ?? '',
    allowMockTelephony: process.env.ALLOW_MOCK_TELEPHONY === 'true',
  };
}
