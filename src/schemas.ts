// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import fs from 'node:fs';
import path from 'node:path';
import Ajv2020Import, { type ErrorObject, type ValidateFunction } from 'ajv/dist/2020.js';
import addFormatsImport from 'ajv-formats';
import { AppProblemError, assertNoPhoneNumbers, assertNoSecrets } from './security.js';
import type { ProblemErrorItem, ReceptionistTemplate, ServiceEvent } from './types.js';

const Ajv2020 = Ajv2020Import as unknown as new (opts: Record<string, unknown>) => {
  compile: <T>(schema: Record<string, unknown>) => ValidateFunction<T>;
  validateSchema: (schema: Record<string, unknown>) => boolean;
  errors?: ErrorObject[] | null;
};
const addFormats = addFormatsImport as unknown as (ajv: unknown) => void;

function resolveSpecsDir(): string {
  const candidates = [
    path.resolve(process.cwd(), 'specs'),
    path.resolve(import.meta.dirname, '..', 'specs'),
  ];
  for (const dir of candidates) {
    if (fs.existsSync(path.join(dir, 'receptionist-template.schema.json'))) {
      return dir;
    }
  }
  throw new Error('Could not locate specs directory.');
}

const specsDir = resolveSpecsDir();

export const receptionistTemplateSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'receptionist-template.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const businessSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'business.schema.json'), 'utf8'),
) as Record<string, unknown>;

export const lotusBusiness = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'lotus-ai-works.business.json'), 'utf8'),
) as { contact?: { phone?: string } };

export const eventSchema = JSON.parse(
  fs.readFileSync(path.join(specsDir, 'event.schema.json'), 'utf8'),
) as Record<string, unknown>;

const ajv = new Ajv2020({ allErrors: true, strict: false });
addFormats(ajv);

export const validateReceptionistTemplateSchema = ajv.compile<ReceptionistTemplate>(receptionistTemplateSchema);
export const validateBusinessSchema = ajv.compile<Record<string, unknown>>(businessSchema);
export const validateEventSchema = ajv.compile<ServiceEvent>(eventSchema);

export function formatAjvErrors(errors: ErrorObject[] | null | undefined, prefix = ''): ProblemErrorItem[] {
  if (!errors || errors.length === 0) return [];
  return errors.map((err) => ({
    path: `${prefix}${err.instancePath || '/'}`,
    message: err.message ?? 'Schema validation failed.',
  }));
}

export function greetingDisclosesAi(greeting: string): boolean {
  return /\b(?:i\s+am|i'm|this\s+is|you(?:'re|\s+are)\s+speaking\s+(?:with|to))\s+(?:an?\s+)?(?:ai|a\.i\.|artificial\s+intelligence)\b|\b(?:ai|a\.i\.|artificial\s+intelligence)\s+(?:receptionist|assistant|agent)\b/i.test(
    greeting,
  );
}

export function validateReceptionistTemplate(template: unknown): ReceptionistTemplate {
  assertNoSecrets(template, '/template');

  if (template && typeof template === 'object') {
    const record = template as Record<string, unknown>;
    const { knowledge, ...nonKnowledge } = record;
    assertNoPhoneNumbers(nonKnowledge, '/template');

    // Allow the business's own published public contact phone inside knowledge facts,
    // while rejecting any private, caller, or transfer phone numbers.
    const publicBusinessPhone = lotusBusiness.contact?.phone;
    if (Array.isArray(knowledge)) {
      const sanitizedKnowledge = knowledge.map((item) => {
        if (item && typeof item === 'object' && publicBusinessPhone) {
          const obj = item as Record<string, unknown>;
          return {
            ...obj,
            text: typeof obj.text === 'string' ? obj.text.split(publicBusinessPhone).join('') : obj.text,
          };
        }
        return item;
      });
      assertNoPhoneNumbers(sanitizedKnowledge, '/template/knowledge');
    }
  }

  const ok = validateReceptionistTemplateSchema(template);
  if (!ok) {
    throw new AppProblemError(
      'template-fails-schema',
      'The Receptionist Template does not pass receptionist-template.schema.json.',
      400,
      formatAjvErrors(validateReceptionistTemplateSchema.errors, '/template'),
    );
  }

  const parsed = template as ReceptionistTemplate;
  if (!greetingDisclosesAi(parsed.greeting)) {
    throw new AppProblemError(
      'rule-violation',
      'The greeting must say that the receptionist is an AI.',
      400,
      [{ path: '/template/greeting', message: 'Greeting must state it is an AI.' }],
    );
  }

  return parsed;
}

export function validateDynamicDraft202012(schemaObj: Record<string, unknown>, data: unknown): void {
  const localAjv = new Ajv2020({ allErrors: true, strict: false });
  addFormats(localAjv);
  let validator: ValidateFunction<unknown>;
  try {
    validator = localAjv.compile(schemaObj);
  } catch (err) {
    throw new AppProblemError('invalid-request', `Invalid JSON Schema: ${(err as Error).message}`, 400);
  }
  if (!validator(data)) {
    throw new AppProblemError(
      'template-fails-schema',
      'The Template does not pass the schema sent with it.',
      400,
      formatAjvErrors(validator.errors, '/template'),
    );
  }
}

export function validateEventShape(event: ServiceEvent): void {
  assertNoSecrets(event, '');
  assertNoPhoneNumbers(event, '');
  if (!validateEventSchema(event)) {
    throw new AppProblemError(
      'invalid-request',
      'Event does not match event.schema.json.',
      500,
      formatAjvErrors(validateEventSchema.errors),
    );
  }
}
