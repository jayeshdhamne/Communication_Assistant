-- Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
-- The one table every Service writes its events to. One row is one event, in the shape of event.schema.json.
-- `data` holds the event's `data` object as JSON text.
CREATE TABLE IF NOT EXISTS events
(
    event_guid     UUID,
    time           DateTime64(3, 'UTC'),
    service        LowCardinality(String),
    name           LowCardinality(String),
    outcome        LowCardinality(String),
    template_guid  Nullable(UUID),
    instance_guid  Nullable(UUID),
    actor_guid     Nullable(UUID),
    trace_id       Nullable(String),
    data           String
)
ENGINE = MergeTree
ORDER BY (service, name, time);
