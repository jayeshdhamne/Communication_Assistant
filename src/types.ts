// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

export type ProblemType =
  | 'invalid-request'
  | 'template-fails-schema'
  | 'hash-mismatch'
  | 'secret-found'
  | 'not-signed-in'
  | 'not-allowed'
  | 'not-found'
  | 'rule-violation'
  | 'limit-reached'
  | 'invalid-signature'
  | 'internal';

export interface ProblemErrorItem {
  path: string;
  message: string;
}

export interface Problem {
  type: ProblemType;
  title: string;
  status: number;
  errors?: ProblemErrorItem[];
}

export interface KnowledgeItem {
  title: string;
  text: string;
}

export interface ReceptionistTemplate {
  schema_version: '1.0.0';
  name: string;
  business: string;
  greeting: string;
  says_it_is_ai: true;
  voice: string;
  language: string;
  knowledge: KnowledgeItem[];
  calendar: {
    provider: 'calnode';
    event: string;
    timezone: string;
  };
  transfer_to: string[];
  outbound: {
    allowed: boolean;
    needs_owner_approval: true;
  };
  limits: {
    calls_per_day: number;
    minutes_per_call: number;
    cost_per_day_usd: number;
  };
  recording: 'off';
}

export interface GatewayReceipt {
  receipt_guid: string;
  record_sha256: string;
  archived_at: string;
}

export interface TemplateRecord {
  guid: string;
  name: string;
  parent_template_guid: string | null;
  schema: Record<string, unknown>;
  template: ReceptionistTemplate;
  source_uri: string | null;
  owner_guid: string;
  status: 'registered';
  receipt: GatewayReceipt;
}

export interface InstanceRecord {
  guid: string;
  name: string;
  template_guid: string;
  configuration: Record<string, unknown>;
  configuration_hash: string;
  location: string;
  owner_guid: string;
  status: 'registered';
  receipt: GatewayReceipt;
}

export interface ReceptionistRecord {
  instance_guid: string;
  template_guid: string;
  parent_template_guid: string | null;
  owner_guid: string;
  name: string;
  telnyx_assistant_id: string;
  status: 'active' | 'superseded';
  active: boolean;
  recording: 'off';
  created_at: string;
}

export interface StoredReceptionist extends ReceptionistRecord {
  phone_number: string | null;
  template_json: ReceptionistTemplate;
}

export interface ChangeRecord {
  change_guid: string;
  instance_guid: string;
  template_guid: string;
  owner_guid: string;
  field: 'greeting' | 'knowledge';
  greeting: string | null;
  knowledge: KnowledgeItem[] | null;
  reason: string | null;
  status: 'pending' | 'approved' | 'rejected';
  new_template_guid: string | null;
  new_instance_guid: string | null;
  created_at: string;
  decided_at: string | null;
}

export interface TestCallerRecord {
  test_caller_id: string;
  owner_guid: string;
  label: string;
  phone_number: string;
  agreed_in_writing: boolean;
  created_at: string;
}

export interface OutboundCallRequestRecord {
  request_guid: string;
  instance_guid: string;
  owner_guid: string;
  test_caller_id: string;
  reason: string;
  status: 'pending' | 'approved' | 'placed' | 'refused';
  call_guid: string | null;
  created_at: string;
  approved_at: string | null;
}

export interface CallRecord {
  call_guid: string;
  instance_guid: string;
  owner_guid: string;
  started_at: string;
  ended_at: string | null;
  duration_seconds: number;
  direction: 'inbound' | 'outbound';
  outcome: 'in_progress' | 'completed' | 'refused' | 'transferred' | 'failed';
  cost_usd: number;
}

export interface StoredCallRecord extends CallRecord {
  telnyx_call_control_id: string | null;
}

export interface TelnyxConnectionRecord {
  owner_guid: string;
  encrypted_api_key: string;
  encrypted_public_key: string | null;
  phone_number: string | null;
  updated_at: string;
}

export interface ServiceEvent {
  event_guid: string;
  time: string;
  service: 'communication-assistant';
  name:
    | 'receptionist.created'
    | 'change.proposed'
    | 'change.approved'
    | 'change.rejected'
    | 'call.answered'
    | 'call.refused'
    | 'call.ended'
    | 'booking.made'
    | 'call.transferred'
    | 'outbound.requested'
    | 'outbound.approved';
  outcome: 'ok' | 'refused' | 'failed';
  template_guid: string | null;
  instance_guid: string | null;
  actor_guid: string | null;
  trace_id: string | null;
  data: Record<string, string | number | boolean | null>;
}
