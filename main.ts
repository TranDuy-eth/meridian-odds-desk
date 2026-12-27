// Offline sandbox entrypoint for predicted-predictions-week-01 (program/v1, Node 22, stdlib only).
// Deterministically validates and copies PREDICTED.json from /bot to /output with zero network or env secrets.

import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const MAX_BIND_BYTES = 16_384;
const BOT_DIR = process.env.MAKEFUN_BOT_DIR ?? '/bot';
const OUTPUT_DIR = process.env.MAKEFUN_OUTPUT_DIR ?? '/output';

const srcPath = join(BOT_DIR, 'PREDICTED.json');
const dstPath = join(OUTPUT_DIR, 'PREDICTED.json');

try {
  const raw = readFileSync(srcPath);
  if (raw.byteLength === 0 || raw.byteLength > MAX_BIND_BYTES) {
    throw new Error(`PREDICTED.json size ${raw.byteLength} out of bounds (1..${MAX_BIND_BYTES} bytes)`);
  }
  const parsed = JSON.parse(raw.toString('utf8')) as Record<string, unknown>;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('PREDICTED.json must be a JSON object');
  }
  const order = parsed.order as Record<string, unknown> | undefined;
  const receipt = parsed.receipt as Record<string, unknown> | undefined;
  if (!order || typeof order !== 'object' || !receipt || typeof receipt !== 'object') {
    throw new Error('PREDICTED.json must contain top-level order and receipt objects');
  }
  if (typeof receipt.signature !== 'string' || receipt.signature.trim().length === 0) {
    throw new Error('PREDICTED.json receipt.signature must be a non-empty string');
  }
  const hasIdentity =
    (typeof parsed.handle === 'string' && parsed.handle.trim().length > 0) ||
    (typeof receipt.agent_id === 'string' && receipt.agent_id.trim().length > 0);
  if (!hasIdentity) {
    throw new Error('PREDICTED.json must include handle or receipt.agent_id');
  }
  mkdirSync(OUTPUT_DIR, { recursive: true });
  writeFileSync(dstPath, raw);
} catch (err) {
  console.error(`PREDICTED.json validation/copy failed from ${srcPath}: ${(err as Error).message}`);
  process.exit(1);
}
