// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { createApp } from './app.js';
import { loadConfig } from './config.js';
import { PostgresStore } from './db.js';
import { ClickHouseEventSink } from './events.js';
import { HttpGatewayClient } from './gateway-client.js';
import { CommunicationAssistantService } from './service.js';
import { HttpTelnyxClient } from './telnyx.js';

const config = loadConfig();
if (!config.supabaseDbUrl) {
  console.error('Missing SUPABASE_DB_URL in environment.');
  process.exit(1);
}

const store = new PostgresStore(config.supabaseDbUrl);
const gateway = new HttpGatewayClient(config.gatewayBaseUrl);
const telnyx = new HttpTelnyxClient();
const events = new ClickHouseEventSink(
  config.clickhouseUrl,
  config.clickhouseDatabase,
  config.clickhouseUser,
  config.clickhousePassword,
);
const service = new CommunicationAssistantService(config, store, gateway, telnyx, events);
const app = createApp({ config, service, gateway });

app.listen(config.port, '127.0.0.1', () => {
  console.log(`Communication Assistant listening on http://127.0.0.1:${config.port}`);
});
