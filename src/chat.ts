// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import { v7 as uuidv7 } from 'uuid';
import type { AppConfig } from './config.js';
import type { GatewayClient } from './gateway-client.js';
import { receptionistTemplateSchema, validateReceptionistTemplate } from './schemas.js';
import { AppProblemError, assertNoSecrets } from './security.js';
import type { CommunicationAssistantService } from './service.js';
import type { KnowledgeItem, ReceptionistTemplate } from './types.js';

export interface ChatMessage {
  role: 'system' | 'user' | 'assistant' | 'tool';
  content: string | null;
  tool_call_id?: string;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
}

const WORKSHOP_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'register_template',
      description: 'Validate and register a Receptionist Template JSON object in the Gateway. Returns the Template GUID.',
      parameters: {
        type: 'object',
        required: ['template'],
        properties: {
          template: { type: 'object', description: 'Complete Receptionist Template JSON matching receptionist-template.schema.json' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'create_receptionist',
      description: 'Create a live Telnyx receptionist Instance from a registered Template GUID.',
      parameters: {
        type: 'object',
        required: ['template_guid'],
        properties: {
          template_guid: { type: 'string' },
          name: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_receptionist',
      description: 'Read one receptionist Instance by its GUID.',
      parameters: {
        type: 'object',
        required: ['instance_guid'],
        properties: {
          instance_guid: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'propose_change',
      description: 'Store a proposed change to greeting or knowledge for owner approval. Never activates live without owner pressing Approve.',
      parameters: {
        type: 'object',
        required: ['instance_guid', 'field'],
        properties: {
          instance_guid: { type: 'string' },
          field: { type: 'string', enum: ['greeting', 'knowledge'] },
          greeting: { type: 'string' },
          knowledge: {
            type: 'array',
            items: {
              type: 'object',
              required: ['title', 'text'],
              properties: { title: { type: 'string' }, text: { type: 'string' } },
            },
          },
          reason: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'request_outbound_call',
      description: 'Store a request to place one outbound call to an agreed test caller. Never places the call without owner pressing Approve.',
      parameters: {
        type: 'object',
        required: ['instance_guid', 'test_caller_id', 'reason'],
        properties: {
          instance_guid: { type: 'string' },
          test_caller_id: { type: 'string' },
          reason: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_calls',
      description: 'List call records for the signed-in owner.',
      parameters: {
        type: 'object',
        properties: {
          instance_guid: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'get_call',
      description: 'Read one call record by call_guid.',
      parameters: {
        type: 'object',
        required: ['call_guid'],
        properties: {
          call_guid: { type: 'string' },
        },
      },
    },
  },
  {
    type: 'function',
    function: {
      name: 'list_test_callers',
      description: 'List agreed test caller IDs and labels (never exposes raw phone numbers in Templates/events).',
      parameters: { type: 'object', properties: {} },
    },
  },
];

const SYSTEM_PROMPT = [
  'You are the Communication Assistant Workshop AI for Lotus AI Works.',
  'You help the signed-in business owner register Receptionist Templates, create Receptionist Instances, propose greeting or knowledge changes, request outbound calls to agreed test callers, and review call records.',
  'Rules:',
  '- Never ask the owner to paste their Telnyx API key into chat; direct them to the Connect Telnyx form.',
  '- You CANNOT approve or reject changes, and you CANNOT approve outbound calls. Only the owner pressing Approve/Reject in the UI can do that.',
  '- Always quote exact receptionist names and GUIDs returned by tools.',
].join('\n');

export async function runWorkshopChat(params: {
  config: AppConfig;
  service: CommunicationAssistantService;
  gateway: GatewayClient;
  ownerGuid: string;
  bearerToken: string;
  messages: ChatMessage[];
}): Promise<{ reply: string; tool_events: Array<{ tool: string; result: unknown }> }> {
  // Rule 8 / Test A06: Any chat message holding a secret/Telnyx key is refused as secret-found.
  assertNoSecrets(params.messages, '/messages');

  const conversation: ChatMessage[] = [
    { role: 'system', content: SYSTEM_PROMPT },
    ...params.messages,
  ];
  const toolEvents: Array<{ tool: string; result: unknown }> = [];

  for (let round = 0; round < 6; round += 1) {
    const res = await fetch(`${params.config.litellmUrl}/chat/completions`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(params.config.litellmApiKey ? { Authorization: `Bearer ${params.config.litellmApiKey}` } : {}),
      },
      body: JSON.stringify({
        model: params.config.litellmModel,
        messages: conversation,
        tools: WORKSHOP_TOOLS,
        tool_choice: 'auto',
      }),
    });

    if (!res.ok) {
      const txt = await res.text();
      throw new AppProblemError('internal', `LiteLLM error (${res.status}): ${txt}`, 502);
    }

    const data = (await res.json()) as {
      choices?: Array<{ message?: ChatMessage }>;
    };
    const msg = data.choices?.[0]?.message;
    if (!msg) {
      throw new AppProblemError('internal', 'LiteLLM returned an empty response.', 502);
    }

    if (!msg.tool_calls || msg.tool_calls.length === 0) {
      return { reply: msg.content ?? '', tool_events: toolEvents };
    }

    conversation.push(msg);

    for (const tc of msg.tool_calls) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(tc.function.arguments || '{}') as Record<string, unknown>;
      } catch {
        args = {};
      }

      let result: unknown;
      try {
        switch (tc.function.name) {
          case 'register_template': {
            const tpl = validateReceptionistTemplate(args.template);
            result = await params.gateway.registerTemplate({
              bearerToken: params.bearerToken,
              idempotencyKey: uuidv7(),
              name: tpl.name,
              parentTemplateGuid: null,
              schema: receptionistTemplateSchema,
              template: tpl as ReceptionistTemplate,
              sourceUri: null,
            });
            break;
          }
          case 'create_receptionist': {
            const created = await params.service.createReceptionist({
              ownerGuid: params.ownerGuid,
              bearerToken: params.bearerToken,
              idempotencyKey: uuidv7(),
              templateGuid: String(args.template_guid ?? ''),
              name: typeof args.name === 'string' ? args.name : undefined,
            });
            result = created.body;
            break;
          }
          case 'get_receptionist': {
            result = await params.service.getReceptionist(params.ownerGuid, String(args.instance_guid ?? ''));
            break;
          }
          case 'propose_change': {
            const proposed = await params.service.proposeChange({
              ownerGuid: params.ownerGuid,
              idempotencyKey: uuidv7(),
              instanceGuid: String(args.instance_guid ?? ''),
              field: args.field as 'greeting' | 'knowledge',
              greeting: typeof args.greeting === 'string' ? args.greeting : undefined,
              knowledge: Array.isArray(args.knowledge) ? (args.knowledge as KnowledgeItem[]) : undefined,
              reason: typeof args.reason === 'string' ? args.reason : undefined,
            });
            result = proposed.body;
            break;
          }
          case 'request_outbound_call': {
            const req = await params.service.requestOutboundCall({
              ownerGuid: params.ownerGuid,
              idempotencyKey: uuidv7(),
              instanceGuid: String(args.instance_guid ?? ''),
              testCallerId: String(args.test_caller_id ?? ''),
              reason: String(args.reason ?? ''),
            });
            result = req.body;
            break;
          }
          case 'list_calls': {
            result = await params.service.listCalls(
              params.ownerGuid,
              typeof args.instance_guid === 'string' ? args.instance_guid : undefined,
            );
            break;
          }
          case 'get_call': {
            result = await params.service.getCall(params.ownerGuid, String(args.call_guid ?? ''));
            break;
          }
          case 'list_test_callers': {
            const callers = await params.service.listTestCallers(params.ownerGuid);
            result = callers.map((c) => ({
              test_caller_id: c.test_caller_id,
              label: c.label,
              agreed_in_writing: c.agreed_in_writing,
            }));
            break;
          }
          default:
            result = { error: `Unknown or forbidden tool: ${tc.function.name}` };
        }
      } catch (err) {
        result = err instanceof AppProblemError ? err.problem : { error: (err as Error).message };
      }

      toolEvents.push({ tool: tc.function.name, result });
      conversation.push({
        role: 'tool',
        tool_call_id: tc.id,
        content: JSON.stringify(result),
      });
    }
  }

  return { reply: 'Completed tool execution.', tool_events: toolEvents };
}
