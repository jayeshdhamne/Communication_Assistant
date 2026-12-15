// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { v7 as uuidv7 } from 'uuid';
import type { AppConfig } from './config.js';
import type { Store } from './db.js';
import { buildEvent, type EventSink } from './events.js';
import type { GatewayClient } from './gateway-client.js';
import {
  greetingDisclosesAi,
  receptionistTemplateSchema,
  validateReceptionistTemplate,
} from './schemas.js';
import {
  AppProblemError,
  assertNoPhoneNumbers,
  assertNoSecrets,
  decryptSecret,
  encryptSecret,
  normalizePhoneNumber,
  verifyTelnyxSignature,
} from './security.js';
import type { TelnyxClient } from './telnyx.js';
import type {
  CallRecord,
  ChangeRecord,
  KnowledgeItem,
  OutboundCallRequestRecord,
  ReceptionistRecord,
  ReceptionistTemplate,
  StoredReceptionist,
  TestCallerRecord,
} from './types.js';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const UNLISTED_OR_LIMIT_SENTENCE = 'This line is currently being tested and cannot take your call right now. Goodbye.';

export function toPublicReceptionist(rec: StoredReceptionist): ReceptionistRecord {
  return {
    instance_guid: rec.instance_guid,
    template_guid: rec.template_guid,
    parent_template_guid: rec.parent_template_guid,
    owner_guid: rec.owner_guid,
    name: rec.name,
    telnyx_assistant_id: rec.telnyx_assistant_id,
    status: rec.status,
    active: rec.active,
    recording: 'off',
    created_at: rec.created_at,
  };
}

export class CommunicationAssistantService {
  private readonly activeMinuteTimers = new Map<string, NodeJS.Timeout>();
  private readonly inFlightApprovals = new Set<string>();

  constructor(
    private readonly config: AppConfig,
    private readonly store: Store,
    private readonly gateway: GatewayClient,
    private readonly telnyx: TelnyxClient,
    private readonly events: EventSink,
  ) {}

  clearAllTimers(): void {
    for (const timer of this.activeMinuteTimers.values()) {
      clearTimeout(timer);
    }
    this.activeMinuteTimers.clear();
  }

  private assertGuid(value: string, fieldName: string): void {
    if (!GUID_RE.test(value)) {
      throw new AppProblemError('invalid-request', `${fieldName} must be a valid UUID.`, 400, [
        { path: `/${fieldName}`, message: 'Invalid UUID.' },
      ]);
    }
  }

  private async runIdempotent<T>(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    fn: () => Promise<{ status: number; body: T }>,
  ): Promise<{ status: number; body: T; replayed: boolean }> {
    this.assertGuid(idempotencyKey, 'Idempotency-Key');
    const cached = await this.store.getIdempotent(ownerGuid, operation, idempotencyKey);
    if (cached) {
      return { status: 200, body: cached.body as T, replayed: true };
    }
    const result = await fn();
    await this.store.saveIdempotent(ownerGuid, operation, idempotencyKey, result.status, result.body);
    return { status: result.status, body: result.body, replayed: false };
  }

  async connectTelnyx(
    ownerGuid: string,
    input: { telnyx_api_key: string; telnyx_public_key?: string; phone_number?: string },
  ): Promise<{ connected: boolean; has_public_key: boolean; has_phone_number: boolean; updated_at: string }> {
    if (!input.telnyx_api_key || typeof input.telnyx_api_key !== 'string' || input.telnyx_api_key.trim().length < 10) {
      throw new AppProblemError('invalid-request', 'telnyx_api_key is required.', 400);
    }
    const encryptedApiKey = encryptSecret(input.telnyx_api_key.trim(), this.config.secretEncryptionKey);
    const encryptedPublicKey = input.telnyx_public_key?.trim()
      ? encryptSecret(input.telnyx_public_key.trim(), this.config.secretEncryptionKey)
      : null;
    const phoneNumber = input.phone_number?.trim() ? normalizePhoneNumber(input.phone_number) : null;

    const saved = await this.store.upsertTelnyxConnection({
      owner_guid: ownerGuid,
      encrypted_api_key: encryptedApiKey,
      encrypted_public_key: encryptedPublicKey,
      phone_number: phoneNumber,
      updated_at: new Date().toISOString(),
    });

    return {
      connected: true,
      has_public_key: Boolean(saved.encrypted_public_key || this.config.telnyxPublicKey),
      has_phone_number: Boolean(saved.phone_number),
      updated_at: saved.updated_at,
    };
  }

  async addTestCaller(
    ownerGuid: string,
    input: { label: string; phone_number: string; agreed_in_writing: boolean },
  ): Promise<TestCallerRecord> {
    if (!input.label || !input.label.trim()) {
      throw new AppProblemError('invalid-request', 'label is required.', 400);
    }
    if (input.agreed_in_writing !== true) {
      throw new AppProblemError('rule-violation', 'Test callers must have agreed in writing.', 400);
    }
    const normalized = normalizePhoneNumber(input.phone_number);
    return this.store.upsertTestCaller({
      test_caller_id: uuidv7(),
      owner_guid: ownerGuid,
      label: input.label.trim(),
      phone_number: normalized,
      agreed_in_writing: true,
      created_at: new Date().toISOString(),
    });
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    return this.store.listTestCallers(ownerGuid);
  }

  async listReceptionists(ownerGuid: string): Promise<ReceptionistRecord[]> {
    const rows = await this.store.listReceptionists(ownerGuid);
    return rows.map(toPublicReceptionist);
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    return this.store.listChanges(ownerGuid, instanceGuid);
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    return this.store.listOutboundRequests(ownerGuid, instanceGuid);
  }

  async createReceptionist(params: {
    ownerGuid: string;
    bearerToken: string;
    idempotencyKey: string;
    templateGuid: string;
    name?: string;
  }): Promise<{ status: number; body: ReceptionistRecord; replayed: boolean }> {
    this.assertGuid(params.templateGuid, 'template_guid');

    return this.runIdempotent(params.ownerGuid, 'create_receptionist', params.idempotencyKey, async () => {
      const connection = await this.store.getTelnyxConnection(params.ownerGuid);
      if (!connection) {
        await this.events.emit(
          buildEvent({
            name: 'receptionist.created',
            outcome: 'refused',
            template_guid: params.templateGuid,
            actor_guid: params.ownerGuid,
            data: { reason: 'telnyx-not-connected' },
          }),
        );
        throw new AppProblemError('rule-violation', 'Connect your Telnyx account before creating a receptionist.', 400);
      }

      const templateRecord = await this.gateway.getTemplate({
        bearerToken: params.bearerToken,
        templateGuid: params.templateGuid,
      });

      let validTemplate: ReceptionistTemplate;
      try {
        validTemplate = validateReceptionistTemplate(templateRecord.template);
      } catch (err) {
        await this.events.emit(
          buildEvent({
            name: 'receptionist.created',
            outcome: 'refused',
            template_guid: params.templateGuid,
            actor_guid: params.ownerGuid,
            data: { reason: err instanceof AppProblemError ? err.problem.type : 'invalid-template' },
          }),
        );
        throw err;
      }

      const apiKey = decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey);
      const receptionistName = (params.name?.trim() || validTemplate.name).slice(0, 80);

      const { assistantId, recordingOff } = await this.telnyx.createAssistant({
        apiKey,
        template: validTemplate,
        name: receptionistName,
        publicBaseUrl: this.config.publicBaseUrl,
        toolSecret: this.config.receptionistToolSecret,
      });

      if (!recordingOff) {
        await this.events.emit(
          buildEvent({
            name: 'receptionist.created',
            outcome: 'refused',
            template_guid: params.templateGuid,
            actor_guid: params.ownerGuid,
            data: { reason: 'recording-not-off' },
          }),
        );
        throw new AppProblemError('rule-violation', 'Recording must be off on the Telnyx assistant.', 400);
      }

      if (connection.phone_number) {
        await this.telnyx.assignPhoneNumberToAssistant({
          apiKey,
          phoneNumber: connection.phone_number,
          assistantId,
          webhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
        });
      }

      // Register Instance in the Standard Instantiation Gateway with zero secrets and zero phone numbers.
      const gatewayConfig = {
        business: validTemplate.business,
        voice: validTemplate.voice,
        language: validTemplate.language,
        calendar: validTemplate.calendar,
        recording: validTemplate.recording,
        telnyx_assistant_id: assistantId,
      };
      assertNoSecrets(gatewayConfig, '/configuration');
      assertNoPhoneNumbers(gatewayConfig, '/configuration');

      const instanceRecord = await this.gateway.registerInstance({
        bearerToken: params.bearerToken,
        idempotencyKey: params.idempotencyKey,
        name: receptionistName,
        templateGuid: params.templateGuid,
        configuration: gatewayConfig,
        location: `${this.config.publicBaseUrl}/v1/receptionists/${assistantId}`,
      });

      const stored = await this.store.createReceptionist({
        instance_guid: instanceRecord.guid,
        template_guid: params.templateGuid,
        parent_template_guid: templateRecord.parent_template_guid,
        owner_guid: params.ownerGuid,
        name: receptionistName,
        telnyx_assistant_id: assistantId,
        phone_number: connection.phone_number,
        template_json: validTemplate,
        status: 'active',
        active: true,
        recording: 'off',
        created_at: new Date().toISOString(),
      });

      await this.events.emit(
        buildEvent({
          name: 'receptionist.created',
          outcome: 'ok',
          template_guid: stored.template_guid,
          instance_guid: stored.instance_guid,
          actor_guid: params.ownerGuid,
          data: {},
        }),
      );

      return { status: 201, body: toPublicReceptionist(stored), replayed: false };
    });
  }

  async getReceptionist(ownerGuid: string, instanceGuid: string): Promise<ReceptionistRecord> {
    this.assertGuid(instanceGuid, 'instance_guid');
    const rec = await this.store.getReceptionist(instanceGuid);
    if (!rec || rec.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }
    return toPublicReceptionist(rec);
  }

  async proposeChange(params: {
    ownerGuid: string;
    idempotencyKey: string;
    instanceGuid: string;
    field: 'greeting' | 'knowledge';
    greeting?: string;
    knowledge?: KnowledgeItem[];
    reason?: string;
  }): Promise<{ status: number; body: ChangeRecord; replayed: boolean }> {
    this.assertGuid(params.instanceGuid, 'instance_guid');

    return this.runIdempotent(params.ownerGuid, 'propose_change', params.idempotencyKey, async () => {
      const rec = await this.store.getReceptionist(params.instanceGuid);
      if (!rec || rec.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Receptionist not found.', 404);
      }

      assertNoSecrets({ greeting: params.greeting, knowledge: params.knowledge, reason: params.reason }, '');

      const candidate: ReceptionistTemplate = structuredClone(rec.template_json);
      if (params.field === 'greeting') {
        if (!params.greeting || typeof params.greeting !== 'string' || !params.greeting.trim()) {
          throw new AppProblemError('invalid-request', 'greeting is required when field is greeting.', 400);
        }
        if (!greetingDisclosesAi(params.greeting)) {
          throw new AppProblemError('rule-violation', 'Proposed greeting must state that it is an AI.', 400);
        }
        candidate.greeting = params.greeting.trim();
      } else if (params.field === 'knowledge') {
        if (!Array.isArray(params.knowledge) || params.knowledge.length === 0) {
          throw new AppProblemError('invalid-request', 'knowledge array is required when field is knowledge.', 400);
        }
        candidate.knowledge = params.knowledge;
      } else {
        throw new AppProblemError('invalid-request', 'field must be greeting or knowledge.', 400);
      }

      validateReceptionistTemplate(candidate);

      const change = await this.store.createChange({
        change_guid: uuidv7(),
        instance_guid: rec.instance_guid,
        template_guid: rec.template_guid,
        owner_guid: params.ownerGuid,
        field: params.field,
        greeting: params.field === 'greeting' ? candidate.greeting : null,
        knowledge: params.field === 'knowledge' ? candidate.knowledge : null,
        reason: params.reason?.trim() ?? null,
        status: 'pending',
        new_template_guid: null,
        new_instance_guid: null,
        created_at: new Date().toISOString(),
        decided_at: null,
      });

      await this.events.emit(
        buildEvent({
          name: 'change.proposed',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: params.ownerGuid,
          data: { change_guid: change.change_guid },
        }),
      );

      return { status: 201, body: change, replayed: false };
    });
  }

  async approveChange(params: {
    ownerGuid: string;
    bearerToken: string;
    idempotencyKey: string;
    changeGuid: string;
  }): Promise<{
    status: number;
    body: { change: ChangeRecord; new_template_guid: string; new_receptionist: ReceptionistRecord };
    replayed: boolean;
  }> {
    this.assertGuid(params.changeGuid, 'change_guid');

    if (this.inFlightApprovals.has(params.changeGuid)) {
      throw new AppProblemError('rule-violation', 'Approval for this change is already in progress.', 409);
    }
    this.inFlightApprovals.add(params.changeGuid);
    try {
      return await this.runIdempotent(params.ownerGuid, `approve_change:${params.changeGuid}`, params.idempotencyKey, async () => {
      const change = await this.store.getChange(params.changeGuid);
      if (!change || change.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Change request not found.', 404);
      }
      if (change.status !== 'pending') {
        throw new AppProblemError('rule-violation', `Change is already ${change.status}.`, 400);
      }

      const oldRec = await this.store.getReceptionist(change.instance_guid);
      if (!oldRec || oldRec.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Original receptionist not found.', 404);
      }

      const updatedTemplate: ReceptionistTemplate = structuredClone(oldRec.template_json);
      if (change.field === 'greeting' && change.greeting) {
        updatedTemplate.greeting = change.greeting;
      } else if (change.field === 'knowledge' && change.knowledge) {
        updatedTemplate.knowledge = change.knowledge;
      }
      validateReceptionistTemplate(updatedTemplate);

      const newTemplateRecord = await this.gateway.registerTemplate({
        bearerToken: params.bearerToken,
        idempotencyKey: uuidv7(),
        name: updatedTemplate.name,
        parentTemplateGuid: oldRec.template_guid,
        schema: receptionistTemplateSchema,
        template: updatedTemplate,
        sourceUri: null,
      });

      const created = await this.createReceptionist({
        ownerGuid: params.ownerGuid,
        bearerToken: params.bearerToken,
        idempotencyKey: uuidv7(),
        templateGuid: newTemplateRecord.guid,
        name: oldRec.name,
      });

      // Old receptionist stays in records exactly as it was, but no longer answers the number.
      await this.store.markReceptionistSuperseded(oldRec.instance_guid);

      const updatedChange = await this.store.updateChangeDecision({
        changeGuid: change.change_guid,
        status: 'approved',
        newTemplateGuid: newTemplateRecord.guid,
        newInstanceGuid: created.body.instance_guid,
        decidedAt: new Date().toISOString(),
      });

      await this.events.emit(
        buildEvent({
          name: 'change.approved',
          outcome: 'ok',
          template_guid: oldRec.template_guid,
          instance_guid: created.body.instance_guid,
          actor_guid: params.ownerGuid,
          data: {
            change_guid: change.change_guid,
            new_template_guid: newTemplateRecord.guid,
          },
        }),
      );

        return {
          status: 200,
          body: {
            change: updatedChange,
            new_template_guid: newTemplateRecord.guid,
            new_receptionist: created.body,
          },
          replayed: false,
        };
      });
    } finally {
      this.inFlightApprovals.delete(params.changeGuid);
    }
  }

  async rejectChange(ownerGuid: string, changeGuid: string): Promise<ChangeRecord> {
    this.assertGuid(changeGuid, 'change_guid');
    const change = await this.store.getChange(changeGuid);
    if (!change || change.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Change request not found.', 404);
    }
    if (change.status !== 'pending') {
      throw new AppProblemError('rule-violation', `Change is already ${change.status}.`, 400);
    }

    const updated = await this.store.updateChangeDecision({
      changeGuid,
      status: 'rejected',
      newTemplateGuid: null,
      newInstanceGuid: null,
      decidedAt: new Date().toISOString(),
    });

    await this.events.emit(
      buildEvent({
        name: 'change.rejected',
        outcome: 'ok',
        template_guid: change.template_guid,
        instance_guid: change.instance_guid,
        actor_guid: ownerGuid,
        data: { change_guid: change.change_guid },
      }),
    );

    return updated;
  }

  private async checkLimits(rec: StoredReceptionist): Promise<string | null> {
    const today = new Date().toISOString().slice(0, 10);
    const usage = await this.store.getTodayUsage(rec.instance_guid, today);
    if (usage.callsCount >= rec.template_json.limits.calls_per_day) {
      return 'daily-calls-limit-reached';
    }
    if (usage.totalCostUsd >= rec.template_json.limits.cost_per_day_usd) {
      return 'daily-cost-limit-reached';
    }
    return null;
  }

  async requestOutboundCall(params: {
    ownerGuid: string;
    idempotencyKey: string;
    instanceGuid: string;
    testCallerId: string;
    reason: string;
  }): Promise<{ status: number; body: OutboundCallRequestRecord; replayed: boolean }> {
    this.assertGuid(params.instanceGuid, 'instance_guid');
    this.assertGuid(params.testCallerId, 'test_caller_id');

    return this.runIdempotent(params.ownerGuid, 'request_outbound_call', params.idempotencyKey, async () => {
      const rec = await this.store.getReceptionist(params.instanceGuid);
      if (!rec || rec.owner_guid !== params.ownerGuid) {
        throw new AppProblemError('not-found', 'Receptionist not found.', 404);
      }
      if (!rec.template_json.outbound.allowed) {
        throw new AppProblemError('rule-violation', 'Outbound calls are not allowed by this Template.', 400);
      }

      const testCaller = await this.store.getTestCaller(params.ownerGuid, params.testCallerId);
      if (!testCaller || !testCaller.agreed_in_writing) {
        throw new AppProblemError('rule-violation', 'Recipient is not on the agreed test callers list.', 400);
      }

      assertNoSecrets({ reason: params.reason }, '/reason');
      if (!params.reason || !params.reason.trim()) {
        throw new AppProblemError('invalid-request', 'reason is required.', 400);
      }

      const reqRecord = await this.store.createOutboundRequest({
        request_guid: uuidv7(),
        instance_guid: rec.instance_guid,
        owner_guid: params.ownerGuid,
        test_caller_id: testCaller.test_caller_id,
        reason: params.reason.trim(),
        status: 'pending',
        call_guid: null,
        created_at: new Date().toISOString(),
        approved_at: null,
      });

      await this.events.emit(
        buildEvent({
          name: 'outbound.requested',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: params.ownerGuid,
          data: { request_guid: reqRecord.request_guid },
        }),
      );

      return { status: 201, body: reqRecord, replayed: false };
    });
  }

  async approveOutboundCall(params: {
    ownerGuid: string;
    idempotencyKey: string;
    requestGuid: string;
  }): Promise<{ status: number; body: { request: OutboundCallRequestRecord; call_guid: string }; replayed: boolean }> {
    this.assertGuid(params.requestGuid, 'request_guid');

    return this.runIdempotent(
      params.ownerGuid,
      `approve_outbound:${params.requestGuid}`,
      params.idempotencyKey,
      async () => {
        const reqRecord = await this.store.getOutboundRequest(params.requestGuid);
        if (!reqRecord || reqRecord.owner_guid !== params.ownerGuid) {
          throw new AppProblemError('not-found', 'Outbound call request not found.', 404);
        }
        if (reqRecord.status !== 'pending') {
          throw new AppProblemError('rule-violation', `Outbound call request is already ${reqRecord.status}.`, 400);
        }

        const rec = await this.store.getReceptionist(reqRecord.instance_guid);
        if (!rec || rec.owner_guid !== params.ownerGuid) {
          throw new AppProblemError('not-found', 'Receptionist not found.', 404);
        }
        if (!rec.template_json.outbound.allowed) {
          throw new AppProblemError('rule-violation', 'Outbound calls are not allowed by this Template.', 400);
        }

        const limitHit = await this.checkLimits(rec);
        if (limitHit) {
          throw new AppProblemError('limit-reached', `Call refused: ${limitHit}.`, 400);
        }

        const testCaller = await this.store.getTestCaller(params.ownerGuid, reqRecord.test_caller_id);
        if (!testCaller || !testCaller.agreed_in_writing) {
          throw new AppProblemError('rule-violation', 'Recipient is not on the agreed test callers list.', 400);
        }

        const connection = await this.store.getTelnyxConnection(params.ownerGuid);
        if (!connection || !connection.phone_number) {
          throw new AppProblemError('rule-violation', 'Owner Telnyx phone number is not configured.', 400);
        }

        const apiKey = decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey);
        const callGuid = uuidv7();

        const { callControlId } = await this.telnyx.placeOutboundCall({
          apiKey,
          fromNumber: connection.phone_number,
          toNumber: testCaller.phone_number,
          assistantId: rec.telnyx_assistant_id,
          webhookUrl: `${this.config.publicBaseUrl}/v1/webhooks/telnyx/calls`,
          clientState: JSON.stringify({ call_guid: callGuid, instance_guid: rec.instance_guid }),
        });

        await this.store.createCall({
          call_guid: callGuid,
          instance_guid: rec.instance_guid,
          owner_guid: params.ownerGuid,
          telnyx_call_control_id: callControlId,
          started_at: new Date().toISOString(),
          ended_at: null,
          duration_seconds: 0,
          direction: 'outbound',
          outcome: 'in_progress',
          cost_usd: 0,
        });

        const approvedAt = new Date().toISOString();
        const updatedReq = await this.store.updateOutboundRequest({
          requestGuid: reqRecord.request_guid,
          status: 'placed',
          callGuid,
          approvedAt,
        });

        await this.events.emit(
          buildEvent({
            name: 'outbound.approved',
            outcome: 'ok',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: params.ownerGuid,
            data: { request_guid: reqRecord.request_guid },
          }),
        );

        await this.events.emit(
          buildEvent({
            name: 'call.answered',
            outcome: 'ok',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: params.ownerGuid,
            data: { call_guid: callGuid, direction: 'outbound' },
          }),
        );

        return { status: 200, body: { request: updatedReq, call_guid: callGuid }, replayed: false };
      },
    );
  }

  async listCalls(ownerGuid: string, instanceGuid?: string, limit = 50, offset = 0): Promise<{ calls: CallRecord[]; total: number }> {
    if (instanceGuid) this.assertGuid(instanceGuid, 'instance_guid');
    return this.store.listCalls(ownerGuid, instanceGuid, limit, offset);
  }

  async getCall(ownerGuid: string, callGuid: string): Promise<CallRecord> {
    this.assertGuid(callGuid, 'call_guid');
    const call = await this.store.getCall(callGuid);
    if (!call || call.owner_guid !== ownerGuid) {
      throw new AppProblemError('not-found', 'Call record not found.', 404);
    }
    return {
      call_guid: call.call_guid,
      instance_guid: call.instance_guid,
      owner_guid: call.owner_guid,
      started_at: call.started_at,
      ended_at: call.ended_at,
      duration_seconds: call.duration_seconds,
      direction: call.direction,
      outcome: call.outcome,
      cost_usd: call.cost_usd,
    };
  }

  private scheduleMinuteLimit(apiKey: string, callControlId: string, minutesPerCall: number): void {
    const ms = Math.max(1, minutesPerCall) * 60_000;
    const existing = this.activeMinuteTimers.get(callControlId);
    if (existing) clearTimeout(existing);
    const timer = setTimeout(() => {
      this.activeMinuteTimers.delete(callControlId);
      void this.telnyx
        .speakAndHangup(apiKey, callControlId, 'We have reached the maximum call length. Goodbye.')
        .catch(() => {});
    }, ms);
    timer.unref();
    this.activeMinuteTimers.set(callControlId, timer);
  }

  async receiveCallEvent(params: {
    rawBody: Buffer;
    signature: string | undefined;
    timestamp: string | undefined;
    body: {
      data?: {
        event_type?: string;
        occurred_at?: string;
        payload?: Record<string, unknown>;
      };
    };
  }): Promise<{ accepted: boolean; action: 'answered' | 'refused_unlisted' | 'refused_limit' | 'ended' | 'ignored'; call_guid: string | null }> {
    const payload = params.body?.data?.payload ?? {};
    const eventType = params.body?.data?.event_type ?? '';
    const callControlId = typeof payload.call_control_id === 'string' ? payload.call_control_id : '';
    const toNumber = typeof payload.to === 'string' ? payload.to : '';
    const fromNumber = typeof payload.from === 'string' ? payload.from : '';
    const directionRaw = typeof payload.direction === 'string' ? payload.direction : 'incoming';
    const direction: 'inbound' | 'outbound' = directionRaw === 'outgoing' || directionRaw === 'outbound' ? 'outbound' : 'inbound';

    // Identify the receptionist to retrieve the owner's Telnyx public key / API key
    const existingCall = callControlId ? await this.store.findCallByControlId(callControlId) : null;
    let rec: StoredReceptionist | null = existingCall
      ? await this.store.getReceptionist(existingCall.instance_guid)
      : null;

    if (!rec && toNumber) {
      rec = await this.store.findActiveReceptionistByPhone(toNumber);
    }
    if (!rec && fromNumber) {
      rec = await this.store.findActiveReceptionistByPhone(fromNumber);
    }

    const connection = rec ? await this.store.getTelnyxConnection(rec.owner_guid) : null;
    const ownerPublicKey = connection?.encrypted_public_key
      ? decryptSecret(connection.encrypted_public_key, this.config.secretEncryptionKey)
      : this.config.telnyxPublicKey;

    if (!verifyTelnyxSignature(params.rawBody, params.signature, params.timestamp, ownerPublicKey)) {
      throw new AppProblemError('invalid-signature', 'Invalid or missing Telnyx webhook signature.', 401);
    }

    if (!rec || !connection) {
      return { accepted: true, action: 'ignored', call_guid: null };
    }

    const apiKey = decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey);

    if (eventType === 'call.initiated' && direction === 'inbound') {
      const callerAllowed = fromNumber ? await this.store.findTestCallerByPhone(rec.owner_guid, fromNumber) : null;
      if (!callerAllowed) {
        const refusedCallGuid = uuidv7();
        await this.store.createCall({
          call_guid: refusedCallGuid,
          instance_guid: rec.instance_guid,
          owner_guid: rec.owner_guid,
          telnyx_call_control_id: callControlId || null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_seconds: 0,
          direction: 'inbound',
          outcome: 'refused',
          cost_usd: 0,
        });
        if (callControlId) {
          await this.telnyx.speakAndHangup(apiKey, callControlId, UNLISTED_OR_LIMIT_SENTENCE);
        }
        await this.events.emit(
          buildEvent({
            name: 'call.refused',
            outcome: 'refused',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: null,
            data: { reason: 'caller-not-on-test-list' },
          }),
        );
        return { accepted: true, action: 'refused_unlisted', call_guid: refusedCallGuid };
      }

      const limitHit = await this.checkLimits(rec);
      if (limitHit) {
        const refusedCallGuid = uuidv7();
        await this.store.createCall({
          call_guid: refusedCallGuid,
          instance_guid: rec.instance_guid,
          owner_guid: rec.owner_guid,
          telnyx_call_control_id: callControlId || null,
          started_at: new Date().toISOString(),
          ended_at: new Date().toISOString(),
          duration_seconds: 0,
          direction: 'inbound',
          outcome: 'refused',
          cost_usd: 0,
        });
        if (callControlId) {
          await this.telnyx.speakAndHangup(apiKey, callControlId, UNLISTED_OR_LIMIT_SENTENCE);
        }
        await this.events.emit(
          buildEvent({
            name: 'call.refused',
            outcome: 'refused',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            actor_guid: null,
            data: { reason: limitHit },
          }),
        );
        return { accepted: true, action: 'refused_limit', call_guid: refusedCallGuid };
      }

      const callGuid = uuidv7();
      await this.store.createCall({
        call_guid: callGuid,
        instance_guid: rec.instance_guid,
        owner_guid: rec.owner_guid,
        telnyx_call_control_id: callControlId || null,
        started_at: new Date().toISOString(),
        ended_at: null,
        duration_seconds: 0,
        direction: 'inbound',
        outcome: 'in_progress',
        cost_usd: 0,
      });

      if (callControlId) {
        await this.telnyx.answerCall(apiKey, callControlId, JSON.stringify({ call_guid: callGuid }));
      }

      await this.events.emit(
        buildEvent({
          name: 'call.answered',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: null,
          data: { call_guid: callGuid, direction: 'inbound' },
        }),
      );
      return { accepted: true, action: 'answered', call_guid: callGuid };
    }

    if (eventType === 'call.answered' && existingCall && existingCall.outcome === 'in_progress') {
      if (callControlId) {
        await this.telnyx.startAssistantOnCall(apiKey, callControlId, rec.telnyx_assistant_id);
        this.scheduleMinuteLimit(apiKey, callControlId, rec.template_json.limits.minutes_per_call);
      }
      return { accepted: true, action: 'answered', call_guid: existingCall.call_guid };
    }

    if (eventType === 'call.cost' && existingCall) {
      const totalCostRaw = payload.total_cost ?? payload.cost_usd ?? (payload.cost as { amount?: unknown } | undefined)?.amount;
      const costUsd = typeof totalCostRaw === 'number' ? totalCostRaw : Number(totalCostRaw ?? existingCall.cost_usd);
      if (Number.isFinite(costUsd) && costUsd >= 0) {
        await this.store.updateCall({ callGuid: existingCall.call_guid, costUsd });
      }
      return { accepted: true, action: 'ignored', call_guid: existingCall.call_guid };
    }

    if (eventType === 'call.hangup' && existingCall) {
      const timer = this.activeMinuteTimers.get(callControlId);
      if (timer) {
        clearTimeout(timer);
        this.activeMinuteTimers.delete(callControlId);
      }
      if (existingCall.outcome === 'refused') {
        return { accepted: true, action: 'ignored', call_guid: existingCall.call_guid };
      }

      const endedAt = params.body?.data?.occurred_at ?? new Date().toISOString();
      const durationFromPayload = typeof payload.duration_seconds === 'number' ? payload.duration_seconds : null;
      const computedDuration = Math.max(
        0,
        Math.round((new Date(endedAt).getTime() - new Date(existingCall.started_at).getTime()) / 1000),
      );
      const durationSeconds = durationFromPayload ?? computedDuration;
      const costUsd = typeof payload.cost_usd === 'number' ? payload.cost_usd : existingCall.cost_usd;

      await this.store.updateCall({
        callGuid: existingCall.call_guid,
        endedAt,
        durationSeconds,
        outcome: existingCall.outcome === 'transferred' ? 'transferred' : 'completed',
        costUsd,
      });

      await this.events.emit(
        buildEvent({
          name: 'call.ended',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          actor_guid: null,
          data: {
            call_guid: existingCall.call_guid,
            direction: existingCall.direction,
            seconds: durationSeconds,
            cost_usd: costUsd,
          },
        }),
      );

      return { accepted: true, action: 'ended', call_guid: existingCall.call_guid };
    }

    return { accepted: true, action: 'ignored', call_guid: existingCall?.call_guid ?? null };
  }

  private async resolveToolCallContext(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
  }): Promise<{ instanceGuid: string; callGuid: string }> {
    let instanceGuid = params.instanceGuid?.trim() || '';
    let callGuid = params.callGuid?.trim() || '';

    if ((!instanceGuid || !callGuid) && params.callControlId) {
      const byCcid = await this.store.findCallByControlId(params.callControlId.trim());
      if (byCcid) {
        instanceGuid = instanceGuid || byCcid.instance_guid;
        callGuid = callGuid || byCcid.call_guid;
      }
    }

    this.assertGuid(instanceGuid, 'instance_guid');
    this.assertGuid(callGuid, 'call_guid');
    return { instanceGuid, callGuid };
  }

  private async fetchCalnodeSlotsRange(eventSlug: string, start: Date, end: Date): Promise<Array<{ start: string }>> {
    const url = `${this.config.calnodeUrl}/v1/event-types/${encodeURIComponent(eventSlug)}/slots?start=${encodeURIComponent(start.toISOString())}&end=${encodeURIComponent(end.toISOString())}`;
    const res = await fetch(url, { signal: AbortSignal.timeout(3000) });
    if (!res.ok) return [];
    const data = (await res.json()) as { slots?: Array<{ start: string }> };
    return data.slots ?? [];
  }

  private async fetchNextOpenSlotsText(
    eventSlug: string,
    timezone: string,
    requestedStartTime?: string,
  ): Promise<string> {
    try {
      const now = new Date();
      // Cover remaining days of the current week plus all of next week (up to Sunday end of next week in timezone).
      const weekdayShort = new Intl.DateTimeFormat('en-US', { timeZone: timezone, weekday: 'short' }).format(now);
      const weekdayMap: Record<string, number> = { Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6, Sun: 7 };
      const dayOfWeek = weekdayMap[weekdayShort] ?? 1;
      const daysUntilEndOfNextWeek = 7 - dayOfWeek + 8; // includes timezone offset buffer through end of next week

      const week1End = new Date(now.getTime() + 7 * 24 * 3600_000);
      const week2End = new Date(now.getTime() + daysUntilEndOfNextWeek * 24 * 3600_000);

      const dayKeyFmt = new Intl.DateTimeFormat('en-CA', {
        timeZone: timezone,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      });
      const todayKey = dayKeyFmt.format(now);
      const [ty, tm, td] = todayKey.split('-').map(Number);
      const endOfNextWeekKey = new Date(Date.UTC(ty, tm - 1, td + (7 - dayOfWeek + 7))).toISOString().slice(0, 10);

      const rangeQueries: Array<Promise<Array<{ start: string }>>> = [
        this.fetchCalnodeSlotsRange(eventSlug, now, week1End),
        this.fetchCalnodeSlotsRange(eventSlug, week1End, week2End),
      ];

      const reqDate = requestedStartTime ? new Date(requestedStartTime) : null;
      const hasValidFutureReq = Boolean(reqDate && !Number.isNaN(reqDate.getTime()) && reqDate.getTime() >= now.getTime() - 24 * 3600_000);
      const requestedDayKey = hasValidFutureReq && reqDate ? dayKeyFmt.format(reqDate) : null;

      if (hasValidFutureReq && reqDate && reqDate.getTime() > week2End.getTime()) {
        const reqWinStart = new Date(Math.max(now.getTime(), reqDate.getTime() - 24 * 3600_000));
        const reqWinEnd = new Date(reqDate.getTime() + 36 * 3600_000);
        rangeQueries.push(this.fetchCalnodeSlotsRange(eventSlug, reqWinStart, reqWinEnd));
      }

      const settled = await Promise.allSettled(rangeQueries);
      const seen = new Set<string>();
      const rawSlots: Array<{ start: string }> = [];
      for (const r of settled) {
        if (r.status !== 'fulfilled') continue;
        for (const s of r.value) {
          if (s.start && !seen.has(s.start)) {
            seen.add(s.start);
            rawSlots.push(s);
          }
        }
      }
      rawSlots.sort((a, b) => Date.parse(a.start) - Date.parse(b.start));
      if (rawSlots.length === 0) return '';

      const dayLabelFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        weekday: 'short',
        month: 'short',
        day: 'numeric',
      });
      const timeFmt = new Intl.DateTimeFormat('en-US', {
        timeZone: timezone,
        hour: 'numeric',
        minute: '2-digit',
        timeZoneName: 'short',
      });

      const byDay = new Map<string, { label: string; slots: Array<{ start: string; timeText: string }> }>();
      for (const s of rawSlots) {
        const dt = new Date(s.start);
        const dayKey = dayKeyFmt.format(dt);
        let entry = byDay.get(dayKey);
        if (!entry) {
          entry = { label: dayLabelFmt.format(dt), slots: [] };
          byDay.set(dayKey, entry);
        }
        entry.slots.push({ start: s.start, timeText: timeFmt.format(dt) });
      }

      const parts: string[] = [];
      if (requestedDayKey && byDay.has(requestedDayKey)) {
        const reqEntry = byDay.get(requestedDayKey)!;
        const reqTimes = reqEntry.slots.slice(0, 8).map((s) => `${s.timeText} [${s.start}]`).join(', ');
        parts.push(`Open slots on requested date ${reqEntry.label}: ${reqTimes}`);
      }

      const daySummaries: string[] = [];
      for (const [dayKey, entry] of byDay) {
        if (dayKey > endOfNextWeekKey || entry.slots.length === 0) continue;
        const first = entry.slots[0];
        const last = entry.slots[entry.slots.length - 1];
        const mid = entry.slots[Math.floor(entry.slots.length / 2)];
        if (entry.slots.length === 1) {
          daySummaries.push(`${entry.label}: ${first.timeText} [${first.start}]`);
        } else {
          daySummaries.push(
            `${entry.label}: ${first.timeText} to ${last.timeText} (${entry.slots.length} open slots, e.g. ${first.timeText} [${first.start}], ${mid.timeText} [${mid.start}])`,
          );
        }
      }

      if (daySummaries.length > 0) {
        parts.push(`Current & next week availability (${timezone}): ${daySummaries.join('; ')}`);
      }
      return parts.join('. ');
    } catch {
      return '';
    }
  }

  async bookConsultation(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
    idempotencyKey: string;
    callerName: string;
    callerEmail: string;
    startTime: string;
    notes?: string;
  }): Promise<{ status: 'booked' | 'failed'; booking_id: string | null; event: string; timezone: string; start_time: string; message: string | null }> {
    const ctx = await this.resolveToolCallContext(params);

    const rec = await this.store.getReceptionist(ctx.instanceGuid);
    if (!rec) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }

    const eventSlug = rec.template_json.calendar.event;
    const timezone = rec.template_json.calendar.timezone;

    const requestedMs = Date.parse(params.startTime);
    if (!Number.isNaN(requestedMs) && requestedMs < Date.now() - 60_000) {
      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      const openSlots = await this.fetchNextOpenSlotsText(eventSlug, timezone, params.startTime);
      return {
        status: 'failed',
        booking_id: null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: openSlots
          ? `Requested time ${params.startTime} is in the past (current UTC time is ${new Date().toISOString()}). Available open slots: ${openSlots}`
          : `Requested time ${params.startTime} is in the past (current UTC time is ${new Date().toISOString()}).`,
      };
    }

    try {
      const res = await fetch(this.config.n8nBookingWebhookUrl, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.config.n8nWebhookSecret ? { 'X-Webhook-Secret': this.config.n8nWebhookSecret } : {}),
        },
        body: JSON.stringify({
          idempotency_key: params.idempotencyKey,
          event_type_slug: eventSlug,
          start_at: params.startTime,
          name: params.callerName,
          email: params.callerEmail,
          timezone,
          notes: params.notes ?? '',
        }),
      });

      const body = (await res.json().catch(() => ({}))) as { ok?: boolean; booking?: { id?: string }; error?: string };
      if (!res.ok || body.ok === false) {
        await this.events.emit(
          buildEvent({
            name: 'booking.made',
            outcome: 'failed',
            template_guid: rec.template_guid,
            instance_guid: rec.instance_guid,
            data: { call_guid: ctx.callGuid },
          }),
        );
        const openSlots = await this.fetchNextOpenSlotsText(eventSlug, timezone, params.startTime);
        const baseMsg = body.error ?? `Booking webhook failed (${res.status}).`;
        return {
          status: 'failed',
          booking_id: null,
          event: eventSlug,
          timezone,
          start_time: params.startTime,
          message: openSlots ? `${baseMsg} Available open slots: ${openSlots}` : baseMsg,
        };
      }

      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'ok',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      return {
        status: 'booked',
        booking_id: body.booking?.id ?? null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: null,
      };
    } catch (err) {
      await this.events.emit(
        buildEvent({
          name: 'booking.made',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      return {
        status: 'failed',
        booking_id: null,
        event: eventSlug,
        timezone,
        start_time: params.startTime,
        message: (err as Error).message,
      };
    }
  }

  async transferCall(params: {
    instanceGuid?: string;
    callGuid?: string;
    callControlId?: string;
    targetId: string;
  }): Promise<{ status: 'transferred' | 'failed'; call_guid: string; target_id: string; message: string | null }> {
    const ctx = await this.resolveToolCallContext(params);

    const rec = await this.store.getReceptionist(ctx.instanceGuid);
    if (!rec) {
      throw new AppProblemError('not-found', 'Receptionist not found.', 404);
    }

    if (!rec.template_json.transfer_to.includes(params.targetId)) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('rule-violation', `Target "${params.targetId}" is not in transfer_to.`, 400);
    }

    const targetNumber = this.config.transferTargets[params.targetId];
    if (!targetNumber) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('rule-violation', `No telephone number is configured for target "${params.targetId}".`, 400);
    }

    const call = await this.store.getCall(ctx.callGuid);
    const connection = await this.store.getTelnyxConnection(rec.owner_guid);
    if (!call || !call.telnyx_call_control_id || !connection) {
      await this.events.emit(
        buildEvent({
          name: 'call.transferred',
          outcome: 'failed',
          template_guid: rec.template_guid,
          instance_guid: rec.instance_guid,
          data: { call_guid: ctx.callGuid },
        }),
      );
      throw new AppProblemError('not-found', 'Active call control session not found.', 404);
    }

    const apiKey = decryptSecret(connection.encrypted_api_key, this.config.secretEncryptionKey);
    await this.telnyx.transferCall(apiKey, call.telnyx_call_control_id, targetNumber);
    await this.store.updateCall({ callGuid: call.call_guid, outcome: 'transferred' });

    await this.events.emit(
      buildEvent({
        name: 'call.transferred',
        outcome: 'ok',
        template_guid: rec.template_guid,
        instance_guid: rec.instance_guid,
        data: { call_guid: ctx.callGuid },
      }),
    );

    return {
      status: 'transferred',
      call_guid: ctx.callGuid,
      target_id: params.targetId,
      message: null,
    };
  }
}
