// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.
// Temporary local Standard Instantiation Gateway stub matching specs/instantiation.openapi.yaml.
// Used only until Lotus AI Works delivers the real Gateway code and bring-up script.

import fs from 'node:fs';
import express, { type NextFunction, type Request, type Response } from 'express';
import { v7 as uuidv7 } from 'uuid';
import { validateDynamicDraft202012 } from './schemas.js';
import { AppProblemError, assertNoPhoneNumbers, assertNoSecrets, hashCanonicalJson } from './security.js';
import type { InstanceRecord, TemplateRecord } from './types.js';

const GUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;

export function extractOwnerGuidFromBearer(authHeader: string | undefined): string {
  if (!authHeader || !authHeader.startsWith('Bearer ')) {
    throw new AppProblemError('not-signed-in', 'The sign-in token is missing or invalid.', 401);
  }
  const token = authHeader.slice('Bearer '.length).trim();
  if (!token) {
    throw new AppProblemError('not-signed-in', 'The sign-in token is missing or invalid.', 401);
  }

  // Accept standard JWT (base64url payload with sub) or direct dev/test GUID token
  const parts = token.split('.');
  if (parts.length === 3) {
    try {
      const payload = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8')) as { sub?: string };
      if (payload.sub && GUID_RE.test(payload.sub.toLowerCase())) {
        return payload.sub.toLowerCase();
      }
    } catch {
      throw new AppProblemError('not-signed-in', 'The sign-in token could not be decoded.', 401);
    }
  }
  if (GUID_RE.test(token.toLowerCase())) {
    return token.toLowerCase();
  }
  throw new AppProblemError('not-signed-in', 'The sign-in token does not contain a valid owner GUID.', 401);
}

export function createGatewayStubApp(opts?: { persistFile?: string }) {
  const app = express();
  app.use(express.json({ limit: '2mb' }));

  const templates = new Map<string, TemplateRecord>();
  const instances = new Map<string, InstanceRecord>();
  const idem = new Map<string, { status: number; body: unknown }>();

  if (opts?.persistFile && fs.existsSync(opts.persistFile)) {
    try {
      const saved = JSON.parse(fs.readFileSync(opts.persistFile, 'utf8')) as {
        templates?: TemplateRecord[];
        instances?: InstanceRecord[];
      };
      for (const t of saved.templates ?? []) templates.set(t.guid, t);
      for (const i of saved.instances ?? []) instances.set(i.guid, i);
    } catch {
      // Ignore corrupt local stub cache
    }
  }

  const flushPersist = () => {
    if (!opts?.persistFile) return;
    fs.writeFileSync(
      opts.persistFile,
      JSON.stringify({ templates: [...templates.values()], instances: [...instances.values()] }, null, 2),
      'utf8',
    );
  };

  app.get('/health', (_req, res) => {
    res.json({ ok: true, service: 'gateway-stub' });
  });

  app.post('/v1/templates', (req: Request, res: Response, next: NextFunction) => {
    try {
      const ownerGuid = extractOwnerGuidFromBearer(req.header('authorization'));
      const idemKey = req.header('idempotency-key');
      if (!idemKey || !GUID_RE.test(idemKey)) {
        throw new AppProblemError('invalid-request', 'Idempotency-Key header must be a valid UUID.', 400);
      }

      const cached = idem.get(`${ownerGuid}:register_template:${idemKey}`);
      if (cached) {
        res.status(200).json(cached.body);
        return;
      }

      const body = req.body as Record<string, unknown>;
      if (!body || typeof body !== 'object' || Array.isArray(body)) {
        throw new AppProblemError('invalid-request', 'Request body must be a JSON object.', 400);
      }

      assertNoSecrets(body, '');

      const { name, parent_template_guid, schema, template, source_uri } = body;
      if (typeof name !== 'string' || name.length < 1 || name.length > 80) {
        throw new AppProblemError('invalid-request', 'Field name must be 1..80 characters.', 400);
      }
      if (parent_template_guid !== null && (typeof parent_template_guid !== 'string' || !GUID_RE.test(parent_template_guid))) {
        throw new AppProblemError('invalid-request', 'parent_template_guid must be a GUID or null.', 400);
      }
      if (parent_template_guid !== null) {
        const parent = templates.get(parent_template_guid);
        if (!parent || parent.owner_guid !== ownerGuid) {
          throw new AppProblemError('not-found', 'Parent Template not found.', 404);
        }
      }
      if (!schema || typeof schema !== 'object' || Array.isArray(schema)) {
        throw new AppProblemError('invalid-request', 'Field schema must be a JSON Schema object.', 400);
      }
      if (!template || typeof template !== 'object' || Array.isArray(template)) {
        throw new AppProblemError('invalid-request', 'Field template must be a JSON object.', 400);
      }
      if (source_uri !== null && typeof source_uri !== 'string') {
        throw new AppProblemError('invalid-request', 'source_uri must be a URI string or null.', 400);
      }

      validateDynamicDraft202012(schema as Record<string, unknown>, template);

      const guid = uuidv7();
      const archivedAt = new Date().toISOString();
      const coreRecord = {
        guid,
        name,
        parent_template_guid,
        schema,
        template,
        source_uri,
        owner_guid: ownerGuid,
        status: 'registered' as const,
      };
      const record: TemplateRecord = {
        ...(coreRecord as unknown as Omit<TemplateRecord, 'receipt'>),
        receipt: {
          receipt_guid: uuidv7(),
          record_sha256: hashCanonicalJson(coreRecord),
          archived_at: archivedAt,
        },
      };

      templates.set(guid, record);
      idem.set(`${ownerGuid}:register_template:${idemKey}`, { status: 201, body: record });
      flushPersist();
      res.status(201).json(record);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/templates/:template_guid', (req: Request, res: Response, next: NextFunction) => {
    try {
      const ownerGuid = extractOwnerGuidFromBearer(req.header('authorization'));
      const guid = String(req.params.template_guid ?? '');
      if (!GUID_RE.test(guid)) {
        throw new AppProblemError('invalid-request', 'Invalid template_guid.', 400);
      }
      const record = templates.get(guid);
      if (!record || record.owner_guid !== ownerGuid) {
        throw new AppProblemError('not-found', 'Template not found.', 404);
      }
      res.json(record);
    } catch (err) {
      next(err);
    }
  });

  app.post('/v1/instances', (req: Request, res: Response, next: NextFunction) => {
    try {
      const ownerGuid = extractOwnerGuidFromBearer(req.header('authorization'));
      const idemKey = req.header('idempotency-key');
      if (!idemKey || !GUID_RE.test(idemKey)) {
        throw new AppProblemError('invalid-request', 'Idempotency-Key header must be a valid UUID.', 400);
      }

      const cached = idem.get(`${ownerGuid}:register_instance:${idemKey}`);
      if (cached) {
        res.status(200).json(cached.body);
        return;
      }

      const body = req.body as Record<string, unknown>;
      assertNoSecrets(body, '');
      assertNoPhoneNumbers(body.configuration, '/configuration');

      const { name, template_guid, configuration, configuration_hash, location } = body;
      if (typeof name !== 'string' || name.length < 1 || name.length > 80) {
        throw new AppProblemError('invalid-request', 'Field name must be 1..80 characters.', 400);
      }
      if (typeof template_guid !== 'string' || !GUID_RE.test(template_guid)) {
        throw new AppProblemError('invalid-request', 'template_guid must be a valid GUID.', 400);
      }
      const tpl = templates.get(template_guid);
      if (!tpl || tpl.owner_guid !== ownerGuid) {
        throw new AppProblemError('not-found', 'Referenced Template not found.', 404);
      }
      if (!configuration || typeof configuration !== 'object' || Array.isArray(configuration)) {
        throw new AppProblemError('invalid-request', 'configuration must be an object.', 400);
      }
      if (typeof configuration_hash !== 'string' || !SHA256_RE.test(configuration_hash)) {
        throw new AppProblemError('invalid-request', 'configuration_hash must be a SHA-256 hex digest.', 400);
      }
      if (hashCanonicalJson(configuration) !== configuration_hash) {
        throw new AppProblemError('hash-mismatch', 'configuration_hash does not match canonical JSON of configuration.', 400);
      }
      if (typeof location !== 'string' || location.length < 1) {
        throw new AppProblemError('invalid-request', 'location must be a valid URI.', 400);
      }

      const guid = uuidv7();
      const archivedAt = new Date().toISOString();
      const coreRecord = {
        guid,
        name,
        template_guid,
        configuration,
        configuration_hash,
        location,
        owner_guid: ownerGuid,
        status: 'registered' as const,
      };
      const record: InstanceRecord = {
        ...(coreRecord as Omit<InstanceRecord, 'receipt'>),
        receipt: {
          receipt_guid: uuidv7(),
          record_sha256: hashCanonicalJson(coreRecord),
          archived_at: archivedAt,
        },
      };

      instances.set(guid, record);
      idem.set(`${ownerGuid}:register_instance:${idemKey}`, { status: 201, body: record });
      flushPersist();
      res.status(201).json(record);
    } catch (err) {
      next(err);
    }
  });

  app.get('/v1/instances/:instance_guid', (req: Request, res: Response, next: NextFunction) => {
    try {
      const ownerGuid = extractOwnerGuidFromBearer(req.header('authorization'));
      const guid = String(req.params.instance_guid ?? '');
      if (!GUID_RE.test(guid)) {
        throw new AppProblemError('invalid-request', 'Invalid instance_guid.', 400);
      }
      const record = instances.get(guid);
      if (!record || record.owner_guid !== ownerGuid) {
        throw new AppProblemError('not-found', 'Instance not found.', 404);
      }
      res.json(record);
    } catch (err) {
      next(err);
    }
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    if (err instanceof AppProblemError) {
      res.status(err.problem.status).type('application/problem+json').json(err.problem);
      return;
    }
    res.status(500).type('application/problem+json').json({
      type: 'internal',
      title: (err as Error).message || 'Unexpected error in Gateway stub.',
      status: 500,
    });
  });

  return app;
}
