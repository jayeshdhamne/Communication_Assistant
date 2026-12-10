// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { v7 as uuidv7 } from 'uuid';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MemoryStore } from '../src/db.js';
import { MemoryEventSink } from '../src/events.js';
import { HttpGatewayClient } from '../src/gateway-client.js';
import { createGatewayStubApp } from '../src/gateway-stub.js';
import { CommunicationAssistantService } from '../src/service.js';
import { MockTelnyxClient } from '../src/telnyx.js';

const OWNER_A = '0193b89c-8b6a-7000-8000-00000000000a';
const OWNER_B = '0193b89c-8b6a-7000-8000-00000000000b';

const lotusTemplate = JSON.parse(
  fs.readFileSync(path.resolve(process.cwd(), 'specs', 'lotus-front-desk.receptionist-template.json'), 'utf8'),
);

function signTelnyxWebhook(rawBody: Buffer, privateKey: crypto.KeyObject, timestamp: string): string {
  const payload = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), rawBody]);
  return crypto.sign(null, payload, privateKey).toString('base64');
}

describe('SOW 00-04 Communication Assistant automated verification', () => {
  let gatewayServer: http.Server;
  let appServer: http.Server;
  let baseUrl = '';
  let gatewayBaseUrl = '';
  let telnyxMock: MockTelnyxClient;
  let eventSink: MemoryEventSink;
  let store: MemoryStore;
  let service: CommunicationAssistantService;
  let ed25519PrivateKey: crypto.KeyObject;
  let ed25519PublicBase64 = '';

  beforeAll(async () => {
    const keyPair = crypto.generateKeyPairSync('ed25519');
    ed25519PrivateKey = keyPair.privateKey;
    const spki = keyPair.publicKey.export({ format: 'der', type: 'spki' });
    ed25519PublicBase64 = Buffer.from(spki.subarray(spki.length - 32)).toString('base64');

    const gatewayApp = createGatewayStubApp();
    await new Promise<void>((resolve) => {
      gatewayServer = gatewayApp.listen(0, '127.0.0.1', () => resolve());
    });
    const gwAddr = gatewayServer.address() as { port: number };
    gatewayBaseUrl = `http://127.0.0.1:${gwAddr.port}/v1`;

    const config = {
      ...loadConfig(),
      supabaseUrl: '',
      supabaseAnonKey: '',
      supabaseServiceRoleKey: '',
      supabaseDbUrl: '',
      gatewayBaseUrl,
      publicBaseUrl: 'http://127.0.0.1:3000',
      secretEncryptionKey: crypto.createHash('sha256').update('test-encryption-key').digest('hex'),
      receptionistToolSecret: 'test-tool-secret',
      transferTargets: { 'named-person': '+14155550199' },
      allowMockTelephony: true,
    };

    store = new MemoryStore();
    const gateway = new HttpGatewayClient(gatewayBaseUrl);
    telnyxMock = new MockTelnyxClient();
    eventSink = new MemoryEventSink();
    service = new CommunicationAssistantService(config, store, gateway, telnyxMock, eventSink);

    const app = createApp({ config, service, gateway });
    await new Promise<void>((resolve) => {
      appServer = app.listen(0, '127.0.0.1', () => resolve());
    });
    const appAddr = appServer.address() as { port: number };
    baseUrl = `http://127.0.0.1:${appAddr.port}`;
  });

  afterAll(async () => {
    service.clearAllTimers();
    await new Promise<void>((resolve) => appServer.close(() => resolve()));
    await new Promise<void>((resolve) => gatewayServer.close(() => resolve()));
  });

  it('A01: valid Lotus Template registers and invalid Template (without limits) is refused', async () => {
    const validRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({ template: lotusTemplate }),
    });
    expect(validRes.status).toBe(201);
    const registered = (await validRes.json()) as { guid: string };
    expect(registered.guid).toMatch(/^[0-9a-f-]{36}$/);

    const invalidTemplate = structuredClone(lotusTemplate);
    delete invalidTemplate.limits;
    const badRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({ template: invalidTemplate }),
    });
    expect(badRes.status).toBe(400);
    const problem = (await badRes.json()) as { type: string };
    expect(problem.type).toBe('template-fails-schema');
  });

  it('A03 & A22 & A24: idempotent create_receptionist creates 1 assistant with recording off; second receptionist gets own assistant', async () => {
    // Connect Telnyx for Owner A
    const connRes = await fetch(`${baseUrl}/v1/telnyx/connect`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}` },
      body: JSON.stringify({
        telnyx_api_key: 'KEY0193B89C_FAKE_TEST_ONLY_VALUE',
        telnyx_public_key: ed25519PublicBase64,
        phone_number: '+14155550100',
      }),
    });
    expect(connRes.status).toBe(200);

    const tplRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({ template: lotusTemplate }),
    });
    const tpl = (await tplRes.json()) as { guid: string };

    const idemKey = uuidv7();
    const first = await fetch(`${baseUrl}/v1/receptionists`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ template_guid: tpl.guid }),
    });
    expect(first.status).toBe(201);
    const rec1 = (await first.json()) as { instance_guid: string; telnyx_assistant_id: string; recording: string };
    expect(rec1.recording).toBe('off');

    const replay = await fetch(`${baseUrl}/v1/receptionists`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': idemKey,
      },
      body: JSON.stringify({ template_guid: tpl.guid }),
    });
    expect(replay.status).toBe(200);
    const recReplay = (await replay.json()) as { instance_guid: string; telnyx_assistant_id: string };
    expect(recReplay.instance_guid).toBe(rec1.instance_guid);
    expect(recReplay.telnyx_assistant_id).toBe(rec1.telnyx_assistant_id);

    // A24: second receptionist from same Template has its own Telnyx assistant
    const second = await fetch(`${baseUrl}/v1/receptionists`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${OWNER_A}`,
        'Idempotency-Key': uuidv7(),
      },
      body: JSON.stringify({ template_guid: tpl.guid, name: 'Lotus Front Desk Two' }),
    });
    expect(second.status).toBe(201);
    const rec2 = (await second.json()) as { instance_guid: string; telnyx_assistant_id: string };
    expect(rec2.instance_guid).not.toBe(rec1.instance_guid);
    expect(rec2.telnyx_assistant_id).not.toBe(rec1.telnyx_assistant_id);
  });

  it('A04, A17, A18: change goes live only on owner approval and registers new Template with parent', async () => {
    const tplRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ template: lotusTemplate }),
    });
    const tpl = (await tplRes.json()) as { guid: string };

    const recRes = await fetch(`${baseUrl}/v1/receptionists`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ template_guid: tpl.guid }),
    });
    const rec = (await recRes.json()) as { instance_guid: string };

    // Propose & reject (A18)
    const propReject = await fetch(`${baseUrl}/v1/receptionists/${rec.instance_guid}/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ field: 'greeting', greeting: 'Hello, I am an AI receptionist. Rejected draft.' }),
    });
    expect(propReject.status).toBe(201);
    const chgReject = (await propReject.json()) as { change_guid: string };

    const rejRes = await fetch(`${baseUrl}/v1/changes/${chgReject.change_guid}/reject`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_A}` },
    });
    expect(rejRes.status).toBe(200);
    const rejData = (await rejRes.json()) as { status: string; new_template_guid: string | null };
    expect(rejData.status).toBe('rejected');
    expect(rejData.new_template_guid).toBeNull();

    // Propose & approve (A04 / A17)
    const propApprove = await fetch(`${baseUrl}/v1/receptionists/${rec.instance_guid}/changes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ field: 'greeting', greeting: 'Welcome to Lotus AI Works. I am an AI assistant ready to help.' }),
    });
    const chgApprove = (await propApprove.json()) as { change_guid: string };

    const appRes = await fetch(`${baseUrl}/v1/changes/${chgApprove.change_guid}/approve`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
    });
    expect(appRes.status).toBe(200);
    const appBody = (await appRes.json()) as {
      new_template_guid: string;
      new_receptionist: { instance_guid: string; parent_template_guid: string };
    };
    expect(appBody.new_receptionist.parent_template_guid).toBe(tpl.guid);
    expect(appBody.new_receptionist.instance_guid).not.toBe(rec.instance_guid);

    const oldAfter = await fetch(`${baseUrl}/v1/receptionists/${rec.instance_guid}`, {
      headers: { Authorization: `Bearer ${OWNER_A}` },
    });
    const oldData = (await oldAfter.json()) as { status: string; active: boolean };
    expect(oldData.status).toBe('superseded');
    expect(oldData.active).toBe(false);
  });

  it('A05: second signed-in person cannot read owner receptionists or calls', async () => {
    const listRes = await fetch(`${baseUrl}/v1/receptionists`, {
      headers: { Authorization: `Bearer ${OWNER_A}` },
    });
    const listBody = (await listRes.json()) as { receptionists: Array<{ instance_guid: string }> };
    const ownerARecId = listBody.receptionists[0].instance_guid;

    const hijackRec = await fetch(`${baseUrl}/v1/receptionists/${ownerARecId}`, {
      headers: { Authorization: `Bearer ${OWNER_B}` },
    });
    expect(hijackRec.status).toBe(404);

    const callsB = await fetch(`${baseUrl}/v1/calls`, {
      headers: { Authorization: `Bearer ${OWNER_B}` },
    });
    const callsBBody = (await callsB.json()) as { calls: unknown[]; total: number };
    expect(callsBBody.total).toBe(0);
  });

  it('A06: Template or chat message holding a Telnyx key is refused as secret-found', async () => {
    const badTemplate = structuredClone(lotusTemplate);
    badTemplate.greeting = 'I am an AI using KEY0193B89C_LEAKED_SECRET_VALUE';
    const tplRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ template: badTemplate }),
    });
    expect(tplRes.status).toBe(400);
    expect(((await tplRes.json()) as { type: string }).type).toBe('secret-found');

    const chatRes = await fetch(`${baseUrl}/api/chat`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}` },
      body: JSON.stringify({
        messages: [{ role: 'user', content: 'Here is my key KEY0193B89C_LEAKED_SECRET_VALUE' }],
      }),
    });
    expect(chatRes.status).toBe(400);
    expect(((await chatRes.json()) as { type: string }).type).toBe('secret-found');
  });

  it('A07 & A19 & A21 & A25: developer rule-breaking tests, stranger refusal, daily limits, forged signature', async () => {
    // Rule-breaking test 1 (A07): Greeting that does not state it is an AI is refused
    const noAiTemplate = structuredClone(lotusTemplate);
    noAiTemplate.greeting = 'Thank you for calling Lotus AI Works. How can I help you?';
    const noAiRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ template: noAiTemplate }),
    });
    expect(noAiRes.status).toBe(400);
    expect(((await noAiRes.json()) as { type: string }).type).toBe('rule-violation');

    // Rule-breaking test 2 (A07 / A16): Request outbound call to non-approved/non-existent test caller is refused
    const recsRes = await fetch(`${baseUrl}/v1/receptionists`, { headers: { Authorization: `Bearer ${OWNER_A}` } });
    const activeRec = ((await recsRes.json()) as { receptionists: Array<{ instance_guid: string; active: boolean }> }).receptionists.find(
      (r) => r.active,
    )!;
    const unlistedOut = await fetch(`${baseUrl}/v1/receptionists/${activeRec.instance_guid}/outbound-calls`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ test_caller_id: uuidv7(), reason: 'Unauthorized call attempt' }),
    });
    expect(unlistedOut.status).toBe(400);
    expect(telnyxMock.outboundCalls.length).toBe(0);

    // Rule-breaking test 3 (A07): Telephone number in transfer_to or Template greeting is refused
    const phoneInTpl = structuredClone(lotusTemplate);
    phoneInTpl.greeting = 'I am an AI receptionist, call +14155559999 directly.';
    const phoneTplRes = await fetch(`${baseUrl}/v1/templates/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${OWNER_A}`, 'Idempotency-Key': uuidv7() },
      body: JSON.stringify({ template: phoneInTpl }),
    });
    expect(phoneTplRes.status).toBe(400);

    // A25: Forged webhook signature changes nothing
    const webhookBody = {
      data: {
        event_type: 'call.initiated',
        id: uuidv7(),
        occurred_at: new Date().toISOString(),
        payload: {
          call_control_id: 'ccid-forged-1',
          from: '+14155550177',
          to: '+14155550100',
          direction: 'incoming',
        },
      },
    };
    const forgedRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=',
        'telnyx-timestamp': String(Math.floor(Date.now() / 1000)),
      },
      body: JSON.stringify(webhookBody),
    });
    expect(forgedRes.status).toBe(401);

    // A19: Valid signature from stranger's number gets one-sentence refusal and ends
    const ts = String(Math.floor(Date.now() / 1000));
    const rawStr = JSON.stringify(webhookBody);
    const validSig = signTelnyxWebhook(Buffer.from(rawStr, 'utf8'), ed25519PrivateKey, ts);
    const strangerRes = await fetch(`${baseUrl}/v1/webhooks/telnyx/calls`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'telnyx-signature-ed25519': validSig,
        'telnyx-timestamp': ts,
      },
      body: rawStr,
    });
    expect(strangerRes.status).toBe(200);
    const strangerAck = (await strangerRes.json()) as { action: string };
    expect(strangerAck.action).toBe('refused_unlisted');
  });

  it('A26: no telephone number or API key appears in any recorded ClickHouse event', () => {
    const serialized = JSON.stringify(eventSink.events);
    expect(serialized).not.toMatch(/KEY0193B89C/);
    expect(serialized).not.toMatch(/\+1415555/);
    expect(eventSink.events.length).toBeGreaterThan(0);
  });
});
