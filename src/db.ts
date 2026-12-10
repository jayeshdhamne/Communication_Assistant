// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import pg from 'pg';
import type {
  CallRecord,
  ChangeRecord,
  OutboundCallRequestRecord,
  ReceptionistTemplate,
  StoredCallRecord,
  StoredReceptionist,
  TelnyxConnectionRecord,
  TestCallerRecord,
} from './types.js';

const { Pool } = pg;

export interface Store {
  upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord>;
  getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null>;

  upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord>;
  listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]>;
  getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null>;
  findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null>;

  createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist>;
  getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null>;
  listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]>;
  findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null>;
  findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null>;
  markReceptionistSuperseded(instanceGuid: string): Promise<void>;

  createChange(rec: ChangeRecord): Promise<ChangeRecord>;
  getChange(changeGuid: string): Promise<ChangeRecord | null>;
  listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]>;
  updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord>;

  createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord>;
  getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null>;
  listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]>;
  updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord>;

  createCall(rec: StoredCallRecord): Promise<StoredCallRecord>;
  getCall(callGuid: string): Promise<StoredCallRecord | null>;
  findCallByControlId(controlId: string): Promise<StoredCallRecord | null>;
  updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord>;
  listCalls(ownerGuid: string, instanceGuid?: string, limit?: number, offset?: number): Promise<{ calls: CallRecord[]; total: number }>;
  getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }>;

  getIdempotent(ownerGuid: string, operation: string, idempotencyKey: string): Promise<{ status: number; body: unknown } | null>;
  saveIdempotent(ownerGuid: string, operation: string, idempotencyKey: string, status: number, body: unknown): Promise<void>;
}

function toIso(val: Date | string | null): string | null {
  if (val === null) return null;
  return val instanceof Date ? val.toISOString() : new Date(val).toISOString();
}

export class PostgresStore implements Store {
  private readonly pool: pg.Pool;

  constructor(connectionString: string) {
    this.pool = new Pool({
      connectionString,
      ssl: connectionString.includes('supabase.com') ? { rejectUnauthorized: false } : undefined,
    });
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord> {
    const res = await this.pool.query(
      `INSERT INTO telnyx_connections (owner_guid, encrypted_api_key, encrypted_public_key, phone_number, updated_at)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_guid) DO UPDATE SET
         encrypted_api_key = EXCLUDED.encrypted_api_key,
         encrypted_public_key = COALESCE(EXCLUDED.encrypted_public_key, telnyx_connections.encrypted_public_key),
         phone_number = COALESCE(EXCLUDED.phone_number, telnyx_connections.phone_number),
         updated_at = EXCLUDED.updated_at
       RETURNING *`,
      [rec.owner_guid, rec.encrypted_api_key, rec.encrypted_public_key, rec.phone_number, rec.updated_at],
    );
    const r = res.rows[0];
    return {
      owner_guid: r.owner_guid,
      encrypted_api_key: r.encrypted_api_key,
      encrypted_public_key: r.encrypted_public_key,
      phone_number: r.phone_number,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null> {
    const res = await this.pool.query(`SELECT * FROM telnyx_connections WHERE owner_guid = $1`, [ownerGuid]);
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      owner_guid: r.owner_guid,
      encrypted_api_key: r.encrypted_api_key,
      encrypted_public_key: r.encrypted_public_key,
      phone_number: r.phone_number,
      updated_at: toIso(r.updated_at)!,
    };
  }

  async upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord> {
    const res = await this.pool.query(
      `INSERT INTO test_callers (test_caller_id, owner_guid, label, phone_number, agreed_in_writing, created_at)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (owner_guid, phone_number) DO UPDATE SET
         label = EXCLUDED.label,
         agreed_in_writing = EXCLUDED.agreed_in_writing
       RETURNING *`,
      [rec.test_caller_id, rec.owner_guid, rec.label, rec.phone_number, rec.agreed_in_writing, rec.created_at],
    );
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 ORDER BY created_at ASC`,
      [ownerGuid],
    );
    return res.rows.map((r) => ({
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    }));
  }

  async getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 AND test_caller_id = $2`,
      [ownerGuid, testCallerId],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  async findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null> {
    const res = await this.pool.query(
      `SELECT * FROM test_callers WHERE owner_guid = $1 AND phone_number = $2 AND agreed_in_writing = TRUE`,
      [ownerGuid, phoneNumber],
    );
    if (res.rows.length === 0) return null;
    const r = res.rows[0];
    return {
      test_caller_id: r.test_caller_id,
      owner_guid: r.owner_guid,
      label: r.label,
      phone_number: r.phone_number,
      agreed_in_writing: r.agreed_in_writing,
      created_at: toIso(r.created_at)!,
    };
  }

  private mapReceptionist(r: pg.QueryResultRow): StoredReceptionist {
    return {
      instance_guid: r.instance_guid,
      template_guid: r.template_guid,
      parent_template_guid: r.parent_template_guid,
      owner_guid: r.owner_guid,
      name: r.name,
      telnyx_assistant_id: r.telnyx_assistant_id,
      phone_number: r.phone_number,
      template_json: r.template_json as ReceptionistTemplate,
      status: r.status,
      active: r.active,
      recording: 'off',
      created_at: toIso(r.created_at)!,
    };
  }

  async createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist> {
    const res = await this.pool.query(
      `INSERT INTO receptionists
         (instance_guid, template_guid, parent_template_guid, owner_guid, name, telnyx_assistant_id, phone_number, template_json, status, active, created_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING *`,
      [
        rec.instance_guid,
        rec.template_guid,
        rec.parent_template_guid,
        rec.owner_guid,
        rec.name,
        rec.telnyx_assistant_id,
        rec.phone_number,
        JSON.stringify(rec.template_json),
        rec.status,
        rec.active,
        rec.created_at,
      ],
    );
    return this.mapReceptionist(res.rows[0]);
  }

  async getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(`SELECT * FROM receptionists WHERE instance_guid = $1`, [instanceGuid]);
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE owner_guid = $1 ORDER BY created_at DESC`,
      [ownerGuid],
    );
    return res.rows.map((r) => this.mapReceptionist(r));
  }

  async findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE phone_number = $1 AND active = TRUE ORDER BY created_at DESC LIMIT 1`,
      [phoneNumber],
    );
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null> {
    const res = await this.pool.query(
      `SELECT * FROM receptionists WHERE telnyx_assistant_id = $1 LIMIT 1`,
      [assistantId],
    );
    return res.rows[0] ? this.mapReceptionist(res.rows[0]) : null;
  }

  async markReceptionistSuperseded(instanceGuid: string): Promise<void> {
    await this.pool.query(
      `UPDATE receptionists SET status = 'superseded', active = FALSE WHERE instance_guid = $1`,
      [instanceGuid],
    );
  }

  private mapChange(r: pg.QueryResultRow): ChangeRecord {
    return {
      change_guid: r.change_guid,
      instance_guid: r.instance_guid,
      template_guid: r.template_guid,
      owner_guid: r.owner_guid,
      field: r.field,
      greeting: r.greeting,
      knowledge: r.knowledge,
      reason: r.reason,
      status: r.status,
      new_template_guid: r.new_template_guid,
      new_instance_guid: r.new_instance_guid,
      created_at: toIso(r.created_at)!,
      decided_at: toIso(r.decided_at),
    };
  }

  async createChange(rec: ChangeRecord): Promise<ChangeRecord> {
    const res = await this.pool.query(
      `INSERT INTO proposed_changes
         (change_guid, instance_guid, template_guid, owner_guid, field, greeting, knowledge, reason, status, new_template_guid, new_instance_guid, created_at, decided_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13)
       RETURNING *`,
      [
        rec.change_guid,
        rec.instance_guid,
        rec.template_guid,
        rec.owner_guid,
        rec.field,
        rec.greeting,
        rec.knowledge ? JSON.stringify(rec.knowledge) : null,
        rec.reason,
        rec.status,
        rec.new_template_guid,
        rec.new_instance_guid,
        rec.created_at,
        rec.decided_at,
      ],
    );
    return this.mapChange(res.rows[0]);
  }

  async getChange(changeGuid: string): Promise<ChangeRecord | null> {
    const res = await this.pool.query(`SELECT * FROM proposed_changes WHERE change_guid = $1`, [changeGuid]);
    return res.rows[0] ? this.mapChange(res.rows[0]) : null;
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    const res = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM proposed_changes WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY created_at DESC`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(
          `SELECT * FROM proposed_changes WHERE owner_guid = $1 ORDER BY created_at DESC`,
          [ownerGuid],
        );
    return res.rows.map((r) => this.mapChange(r));
  }

  async updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord> {
    const res = await this.pool.query(
      `UPDATE proposed_changes
       SET status = $2, new_template_guid = $3, new_instance_guid = $4, decided_at = $5
       WHERE change_guid = $1
       RETURNING *`,
      [params.changeGuid, params.status, params.newTemplateGuid, params.newInstanceGuid, params.decidedAt],
    );
    return this.mapChange(res.rows[0]);
  }

  private mapOutbound(r: pg.QueryResultRow): OutboundCallRequestRecord {
    return {
      request_guid: r.request_guid,
      instance_guid: r.instance_guid,
      owner_guid: r.owner_guid,
      test_caller_id: r.test_caller_id,
      reason: r.reason,
      status: r.status,
      call_guid: r.call_guid,
      created_at: toIso(r.created_at)!,
      approved_at: toIso(r.approved_at),
    };
  }

  async createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord> {
    const res = await this.pool.query(
      `INSERT INTO outbound_call_requests
         (request_guid, instance_guid, owner_guid, test_caller_id, reason, status, call_guid, created_at, approved_at)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
       RETURNING *`,
      [
        rec.request_guid,
        rec.instance_guid,
        rec.owner_guid,
        rec.test_caller_id,
        rec.reason,
        rec.status,
        rec.call_guid,
        rec.created_at,
        rec.approved_at,
      ],
    );
    return this.mapOutbound(res.rows[0]);
  }

  async getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null> {
    const res = await this.pool.query(`SELECT * FROM outbound_call_requests WHERE request_guid = $1`, [requestGuid]);
    return res.rows[0] ? this.mapOutbound(res.rows[0]) : null;
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    const res = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM outbound_call_requests WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY created_at DESC`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(
          `SELECT * FROM outbound_call_requests WHERE owner_guid = $1 ORDER BY created_at DESC`,
          [ownerGuid],
        );
    return res.rows.map((r) => this.mapOutbound(r));
  }

  async updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord> {
    const res = await this.pool.query(
      `UPDATE outbound_call_requests
       SET status = $2, call_guid = $3, approved_at = $4
       WHERE request_guid = $1
       RETURNING *`,
      [params.requestGuid, params.status, params.callGuid, params.approvedAt],
    );
    return this.mapOutbound(res.rows[0]);
  }

  private mapCall(r: pg.QueryResultRow): StoredCallRecord {
    return {
      call_guid: r.call_guid,
      instance_guid: r.instance_guid,
      owner_guid: r.owner_guid,
      telnyx_call_control_id: r.telnyx_call_control_id,
      started_at: toIso(r.started_at)!,
      ended_at: toIso(r.ended_at),
      duration_seconds: Number(r.duration_seconds),
      direction: r.direction,
      outcome: r.outcome,
      cost_usd: Number(r.cost_usd),
    };
  }

  async createCall(rec: StoredCallRecord): Promise<StoredCallRecord> {
    const res = await this.pool.query(
      `INSERT INTO calls
         (call_guid, instance_guid, owner_guid, telnyx_call_control_id, started_at, ended_at, duration_seconds, direction, outcome, cost_usd)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)
       RETURNING *`,
      [
        rec.call_guid,
        rec.instance_guid,
        rec.owner_guid,
        rec.telnyx_call_control_id,
        rec.started_at,
        rec.ended_at,
        rec.duration_seconds,
        rec.direction,
        rec.outcome,
        rec.cost_usd,
      ],
    );
    return this.mapCall(res.rows[0]);
  }

  async getCall(callGuid: string): Promise<StoredCallRecord | null> {
    const res = await this.pool.query(`SELECT * FROM calls WHERE call_guid = $1`, [callGuid]);
    return res.rows[0] ? this.mapCall(res.rows[0]) : null;
  }

  async findCallByControlId(controlId: string): Promise<StoredCallRecord | null> {
    const res = await this.pool.query(`SELECT * FROM calls WHERE telnyx_call_control_id = $1`, [controlId]);
    return res.rows[0] ? this.mapCall(res.rows[0]) : null;
  }

  async updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord> {
    const res = await this.pool.query(
      `UPDATE calls SET
         ended_at = COALESCE($2, ended_at),
         duration_seconds = COALESCE($3, duration_seconds),
         outcome = COALESCE($4, outcome),
         cost_usd = COALESCE($5, cost_usd)
       WHERE call_guid = $1
       RETURNING *`,
      [
        params.callGuid,
        params.endedAt ?? null,
        params.durationSeconds ?? null,
        params.outcome ?? null,
        params.costUsd ?? null,
      ],
    );
    return this.mapCall(res.rows[0]);
  }

  async listCalls(
    ownerGuid: string,
    instanceGuid?: string,
    limit = 50,
    offset = 0,
  ): Promise<{ calls: CallRecord[]; total: number }> {
    const countRes = instanceGuid
      ? await this.pool.query(
          `SELECT COUNT(*)::int AS total FROM calls WHERE owner_guid = $1 AND instance_guid = $2`,
          [ownerGuid, instanceGuid],
        )
      : await this.pool.query(`SELECT COUNT(*)::int AS total FROM calls WHERE owner_guid = $1`, [ownerGuid]);

    const rowsRes = instanceGuid
      ? await this.pool.query(
          `SELECT * FROM calls WHERE owner_guid = $1 AND instance_guid = $2 ORDER BY started_at DESC LIMIT $3 OFFSET $4`,
          [ownerGuid, instanceGuid, limit, offset],
        )
      : await this.pool.query(
          `SELECT * FROM calls WHERE owner_guid = $1 ORDER BY started_at DESC LIMIT $2 OFFSET $3`,
          [ownerGuid, limit, offset],
        );

    return {
      calls: rowsRes.rows.map((r) => {
        const c = this.mapCall(r);
        return {
          call_guid: c.call_guid,
          instance_guid: c.instance_guid,
          owner_guid: c.owner_guid,
          started_at: c.started_at,
          ended_at: c.ended_at,
          duration_seconds: c.duration_seconds,
          direction: c.direction,
          outcome: c.outcome,
          cost_usd: c.cost_usd,
        };
      }),
      total: Number(countRes.rows[0].total),
    };
  }

  async getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }> {
    const start = `${utcDatePrefix}T00:00:00.000Z`;
    const end = `${utcDatePrefix}T23:59:59.999Z`;
    const res = await this.pool.query(
      `SELECT COUNT(*)::int AS cnt, COALESCE(SUM(cost_usd), 0)::float AS total_cost
       FROM calls
       WHERE instance_guid = $1 AND started_at >= $2 AND started_at <= $3 AND outcome <> 'refused'`,
      [instanceGuid, start, end],
    );
    return {
      callsCount: Number(res.rows[0].cnt),
      totalCostUsd: Number(res.rows[0].total_cost),
    };
  }

  async getIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown } | null> {
    const res = await this.pool.query(
      `SELECT response_status, response_body FROM idempotency_keys
       WHERE owner_guid = $1 AND operation = $2 AND idempotency_key = $3`,
      [ownerGuid, operation, idempotencyKey],
    );
    if (res.rows.length === 0) return null;
    return { status: res.rows[0].response_status, body: res.rows[0].response_body };
  }

  async saveIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    await this.pool.query(
      `INSERT INTO idempotency_keys (owner_guid, operation, idempotency_key, response_status, response_body)
       VALUES ($1, $2, $3, $4, $5)
       ON CONFLICT (owner_guid, operation, idempotency_key) DO NOTHING`,
      [ownerGuid, operation, idempotencyKey, status, JSON.stringify(body)],
    );
  }
}

export class MemoryStore implements Store {
  private readonly connections = new Map<string, TelnyxConnectionRecord>();
  private readonly testCallers = new Map<string, TestCallerRecord>();
  private readonly receptionists = new Map<string, StoredReceptionist>();
  private readonly changes = new Map<string, ChangeRecord>();
  private readonly outbound = new Map<string, OutboundCallRequestRecord>();
  private readonly calls = new Map<string, StoredCallRecord>();
  private readonly idempotency = new Map<string, { status: number; body: unknown }>();

  async upsertTelnyxConnection(rec: TelnyxConnectionRecord): Promise<TelnyxConnectionRecord> {
    const prev = this.connections.get(rec.owner_guid);
    const next: TelnyxConnectionRecord = {
      owner_guid: rec.owner_guid,
      encrypted_api_key: rec.encrypted_api_key,
      encrypted_public_key: rec.encrypted_public_key ?? prev?.encrypted_public_key ?? null,
      phone_number: rec.phone_number ?? prev?.phone_number ?? null,
      updated_at: rec.updated_at,
    };
    this.connections.set(rec.owner_guid, next);
    return structuredClone(next);
  }

  async getTelnyxConnection(ownerGuid: string): Promise<TelnyxConnectionRecord | null> {
    const rec = this.connections.get(ownerGuid);
    return rec ? structuredClone(rec) : null;
  }

  async upsertTestCaller(rec: TestCallerRecord): Promise<TestCallerRecord> {
    for (const existing of this.testCallers.values()) {
      if (existing.owner_guid === rec.owner_guid && existing.phone_number === rec.phone_number) {
        const updated = { ...existing, label: rec.label, agreed_in_writing: rec.agreed_in_writing };
        this.testCallers.set(existing.test_caller_id, updated);
        return structuredClone(updated);
      }
    }
    this.testCallers.set(rec.test_caller_id, structuredClone(rec));
    return structuredClone(rec);
  }

  async listTestCallers(ownerGuid: string): Promise<TestCallerRecord[]> {
    return [...this.testCallers.values()]
      .filter((r) => r.owner_guid === ownerGuid)
      .map((r) => structuredClone(r));
  }

  async getTestCaller(ownerGuid: string, testCallerId: string): Promise<TestCallerRecord | null> {
    const rec = this.testCallers.get(testCallerId);
    return rec && rec.owner_guid === ownerGuid ? structuredClone(rec) : null;
  }

  async findTestCallerByPhone(ownerGuid: string, phoneNumber: string): Promise<TestCallerRecord | null> {
    for (const r of this.testCallers.values()) {
      if (r.owner_guid === ownerGuid && r.phone_number === phoneNumber && r.agreed_in_writing) {
        return structuredClone(r);
      }
    }
    return null;
  }

  async createReceptionist(rec: StoredReceptionist): Promise<StoredReceptionist> {
    this.receptionists.set(rec.instance_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getReceptionist(instanceGuid: string): Promise<StoredReceptionist | null> {
    const r = this.receptionists.get(instanceGuid);
    return r ? structuredClone(r) : null;
  }

  async listReceptionists(ownerGuid: string): Promise<StoredReceptionist[]> {
    return [...this.receptionists.values()]
      .filter((r) => r.owner_guid === ownerGuid)
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((r) => structuredClone(r));
  }

  async findActiveReceptionistByPhone(phoneNumber: string): Promise<StoredReceptionist | null> {
    const matches = [...this.receptionists.values()]
      .filter((r) => r.phone_number === phoneNumber && r.active)
      .sort((a, b) => b.created_at.localeCompare(a.created_at));
    return matches[0] ? structuredClone(matches[0]) : null;
  }

  async findReceptionistByAssistantId(assistantId: string): Promise<StoredReceptionist | null> {
    for (const r of this.receptionists.values()) {
      if (r.telnyx_assistant_id === assistantId) return structuredClone(r);
    }
    return null;
  }

  async markReceptionistSuperseded(instanceGuid: string): Promise<void> {
    const r = this.receptionists.get(instanceGuid);
    if (r) {
      r.status = 'superseded';
      r.active = false;
    }
  }

  async createChange(rec: ChangeRecord): Promise<ChangeRecord> {
    this.changes.set(rec.change_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getChange(changeGuid: string): Promise<ChangeRecord | null> {
    const c = this.changes.get(changeGuid);
    return c ? structuredClone(c) : null;
  }

  async listChanges(ownerGuid: string, instanceGuid?: string): Promise<ChangeRecord[]> {
    return [...this.changes.values()]
      .filter((c) => c.owner_guid === ownerGuid && (!instanceGuid || c.instance_guid === instanceGuid))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((c) => structuredClone(c));
  }

  async updateChangeDecision(params: {
    changeGuid: string;
    status: 'approved' | 'rejected';
    newTemplateGuid: string | null;
    newInstanceGuid: string | null;
    decidedAt: string;
  }): Promise<ChangeRecord> {
    const c = this.changes.get(params.changeGuid)!;
    c.status = params.status;
    c.new_template_guid = params.newTemplateGuid;
    c.new_instance_guid = params.newInstanceGuid;
    c.decided_at = params.decidedAt;
    return structuredClone(c);
  }

  async createOutboundRequest(rec: OutboundCallRequestRecord): Promise<OutboundCallRequestRecord> {
    this.outbound.set(rec.request_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getOutboundRequest(requestGuid: string): Promise<OutboundCallRequestRecord | null> {
    const r = this.outbound.get(requestGuid);
    return r ? structuredClone(r) : null;
  }

  async listOutboundRequests(ownerGuid: string, instanceGuid?: string): Promise<OutboundCallRequestRecord[]> {
    return [...this.outbound.values()]
      .filter((r) => r.owner_guid === ownerGuid && (!instanceGuid || r.instance_guid === instanceGuid))
      .sort((a, b) => b.created_at.localeCompare(a.created_at))
      .map((r) => structuredClone(r));
  }

  async updateOutboundRequest(params: {
    requestGuid: string;
    status: 'approved' | 'placed' | 'refused';
    callGuid: string | null;
    approvedAt: string | null;
  }): Promise<OutboundCallRequestRecord> {
    const r = this.outbound.get(params.requestGuid)!;
    r.status = params.status;
    r.call_guid = params.callGuid;
    r.approved_at = params.approvedAt;
    return structuredClone(r);
  }

  async createCall(rec: StoredCallRecord): Promise<StoredCallRecord> {
    this.calls.set(rec.call_guid, structuredClone(rec));
    return structuredClone(rec);
  }

  async getCall(callGuid: string): Promise<StoredCallRecord | null> {
    const c = this.calls.get(callGuid);
    return c ? structuredClone(c) : null;
  }

  async findCallByControlId(controlId: string): Promise<StoredCallRecord | null> {
    for (const c of this.calls.values()) {
      if (c.telnyx_call_control_id === controlId) return structuredClone(c);
    }
    return null;
  }

  async updateCall(params: {
    callGuid: string;
    endedAt?: string | null;
    durationSeconds?: number;
    outcome?: CallRecord['outcome'];
    costUsd?: number;
  }): Promise<StoredCallRecord> {
    const c = this.calls.get(params.callGuid)!;
    if (params.endedAt !== undefined) c.ended_at = params.endedAt;
    if (params.durationSeconds !== undefined) c.duration_seconds = params.durationSeconds;
    if (params.outcome !== undefined) c.outcome = params.outcome;
    if (params.costUsd !== undefined) c.cost_usd = params.costUsd;
    return structuredClone(c);
  }

  async listCalls(
    ownerGuid: string,
    instanceGuid?: string,
    limit = 50,
    offset = 0,
  ): Promise<{ calls: CallRecord[]; total: number }> {
    const all = [...this.calls.values()]
      .filter((c) => c.owner_guid === ownerGuid && (!instanceGuid || c.instance_guid === instanceGuid))
      .sort((a, b) => b.started_at.localeCompare(a.started_at));
    const sliced = all.slice(offset, offset + limit).map((c) => ({
      call_guid: c.call_guid,
      instance_guid: c.instance_guid,
      owner_guid: c.owner_guid,
      started_at: c.started_at,
      ended_at: c.ended_at,
      duration_seconds: c.duration_seconds,
      direction: c.direction,
      outcome: c.outcome,
      cost_usd: c.cost_usd,
    }));
    return { calls: sliced, total: all.length };
  }

  async getTodayUsage(instanceGuid: string, utcDatePrefix: string): Promise<{ callsCount: number; totalCostUsd: number }> {
    let callsCount = 0;
    let totalCostUsd = 0;
    for (const c of this.calls.values()) {
      if (c.instance_guid === instanceGuid && c.started_at.startsWith(utcDatePrefix) && c.outcome !== 'refused') {
        callsCount += 1;
        totalCostUsd += c.cost_usd;
      }
    }
    return { callsCount, totalCostUsd };
  }

  async getIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
  ): Promise<{ status: number; body: unknown } | null> {
    return this.idempotency.get(`${ownerGuid}:${operation}:${idempotencyKey}`) ?? null;
  }

  async saveIdempotent(
    ownerGuid: string,
    operation: string,
    idempotencyKey: string,
    status: number,
    body: unknown,
  ): Promise<void> {
    const key = `${ownerGuid}:${operation}:${idempotencyKey}`;
    if (!this.idempotency.has(key)) {
      this.idempotency.set(key, { status, body: structuredClone(body) });
    }
  }
}
