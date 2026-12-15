// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import type { ReceptionistTemplate } from './types.js';

export interface CreateAssistantInput {
  apiKey: string;
  template: ReceptionistTemplate;
  name: string;
  publicBaseUrl: string;
  toolSecret: string;
  instanceGuidHint?: string;
}

export interface AssignNumberInput {
  apiKey: string;
  phoneNumber: string;
  assistantId: string;
  webhookUrl: string;
}

export interface PlaceOutboundCallInput {
  apiKey: string;
  fromNumber: string;
  toNumber: string;
  assistantId: string;
  webhookUrl: string;
  clientState: string;
}

export interface TelnyxClient {
  createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }>;
  assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void>;
  placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }>;
  answerCall(apiKey: string, callControlId: string, clientState?: string): Promise<void>;
  startAssistantOnCall(apiKey: string, callControlId: string, assistantId: string): Promise<void>;
  speakAndHangup(apiKey: string, callControlId: string, sentence: string): Promise<void>;
  hangupCall(apiKey: string, callControlId: string): Promise<void>;
  transferCall(apiKey: string, callControlId: string, targetPhoneNumber: string): Promise<void>;
}

const VOICE_MAP: Record<string, string> = {
  standard: 'Telnyx.Ultra.f786b574-daa5-4673-aa0c-cbe3e8534c02',
};

export function buildAssistantInstructions(template: ReceptionistTemplate): string {
  const knowledgeLines = template.knowledge
    .map((item, idx) => `${idx + 1}. ${item.title}: ${item.text}`)
    .join('\n');

  const todayIso = new Date().toISOString().slice(0, 10);
  const currentYear = new Date().getUTCFullYear();

  return [
    `You are "${template.name}", the AI telephone receptionist for business "${template.business}".`,
    `Language: ${template.language}.`,
    'Voice & conversation style:',
    '- Speak naturally in 1 to 2 short sentences per turn. Never read out numbered lists or bullet points.',
    '- Wait patiently for the caller to finish speaking; never rush them.',
    'Strict rules:',
    '1. Always begin with your greeting, which states clearly that you are an AI.',
    '2. Answer questions strictly and only from the Business Knowledge below. Never invent facts, prices, or promises.',
    '3. If the caller asks something not covered in Business Knowledge (or asks about pricing), state clearly that you do not have that information / do not quote prices, and offer to book a free consultation or transfer to a named person.',
    '4. You may call only two tools: `book_consultation` and `transfer_call`. Never attempt any other action.',
    `5. Allowed transfer target IDs: ${template.transfer_to.join(', ') || 'none'}.`,
    `6. Calendar: provider=${template.calendar.provider}, event=${template.calendar.event}, timezone=${template.calendar.timezone}.`,
    '7. When booking a free consultation, ask one question at a time in order: (a) full name, (b) email address, (c) preferred weekday and time. Whenever you acknowledge a detail (such as their name), immediately ask the next missing question in that same response—never stop after only saying thank you. Never re-ask a detail the caller already gave. Convert spoken "at" or "at the rate" to "@" and "dot" to ".", and confirm the email once clearly.',
    `8. Current date context: today is ${todayIso} (current year is ${currentYear}). Always use year ${currentYear} or later when booking. Pass start_time as UTC ISO-8601 (e.g. ${currentYear}-12-11T15:00:00Z). If book_consultation reports the requested time is unavailable or in the past, briefly summarize the available days and hours from its message (covering this week and next week, or the requested date) in 1 to 2 natural sentences without reading long timestamp lists, and ask which day and time works best.`,
    '',
    'Business Knowledge:',
    knowledgeLines,
  ].join('\n');
}

export class HttpTelnyxClient implements TelnyxClient {
  private readonly baseUrl = 'https://api.telnyx.com/v2';

  private async telnyxFetch<T>(apiKey: string, path: string, method: string, body?: unknown): Promise<T> {
    const res = await fetch(`${this.baseUrl}${path}`, {
      method,
      headers: {
        Authorization: `Bearer ${apiKey}`,
        'Content-Type': 'application/json',
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      parsed = null;
    }
    if (!res.ok) {
      throw new Error(`Telnyx API ${method} ${path} failed (${res.status}): ${text}`);
    }
    return parsed as T;
  }

  async createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }> {
    const voice = VOICE_MAP[input.template.voice] ?? VOICE_MAP.standard;
    const tools = [
      {
        type: 'webhook',
        webhook: {
          name: 'book_consultation',
          description: 'Book the free consultation in Calnode when the caller wants to schedule a meeting. If the slot is unavailable, the response includes available open slots to offer the caller.',
          url: `${input.publicBaseUrl}/v1/tools/book-consultation`,
          method: 'POST',
          headers: [
            { name: 'Authorization', value: `Bearer ${input.toolSecret}` },
          ],
          body_parameters: {
            type: 'object',
            required: ['caller_name', 'caller_email', 'start_time'],
            properties: {
              caller_name: { type: 'string', description: 'Caller full name' },
              caller_email: { type: 'string', description: 'Caller email address' },
              start_time: { type: 'string', description: 'Requested ISO-8601 UTC start time' },
              notes: { type: 'string', description: 'Optional booking notes' },
            },
          },
        },
      },
      {
        type: 'webhook',
        webhook: {
          name: 'transfer_call',
          description: 'Transfer the caller to an allowed person ID from transfer_to.',
          url: `${input.publicBaseUrl}/v1/tools/transfer-call`,
          method: 'POST',
          headers: [
            { name: 'Authorization', value: `Bearer ${input.toolSecret}` },
          ],
          body_parameters: {
            type: 'object',
            required: ['target_id'],
            properties: {
              target_id: {
                type: 'string',
                enum: input.template.transfer_to,
                description: 'Allowed target person ID',
              },
            },
          },
        },
      },
    ];

    const langCode = input.template.language.split('-')[0] || 'en';
    const payload = {
      name: input.name,
      model: process.env.TELNYX_ASSISTANT_MODEL || 'zai-org/GLM-5.3-Flash',
      instructions: buildAssistantInstructions(input.template),
      greeting: input.template.greeting,
      voice_settings: {
        voice,
        voice_speed: 0.85,
        similarity_boost: 0.5,
        style: 0.0,
        use_speaker_boost: true,
        ...(langCode === 'en' ? { language_boost: 'English' } : {}),
        expressive_mode: true,
      },
      transcription: {
        model: 'deepgram/flux',
        language: langCode,
        settings: {
          eot_threshold: 0.8,
          eot_timeout_ms: 5000,
          eager_eot_threshold: 0.8,
        },
      },
      interruption_settings: {
        enable: true,
        disable_greeting_interruption: false,
        start_speaking_plan: {
          wait_seconds: 0.1,
          transcription_endpointing_plan: {
            on_punctuation_seconds: 0.1,
            on_no_punctuation_seconds: 0.1,
            on_number_seconds: 0.1,
          },
        },
        interrupt_prediction_threshold: 0.55,
      },
      telephony_settings: {
        supports_unauthenticated_web_calls: false,
        noise_suppression: 'disabled',
        user_idle_timeout_secs: 30,
        user_idle_reply_secs: 10,
        recording_settings: {
          enabled: false,
        },
      },
      enabled_features: ['telephony'],
      tools,
    };

    const res = await this.telnyxFetch<{
      id?: string;
      telephony_settings?: { recording_settings?: { enabled?: boolean } };
      data?: { id?: string; telephony_settings?: { recording_settings?: { enabled?: boolean } } };
    }>(
      input.apiKey,
      '/ai/assistants',
      'POST',
      payload,
    );
    const assistantId = res.id ?? res.data?.id;
    if (!assistantId) {
      throw new Error('Telnyx did not return an assistant ID.');
    }
    let recordingEnabled =
      res.telephony_settings?.recording_settings?.enabled ??
      res.data?.telephony_settings?.recording_settings?.enabled;
    if (recordingEnabled === undefined) {
      const verified = await this.telnyxFetch<{
        telephony_settings?: { recording_settings?: { enabled?: boolean } };
        data?: { telephony_settings?: { recording_settings?: { enabled?: boolean } } };
      }>(input.apiKey, `/ai/assistants/${assistantId}`, 'GET');
      recordingEnabled =
        verified.telephony_settings?.recording_settings?.enabled ??
        verified.data?.telephony_settings?.recording_settings?.enabled;
    }
    return { assistantId, recordingOff: recordingEnabled === false };
  }

  async assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void> {
    const encoded = encodeURIComponent(input.phoneNumber);
    const lookup = await this.telnyxFetch<{ data?: Array<{ id: string }> }>(
      input.apiKey,
      `/phone_numbers?filter[phone_number]=${encoded}`,
      'GET',
    );
    const phoneRecord = lookup.data?.[0];
    if (!phoneRecord) {
      throw new Error(`Telnyx phone number not found on account.`);
    }

    const profiles = await this.telnyxFetch<{ data?: Array<{ id: string }> }>(
      input.apiKey,
      '/outbound_voice_profiles',
      'GET',
    );
    const outboundProfileId = profiles.data?.[0]?.id;
    const outboundConfig = outboundProfileId ? { outbound_voice_profile_id: outboundProfileId } : undefined;

    const apps = await this.telnyxFetch<{ data?: Array<{ id: string; application_name?: string }> }>(
      input.apiKey,
      '/call_control_applications',
      'GET',
    );
    let appId = apps.data?.find((a) => a.application_name === 'safi-communication-assistant')?.id;
    if (!appId) {
      const created = await this.telnyxFetch<{ data: { id: string } }>(
        input.apiKey,
        '/call_control_applications',
        'POST',
        {
          application_name: 'safi-communication-assistant',
          webhook_event_url: input.webhookUrl,
          webhook_api_version: '2',
          active: true,
          ...(outboundConfig ? { outbound: outboundConfig } : {}),
        },
      );
      appId = created.data.id;
    } else {
      await this.telnyxFetch(input.apiKey, `/call_control_applications/${appId}`, 'PATCH', {
        webhook_event_url: input.webhookUrl,
        active: true,
        ...(outboundConfig ? { outbound: outboundConfig } : {}),
      });
    }

    await this.telnyxFetch(input.apiKey, `/phone_numbers/${phoneRecord.id}`, 'PATCH', {
      connection_id: appId,
    });
  }

  async placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }> {
    const apps = await this.telnyxFetch<{ data?: Array<{ id: string; application_name?: string }> }>(
      input.apiKey,
      '/call_control_applications',
      'GET',
    );
    const appId = apps.data?.find((a) => a.application_name === 'safi-communication-assistant')?.id ?? apps.data?.[0]?.id;
    const res = await this.telnyxFetch<{ data: { call_control_id: string } }>(
      input.apiKey,
      '/calls',
      'POST',
      {
        connection_id: appId,
        to: input.toNumber,
        from: input.fromNumber,
        webhook_url: input.webhookUrl,
        client_state: Buffer.from(input.clientState, 'utf8').toString('base64'),
      },
    );
    return { callControlId: res.data.call_control_id };
  }

  async answerCall(apiKey: string, callControlId: string, clientState?: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/answer`, 'POST', {
      ...(clientState ? { client_state: Buffer.from(clientState, 'utf8').toString('base64') } : {}),
    });
  }

  async startAssistantOnCall(apiKey: string, callControlId: string, assistantId: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/ai_assistant_start`, 'POST', {
      assistant: { id: assistantId },
    });
  }

  async speakAndHangup(apiKey: string, callControlId: string, sentence: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/answer`, 'POST', {});
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/speak`, 'POST', {
      payload: sentence,
      voice: 'female',
      language: 'en-US',
    });
    setTimeout(() => {
      void this.hangupCall(apiKey, callControlId).catch(() => {});
    }, 5000);
  }

  async hangupCall(apiKey: string, callControlId: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/hangup`, 'POST', {});
  }

  async transferCall(apiKey: string, callControlId: string, targetPhoneNumber: string): Promise<void> {
    await this.telnyxFetch(apiKey, `/calls/${callControlId}/actions/transfer`, 'POST', {
      to: targetPhoneNumber,
    });
  }
}

export class MockTelnyxClient implements TelnyxClient {
  public assistantSeq = 0;
  public readonly assistants = new Map<string, CreateAssistantInput>();
  public readonly phoneAssignments: AssignNumberInput[] = [];
  public readonly outboundCalls: PlaceOutboundCallInput[] = [];
  public readonly actions: Array<{ type: string; callControlId: string; detail?: string }> = [];

  async createAssistant(input: CreateAssistantInput): Promise<{ assistantId: string; recordingOff: boolean }> {
    this.assistantSeq += 1;
    const assistantId = `mock-asst-${this.assistantSeq}`;
    this.assistants.set(assistantId, input);
    return { assistantId, recordingOff: input.template.recording === 'off' };
  }

  async assignPhoneNumberToAssistant(input: AssignNumberInput): Promise<void> {
    this.phoneAssignments.push(input);
  }

  async placeOutboundCall(input: PlaceOutboundCallInput): Promise<{ callControlId: string }> {
    this.outboundCalls.push(input);
    const callControlId = `mock-ccid-out-${this.outboundCalls.length}`;
    this.actions.push({ type: 'outbound', callControlId, detail: input.assistantId });
    return { callControlId };
  }

  async answerCall(_apiKey: string, callControlId: string): Promise<void> {
    this.actions.push({ type: 'answer', callControlId });
  }

  async startAssistantOnCall(_apiKey: string, callControlId: string, assistantId: string): Promise<void> {
    this.actions.push({ type: 'ai_assistant_start', callControlId, detail: assistantId });
  }

  async speakAndHangup(_apiKey: string, callControlId: string, sentence: string): Promise<void> {
    this.actions.push({ type: 'speak_and_hangup', callControlId, detail: sentence });
  }

  async hangupCall(_apiKey: string, callControlId: string): Promise<void> {
    this.actions.push({ type: 'hangup', callControlId });
  }

  async transferCall(_apiKey: string, callControlId: string, targetPhoneNumber: string): Promise<void> {
    this.actions.push({ type: 'transfer', callControlId, detail: targetPhoneNumber });
  }
}
