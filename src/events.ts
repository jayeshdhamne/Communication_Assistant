// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { v7 as uuidv7 } from 'uuid';
import { validateEventShape } from './schemas.js';
import type { ServiceEvent } from './types.js';

export interface EventSink {
  emit(event: ServiceEvent): Promise<void>;
}

export class ClickHouseEventSink implements EventSink {
  constructor(
    private readonly baseUrl: string,
    private readonly database = 'default',
    private readonly user = 'default',
    private readonly password = '',
  ) {}

  async emit(event: ServiceEvent): Promise<void> {
    validateEventShape(event);
    const row = {
      event_guid: event.event_guid,
      time: event.time.replace('T', ' ').replace('Z', ''),
      service: event.service,
      name: event.name,
      outcome: event.outcome,
      template_guid: event.template_guid,
      instance_guid: event.instance_guid,
      actor_guid: event.actor_guid,
      trace_id: event.trace_id,
      data: JSON.stringify(event.data),
    };

    const query = `INSERT INTO ${this.database}.events FORMAT JSONEachRow`;
    const url = `${this.baseUrl}/?query=${encodeURIComponent(query)}`;
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
    };
    if (this.user) {
      const creds = Buffer.from(`${this.user}:${this.password}`).toString('base64');
      headers['Authorization'] = `Basic ${creds}`;
    }

    const res = await fetch(url, {
      method: 'POST',
      headers,
      body: `${JSON.stringify(row)}\n`,
    });
    if (!res.ok) {
      const body = await res.text();
      throw new Error(`ClickHouse insert failed (${res.status}): ${body}`);
    }
  }
}

export class MemoryEventSink implements EventSink {
  public readonly events: ServiceEvent[] = [];

  async emit(event: ServiceEvent): Promise<void> {
    validateEventShape(event);
    this.events.push(event);
  }
}

export function buildEvent(params: {
  name: ServiceEvent['name'];
  outcome: ServiceEvent['outcome'];
  template_guid?: string | null;
  instance_guid?: string | null;
  actor_guid?: string | null;
  trace_id?: string | null;
  data?: Record<string, string | number | boolean | null>;
}): ServiceEvent {
  return {
    event_guid: uuidv7(),
    time: new Date().toISOString(),
    service: 'communication-assistant',
    name: params.name,
    outcome: params.outcome,
    template_guid: params.template_guid ?? null,
    instance_guid: params.instance_guid ?? null,
    actor_guid: params.actor_guid ?? null,
    trace_id: params.trace_id ?? null,
    data: params.data ?? {},
  };
}
