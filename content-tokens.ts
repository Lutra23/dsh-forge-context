import { approxTokens } from './history/read.js';

/** Fixed token estimate for inline image/media blocks so Base64 payloads never distort gain or ranking. */
export const IMAGE_TOKEN_ESTIMATE = 1024;

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const BINARY_BLOCK_TYPES = new Set([
  'image', 'input_image', 'image_url', 'audio', 'input_audio', 'video',
  'file', 'document', 'binary', 'media',
]);
const BINARY_MEDIA_PREFIXES = ['image/', 'audio/', 'video/', 'application/pdf', 'application/octet-stream'];

function isOpaqueDataUri(value: unknown): boolean {
  if (typeof value !== 'string' || value.slice(0, 5).toLowerCase() !== 'data:') return false;
  return !value.slice(5, 10).toLowerCase().startsWith('text/');
}

function isBinaryMediaType(value: unknown): boolean {
  if (typeof value !== 'string') return false;
  const normalized = value.toLowerCase();
  return BINARY_MEDIA_PREFIXES.some((prefix) => normalized.startsWith(prefix));
}

function containsOpaqueDataUri(value: unknown, depth = 0): boolean {
  if (typeof value === 'string') return isOpaqueDataUri(value);
  if (depth >= 3) return false;
  if (Array.isArray(value)) {
    for (const entry of value) {
      if (containsOpaqueDataUri(entry, depth + 1)) return true;
    }
    return false;
  }
  if (!isRecord(value)) return false;
  let keys: string[];
  try {
    keys = Object.keys(value);
  } catch {
    return false;
  }
  for (const key of keys) {
    let entry: unknown;
    try {
      entry = value[key];
    } catch {
      continue;
    }
    if (containsOpaqueDataUri(entry, depth + 1)) return true;
  }
  return false;
}

function isImageOrBinaryBlock(block: Record<string, unknown>): boolean {
  const type = block['type'];
  if (typeof type === 'string' && BINARY_BLOCK_TYPES.has(type.toLowerCase())) return true;
  const mediaType = block['mediaType'] ?? block['mimeType'] ?? block['media_type'] ?? block['mime_type'];
  if (isBinaryMediaType(mediaType)) return true;
  return containsOpaqueDataUri(block);
}

/**
 * Estimate visible prompt tokens for a message's content blocks.
 *
 * - `reasoning` blocks are skipped (0): providers drop historical thinking on
 *   subsequent turns, so counting them inflates predicted savings and triggers
 *   spurious `NO_MEASURED_GAIN` failures against the host's real usage meter.
 * - Image / inline data-URL blocks use a fixed visual token budget instead of
 *   running `JSON.stringify` over megabytes of Base64 text.
 */
export function estimateContentTokens(blocks: readonly unknown[]): number {
  let total = 0;
  for (const block of blocks) {
    if (typeof block === 'string') {
      total += isOpaqueDataUri(block) ? IMAGE_TOKEN_ESTIMATE : approxTokens(block);
      continue;
    }
    if (!isRecord(block)) {
      total += approxTokens(JSON.stringify(block) ?? '');
      continue;
    }
    const type = block['type'];
    if (type === 'reasoning' || type === 'thinking') continue;
    if (isImageOrBinaryBlock(block)) {
      total += IMAGE_TOKEN_ESTIMATE;
      continue;
    }
    if (type === 'text') {
      total += approxTokens(typeof block['text'] === 'string' ? block['text'] : '');
      continue;
    }
    total += approxTokens(JSON.stringify(block) ?? '');
  }
  return total;
}
