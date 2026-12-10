// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { AppProblemError, assertNoPhoneNumbers, assertNoSecrets, hashCanonicalJson } from './security.js';
import type { InstanceRecord, Problem, ReceptionistTemplate, TemplateRecord } from './types.js';

export interface GatewayClient {
  registerTemplate(params: {
    bearerToken: string;
    idempotencyKey: string;
    name: string;
    parentTemplateGuid: string | null;
    schema: Record<string, unknown>;
    template: ReceptionistTemplate;
    sourceUri: string | null;
  }): Promise<TemplateRecord>;

  getTemplate(params: { bearerToken: string; templateGuid: string }): Promise<TemplateRecord>;

  registerInstance(params: {
    bearerToken: string;
    idempotencyKey: string;
    name: string;
    templateGuid: string;
    configuration: Record<string, unknown>;
    location: string;
  }): Promise<InstanceRecord>;

  getInstance(params: { bearerToken: string; instanceGuid: string }): Promise<InstanceRecord>;
}

export class HttpGatewayClient implements GatewayClient {
  constructor(private readonly baseUrl: string) {}

  private async requestJson<T>(url: string, init: RequestInit): Promise<T> {
    const res = await fetch(url, init);
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }

    if (!res.ok) {
      if (parsed && typeof parsed === 'object' && 'type' in parsed && 'title' in parsed) {
        const p = parsed as Problem;
        throw new AppProblemError(p.type, p.title, p.status || res.status, p.errors);
      }
      throw new AppProblemError('internal', `Gateway error (${res.status}): ${text}`, res.status >= 400 ? res.status : 502);
    }
    return parsed as T;
  }

  async registerTemplate(params: {
    bearerToken: string;
    idempotencyKey: string;
    name: string;
    parentTemplateGuid: string | null;
    schema: Record<string, unknown>;
    template: ReceptionistTemplate;
    sourceUri: string | null;
  }): Promise<TemplateRecord> {
    assertNoSecrets(params.template, '/template');
    return this.requestJson<TemplateRecord>(`${this.baseUrl}/templates`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.bearerToken}`,
        'Idempotency-Key': params.idempotencyKey,
      },
      body: JSON.stringify({
        name: params.name,
        parent_template_guid: params.parentTemplateGuid,
        schema: params.schema,
        template: params.template,
        source_uri: params.sourceUri,
      }),
    });
  }

  async getTemplate(params: { bearerToken: string; templateGuid: string }): Promise<TemplateRecord> {
    return this.requestJson<TemplateRecord>(`${this.baseUrl}/templates/${params.templateGuid}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.bearerToken}`,
      },
    });
  }

  async registerInstance(params: {
    bearerToken: string;
    idempotencyKey: string;
    name: string;
    templateGuid: string;
    configuration: Record<string, unknown>;
    location: string;
  }): Promise<InstanceRecord> {
    assertNoSecrets(params.configuration, '/configuration');
    assertNoPhoneNumbers(params.configuration, '/configuration');
    const configurationHash = hashCanonicalJson(params.configuration);

    return this.requestJson<InstanceRecord>(`${this.baseUrl}/instances`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${params.bearerToken}`,
        'Idempotency-Key': params.idempotencyKey,
      },
      body: JSON.stringify({
        name: params.name,
        template_guid: params.templateGuid,
        configuration: params.configuration,
        configuration_hash: configurationHash,
        location: params.location,
      }),
    });
  }

  async getInstance(params: { bearerToken: string; instanceGuid: string }): Promise<InstanceRecord> {
    return this.requestJson<InstanceRecord>(`${this.baseUrl}/instances/${params.instanceGuid}`, {
      method: 'GET',
      headers: {
        Authorization: `Bearer ${params.bearerToken}`,
      },
    });
  }
}
