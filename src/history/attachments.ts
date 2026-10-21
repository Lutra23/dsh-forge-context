/**
 * CC03: official attachment references, resolved — and nothing more than that.
 *
 * MEASURED ON THIS HOST
 *
 * An `image` content block carries
 *
 *   { type: 'image', attachment: { attachmentId: 'sha256:999e3161…',
 *     mediaType: 'image/png', width: 1680, height: 945, bytes: 127782,
 *     name: '01_form_filled.png' } }
 *
 * and the id resolves to a content-addressed blob store:
 *
 *   ~/.dsh/attachments/v1/objects/<first 2 hex>/<full 64 hex>
 *
 * Verified rather than assumed: for a sampled object the file NAME equals the
 * SHA-256 of its BYTES (`064ead90…` both ways, 385303 bytes). So the reference
 * is self-checking — the id is the integrity proof, and this module can report
 * whether the bytes are actually still there instead of implying they are.
 *
 * WHAT THIS MODULE REFUSES TO DO
 *
 * Blueprint §7.2: "不把图片描述当像素级恢复，也不将长文本转图片后让视觉模型
 * 猜摘要." Both refusals are structural here:
 *
 *   * There is no function that returns prose about an image. Not a caption,
 *     not a summary, not an OCR pass. The only outputs are the official ref,
 *     its metadata, and whether the bytes verify.
 *   * Nothing in this file writes an image. The "put the long text in a
 *     picture" trick has no entry point to abuse.
 *
 * A caller that needs the picture opens {@link attachmentPath}; a caller that
 * needs to know whether it is still recoverable reads {@link verifyAttachment}.
 * Neither can accidentally get a guess dressed as the original.
 */

import { createHash } from 'node:crypto';
import { readFileSync, statSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { AttachmentRef } from './text.js';

/**
 * Content address, as the host writes it.
 *
 * Strict on purpose. The id arrives from durable session data, and it is turned
 * into a filesystem path below — a permissive pattern here is a path-traversal
 * hole reachable from any log that contains a crafted attachment block. Exactly
 * 64 lowercase hex digits and nothing else.
 */
const CONTENT_ADDRESS = /^sha256:([0-9a-f]{64})$/;

/** Default store root, as measured. */
export function defaultAttachmentRoot(): string {
  return path.join(os.homedir(), '.dsh', 'attachments', 'v1');
}

export type AttachmentState =
  /** Address is well formed, the blob exists, and its bytes hash to the id. */
  | 'verified'
  /** Address is well formed and the blob exists; bytes were not hashed on this read. */
  | 'present'
  /** Address is well formed and the blob exists, but the bytes do NOT match the id. */
  | 'corrupt'
  /** Address is well formed, the store was readable, the blob is not there. */
  | 'missing'
  /** Address is well formed but the store itself could not be read. */
  | 'unavailable'
  /** Address is not a `sha256:<64 hex>` at all; there is nothing to look up. */
  | 'unaddressable';

export interface AttachmentResolution {
  readonly ref: AttachmentRef;
  readonly state: AttachmentState;
  /** Absolute path of the blob. Null when the address is unusable. */
  readonly path: string | null;
  /** Bytes actually on disk, when readable. */
  readonly actualBytes: number | null;
  /** The digest the bytes produced, when they were hashed. */
  readonly actualDigest: string | null;
  /** Present when the bytes exist but disagree with the id, or the id is unusable. */
  readonly reason: string | null;
}

/** Split a content address, or null when it is not one. */
export function parseContentAddress(attachmentId: string): string | null {
  const match = CONTENT_ADDRESS.exec(attachmentId.trim().toLowerCase());
  return match ? (match[1] ?? null) : null;
}

/**
 * Filesystem path for an attachment id, or null when the id is not a content
 * address.
 *
 * The returned path is always inside `root`: the digest component is validated
 * against a 64-hex pattern before any joining happens, so no `..`, no drive
 * letter and no separator can survive into it.
 */
export function attachmentPath(attachmentId: string, root = defaultAttachmentRoot()): string | null {
  const digest = parseContentAddress(attachmentId);
  if (!digest) return null;
  return path.join(root, 'objects', digest.slice(0, 2), digest);
}

/**
 * Resolve and check one attachment.
 *
 * Hashing is skipped unless `verify` is requested; the default answers "is it
 * still there" without reading possibly-large blobs, because that is the
 * question a read path asks on every page. A caller reporting a recovered
 * original asks for the stronger check.
 */
export function resolveAttachment(
  ref: AttachmentRef,
  options: { root?: string; verify?: boolean } = {},
): AttachmentResolution {
  const root = options.root ?? defaultAttachmentRoot();
  const target = attachmentPath(ref.attachmentId, root);
  if (!target) {
    return {
      ref,
      state: 'unaddressable',
      path: null,
      actualBytes: null,
      actualDigest: null,
      reason: `not a sha256 content address: ${JSON.stringify(ref.attachmentId)}`,
    };
  }

  let size: number;
  try {
    const stats = statSync(target);
    if (!stats.isFile()) {
      return { ref, state: 'missing', path: target, actualBytes: null, actualDigest: null, reason: 'not a regular file' };
    }
    size = stats.size;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT') {
      return { ref, state: 'missing', path: target, actualBytes: null, actualDigest: null, reason: 'blob not present in the store' };
    }
    return { ref, state: 'unavailable', path: target, actualBytes: null, actualDigest: null, reason: `store unreadable: ${code ?? String(error)}` };
  }

  if (!options.verify) {
    return { ref, state: 'present', path: target, actualBytes: size, actualDigest: null, reason: 'bytes were not hashed; call with verify:true for integrity proof' };
  }

  let digest: string;
  try {
    digest = createHash('sha256').update(readFileSync(target)).digest('hex');
  } catch (error) {
    return { ref, state: 'unavailable', path: target, actualBytes: size, actualDigest: null, reason: `blob unreadable: ${String(error)}` };
  }
  const expected = parseContentAddress(ref.attachmentId);
  if (digest !== expected) {
    return {
      ref,
      state: 'corrupt',
      path: target,
      actualBytes: size,
      actualDigest: digest,
      reason: `content does not match its address (expected ${expected}, got ${digest})`,
    };
  }
  // The declared byte count is metadata, not proof; a disagreement is worth
  // reporting even though the hash already passed, because it means the ref
  // was rewritten somewhere along the way.
  const declared = ref.bytes;
  return {
    ref,
    state: 'verified',
    path: target,
    actualBytes: size,
    actualDigest: digest,
    reason: declared !== null && declared !== size ? `declared ${declared} bytes but the blob is ${size}` : null,
  };
}

/** One line per attachment: what it is, where it is, whether it still verifies. */
export interface AttachmentSummary {
  readonly attachmentId: string;
  readonly mediaType: string;
  readonly name: string | null;
  readonly width: number | null;
  readonly height: number | null;
  readonly state: AttachmentState;
  readonly bytes: number | null;
  readonly reason: string | null;
}

/**
 * Summarize a block's attachments for a reader.
 *
 * Deliberately does NOT embed the image, transcode it, or describe it. The
 * caller gets a handle it can open and an honest statement of whether that
 * handle still works.
 */
export function summarizeAttachments(
  refs: readonly AttachmentRef[],
  options: { root?: string; verify?: boolean } = {},
): AttachmentSummary[] {
  return refs.map((ref) => {
    const resolution = resolveAttachment(ref, options);
    return {
      attachmentId: ref.attachmentId,
      mediaType: ref.mediaType,
      name: ref.name,
      width: ref.width,
      height: ref.height,
      state: resolution.state,
      bytes: resolution.actualBytes ?? ref.bytes,
      reason: resolution.reason,
    };
  });
}
