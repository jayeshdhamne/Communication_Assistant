// Copyright 2026 Lotus AI Works LLC. Proprietary and confidential.

import crypto from 'node:crypto';
import canonicalizeImport from 'canonicalize';
import type { Problem, ProblemErrorItem, ProblemType } from './types.js';

const canonicalize = canonicalizeImport as unknown as (input: unknown) => string | undefined;

export class AppProblemError extends Error {
  public readonly problem: Problem;

  constructor(type: ProblemType, title: string, status: number, errors?: ProblemErrorItem[]) {
    super(title);
    this.name = 'AppProblemError';
    this.problem = errors && errors.length > 0 ? { type, title, status, errors } : { type, title, status };
  }
}

const SECRET_PATTERNS: Array<{ label: string; regex: RegExp }> = [
  { label: 'Telnyx API key', regex: /\bKEY[0-9A-Za-z_-]{16,}\b/ },
  { label: 'Private key block', regex: /-----BEGIN [A-Z ]*PRIVATE KEY-----/ },
  { label: 'Bearer token', regex: /\bBearer\s+[A-Za-z0-9._-]{16,}\b/i },
  { label: 'JWT token', regex: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/ },
  { label: 'AWS access key', regex: /\bAKIA[0-9A-Z]{16}\b/ },
  { label: 'Generic API secret', regex: /\b(sk|pk)_(live|test)_[0-9A-Za-z]{16,}\b/ },
  { label: 'Supabase key', regex: /\bsb_(secret|publishable)_[0-9A-Za-z_-]{16,}\b/ },
];

const PHONE_PATTERNS: RegExp[] = [
  /\+[1-9][0-9 ()-]{6,20}[0-9]/,
  /(?<!\d)(?:\+?1[-.\s]?)?\(?\d{3}\)?[-.\s]\d{3}[-.\s]\d{4}(?!\d)/,
];

function walkStrings(value: unknown, path: string, visit: (str: string, path: string) => void): void {
  if (typeof value === 'string') {
    visit(value, path);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, idx) => walkStrings(item, `${path}/${idx}`, visit));
    return;
  }
  if (value && typeof value === 'object') {
    for (const [key, val] of Object.entries(value)) {
      walkStrings(val, `${path}/${key}`, visit);
    }
  }
}

export function findSecretPaths(value: unknown, rootPath = ''): ProblemErrorItem[] {
  const hits: ProblemErrorItem[] = [];
  walkStrings(value, rootPath, (str, path) => {
    for (const pattern of SECRET_PATTERNS) {
      if (pattern.regex.test(str)) {
        hits.push({ path: path || '/', message: `Contains a secret (${pattern.label}).` });
        break;
      }
    }
  });
  return hits;
}

export function assertNoSecrets(value: unknown, rootPath = ''): void {
  const hits = findSecretPaths(value, rootPath);
  if (hits.length > 0) {
    throw new AppProblemError('secret-found', 'A secret, key, or token was found and refused.', 400, hits);
  }
}

export function containsPhoneNumber(text: string): boolean {
  return PHONE_PATTERNS.some((regex) => regex.test(text));
}

export function findPhoneNumberPaths(value: unknown, rootPath = ''): ProblemErrorItem[] {
  const hits: ProblemErrorItem[] = [];
  walkStrings(value, rootPath, (str, path) => {
    if (containsPhoneNumber(str)) {
      hits.push({ path: path || '/', message: 'Telephone numbers are not allowed here.' });
    }
  });
  return hits;
}

export function assertNoPhoneNumbers(value: unknown, rootPath = ''): void {
  const hits = findPhoneNumberPaths(value, rootPath);
  if (hits.length > 0) {
    throw new AppProblemError(
      'rule-violation',
      'Telephone numbers are never allowed in a Template, the Gateway, or an event.',
      400,
      hits,
    );
  }
}

export function hashCanonicalJson(value: unknown): string {
  const canonical = canonicalize(value);
  if (canonical === undefined) {
    throw new AppProblemError('invalid-request', 'Object cannot be serialized as canonical JSON.', 400);
  }
  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export function encryptSecret(plaintext: string, hexKey: string): string {
  const key = Buffer.from(hexKey, 'hex');
  if (key.length !== 32) {
    throw new AppProblemError('internal', 'Server encryption key is not configured as 32-byte hex.', 500);
  }
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  const encrypted = Buffer.concat([cipher.update(plaintext, 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return `${iv.toString('base64')}.${tag.toString('base64')}.${encrypted.toString('base64')}`;
}

export function decryptSecret(ciphertext: string, hexKey: string): string {
  const key = Buffer.from(hexKey, 'hex');
  if (key.length !== 32) {
    throw new AppProblemError('internal', 'Server encryption key is not configured as 32-byte hex.', 500);
  }
  const parts = ciphertext.split('.');
  if (parts.length !== 3) {
    throw new AppProblemError('internal', 'Stored secret format is invalid.', 500);
  }
  const iv = Buffer.from(parts[0], 'base64');
  const tag = Buffer.from(parts[1], 'base64');
  const encrypted = Buffer.from(parts[2], 'base64');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  return Buffer.concat([decipher.update(encrypted), decipher.final()]).toString('utf8');
}

export function verifyTelnyxSignature(
  rawBody: Buffer,
  signatureBase64: string | undefined,
  timestamp: string | undefined,
  publicKeyBase64: string | undefined,
  maxAgeSeconds = 300,
): boolean {
  if (!signatureBase64 || !timestamp || !publicKeyBase64) {
    return false;
  }
  const tsNum = Number(timestamp);
  if (!Number.isFinite(tsNum)) {
    return false;
  }
  const nowSeconds = Math.floor(Date.now() / 1000);
  if (Math.abs(nowSeconds - tsNum) > maxAgeSeconds) {
    return false;
  }
  try {
    const rawKey = Buffer.from(publicKeyBase64.trim(), 'base64');
    if (rawKey.length !== 32) {
      return false;
    }
    // Wrap raw 32-byte Ed25519 public key in SPKI DER header (12 bytes)
    const spkiPrefix = Buffer.from('302a300506032b6570032100', 'hex');
    const keyObject = crypto.createPublicKey({
      key: Buffer.concat([spkiPrefix, rawKey]),
      format: 'der',
      type: 'spki',
    });
    const signedPayload = Buffer.concat([Buffer.from(`${timestamp}|`, 'utf8'), rawBody]);
    const sig = Buffer.from(signatureBase64.trim(), 'base64');
    return crypto.verify(null, signedPayload, keyObject, sig);
  } catch {
    return false;
  }
}

export function normalizePhoneNumber(phone: string): string {
  const cleaned = phone.trim().replace(/[^\d+]/g, '');
  if (!/^\+[1-9]\d{6,14}$/.test(cleaned)) {
    throw new AppProblemError('invalid-request', 'Phone number must be in E.164 format (e.g. +14155550100).', 400, [
      { path: '/phone_number', message: 'Invalid E.164 phone number.' },
    ]);
  }
  return cleaned;
}
