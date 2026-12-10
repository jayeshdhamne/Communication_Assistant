// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { loadConfig } from './config.js';
import { createGatewayStubApp } from './gateway-app.js';

const config = loadConfig();
const app = createGatewayStubApp();

app.listen(config.gatewayStubPort, '127.0.0.1', () => {
  console.log(`Gateway stub listening on http://127.0.0.1:${config.gatewayStubPort}/v1`);
});
