-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
-- SOW 00-04 Communication Assistant schema for Supabase Postgres.
-- Run against the fresh `lotus-ai-communication-assistant` Supabase database.

CREATE TABLE IF NOT EXISTS telnyx_connections (
    owner_guid              UUID PRIMARY KEY,
    encrypted_api_key       TEXT NOT NULL,
    encrypted_public_key    TEXT,
    phone_number            TEXT,
    updated_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS test_callers (
    test_caller_id          UUID PRIMARY KEY,
    owner_guid              UUID NOT NULL,
    label                   TEXT NOT NULL,
    phone_number            TEXT NOT NULL,
    agreed_in_writing       BOOLEAN NOT NULL DEFAULT TRUE,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE (owner_guid, phone_number)
);

CREATE TABLE IF NOT EXISTS receptionists (
    instance_guid           UUID PRIMARY KEY,
    template_guid           UUID NOT NULL,
    parent_template_guid    UUID,
    owner_guid              UUID NOT NULL,
    name                    TEXT NOT NULL,
    telnyx_assistant_id     TEXT NOT NULL,
    phone_number            TEXT,
    template_json           JSONB NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('active', 'superseded')),
    active                  BOOLEAN NOT NULL DEFAULT TRUE,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS idx_receptionists_owner ON receptionists (owner_guid, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_receptionists_assistant ON receptionists (telnyx_assistant_id);
CREATE INDEX IF NOT EXISTS idx_receptionists_active_phone ON receptionists (phone_number) WHERE active = TRUE;

CREATE TABLE IF NOT EXISTS proposed_changes (
    change_guid             UUID PRIMARY KEY,
    instance_guid           UUID NOT NULL REFERENCES receptionists(instance_guid),
    template_guid           UUID NOT NULL,
    owner_guid              UUID NOT NULL,
    field                   TEXT NOT NULL CHECK (field IN ('greeting', 'knowledge')),
    greeting                TEXT,
    knowledge               JSONB,
    reason                  TEXT,
    status                  TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
    new_template_guid       UUID,
    new_instance_guid       UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    decided_at              TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_proposed_changes_owner ON proposed_changes (owner_guid, created_at DESC);

CREATE TABLE IF NOT EXISTS outbound_call_requests (
    request_guid            UUID PRIMARY KEY,
    instance_guid           UUID NOT NULL REFERENCES receptionists(instance_guid),
    owner_guid              UUID NOT NULL,
    test_caller_id          UUID NOT NULL REFERENCES test_callers(test_caller_id),
    reason                  TEXT NOT NULL,
    status                  TEXT NOT NULL CHECK (status IN ('pending', 'approved', 'placed', 'refused')),
    call_guid               UUID,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    approved_at             TIMESTAMPTZ
);

CREATE INDEX IF NOT EXISTS idx_outbound_requests_owner ON outbound_call_requests (owner_guid, created_at DESC);

CREATE TABLE IF NOT EXISTS calls (
    call_guid               UUID PRIMARY KEY,
    instance_guid           UUID NOT NULL REFERENCES receptionists(instance_guid),
    owner_guid              UUID NOT NULL,
    telnyx_call_control_id  TEXT,
    started_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    ended_at                TIMESTAMPTZ,
    duration_seconds        INTEGER NOT NULL DEFAULT 0,
    direction               TEXT NOT NULL CHECK (direction IN ('inbound', 'outbound')),
    outcome                 TEXT NOT NULL CHECK (outcome IN ('in_progress', 'completed', 'refused', 'transferred', 'failed')),
    cost_usd                NUMERIC(10, 4) NOT NULL DEFAULT 0
);

CREATE INDEX IF NOT EXISTS idx_calls_owner_started ON calls (owner_guid, started_at DESC);
CREATE INDEX IF NOT EXISTS idx_calls_instance_started ON calls (instance_guid, started_at DESC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_calls_telnyx_ccid ON calls (telnyx_call_control_id) WHERE telnyx_call_control_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS idempotency_keys (
    owner_guid              UUID NOT NULL,
    operation               TEXT NOT NULL,
    idempotency_key         UUID NOT NULL,
    response_status         INTEGER NOT NULL,
    response_body           JSONB NOT NULL,
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (owner_guid, operation, idempotency_key)
);

-- Enable Row Level Security across all tables (service role / backend enforces owner_guid scoping as well)
ALTER TABLE telnyx_connections ENABLE ROW LEVEL SECURITY;
ALTER TABLE test_callers ENABLE ROW LEVEL SECURITY;
ALTER TABLE receptionists ENABLE ROW LEVEL SECURITY;
ALTER TABLE proposed_changes ENABLE ROW LEVEL SECURITY;
ALTER TABLE outbound_call_requests ENABLE ROW LEVEL SECURITY;
ALTER TABLE calls ENABLE ROW LEVEL SECURITY;
ALTER TABLE idempotency_keys ENABLE ROW LEVEL SECURITY;
