// Uploads an original image to Centrifuge's media store (via upload intent) and returns the
// sha256 and key that the commit's media op records.
import { createHash } from "node:crypto";
import {
  contentRefPrefix,
  uploadIntentResponseSchema,
  type UploadIntentRequest,
  type UploadIntentResponse,
} from "@centrifuge/protocol";
import type { z } from "zod";
import {
  getPrmS3Config,
  getPrmS3ObjectBuffer,
  mintContentRef,
  normalizePrmS3Key,
  prmS3RefsInfo,
  refsEnabledFor,
  type MintedContentRef,
} from "../prm-s3";
import { bucketForKey } from "../prm-s3-buckets";
import { CentrifugeHttpError, cfRequest, guardedFetch } from "./transport";

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
};

/** Minimum remaining TTL (ms) to reuse a caller-provided content ref instead of minting a fresh one. */
const MIN_REF_TTL_MS = 60_000;

/** Sub-plan 9's extFor table. */
export function extFor(mime: string): string {
  return EXT_BY_MIME[mime.toLowerCase().split(";")[0].trim()] ?? "bin";
}

/** Sub-plan 9's key rule: media/<first two hex>/<sha256>.<ext>. */
export function mediaKeyFor(sha256: string, mime: string): string {
  return `media/${sha256.slice(0, 2)}/${sha256}.${extFor(mime)}`;
}

export function sha256Of(buffer: Buffer): string {
  return createHash("sha256").update(buffer).digest("hex");
}

/** How long one upload took: the upload-intent call, and the PUT (null when Centrifuge already had it or linked by ref). */
export interface UploadTiming {
  intentMs: number;
  putMs: number | null;
  bytes: number;
  linked: boolean;
  bytesSaved: number;
}

export type UploadSource =
  | { kind: "buffer"; buffer: Buffer }
  | {
      kind: "stored";
      key: string;
      buffer?: Buffer;
      /** A ref from the store (mint on upload). Without a buffer it is used only when it carries `size`; `contentType` (if present) names the stored type. */
      ref?: { ref: string; sha256: string; expiresAt: Date; size?: number; contentType?: string };
    };

/** What the commit's media op records. `mime` is the type of what Centrifuge got (a converted stored object's, when sent by ref). */
export interface UploadedOriginal {
  sha256: string;
  key: string;
  mime: string;
}

export interface UploadOriginalParams {
  source: UploadSource;
  mime: string;
  width: number;
  height: number;
  quality: "lq" | "hq";
  replaces?: string;
  phash?: string;
}

/** The stored object's bytes, read through the S3 client with PRM's usual size cap (no unbounded buffering). */
async function fetchBufferFromPrmS3(key: string): Promise<Buffer> {
  const { buffer } = await getPrmS3ObjectBuffer(key);
  return buffer;
}

async function putBytes(url: string, headers: Record<string, string>, body: Buffer): Promise<number> {
  const putStart = performance.now();
  const res = await guardedFetch(url, { method: "PUT", headers, body, signal: AbortSignal.timeout(60_000) }, (err) => err as Error);
  if (!res.ok) throw new Error(`Media upload failed: HTTP ${res.status}`);
  return performance.now() - putStart;
}

async function postUploadIntent(body: UploadIntentRequest): Promise<{ intent: UploadIntentResponse; intentMs: number }> {
  const intentStart = performance.now();
  const intent = await cfRequest<UploadIntentResponse>("POST", "/v1/media/upload-intent", {
    body,
    schema: uploadIntentResponseSchema as unknown as z.ZodType<UploadIntentResponse>,
  });
  return { intent, intentMs: performance.now() - intentStart };
}

async function uploadFromBuffer(
  buffer: Buffer,
  p: Omit<UploadOriginalParams, "source">,
  onTiming?: (t: UploadTiming) => void,
): Promise<UploadedOriginal> {
  const sha256 = sha256Of(buffer);
  const body: UploadIntentRequest = {
    sha256,
    size: buffer.length,
    mime: p.mime,
    width: p.width,
    height: p.height,
    quality: p.quality,
    ...(p.replaces ? { replaces: p.replaces } : {}),
    ...(p.phash ? { phash: p.phash } : {}),
  };
  const { intent, intentMs } = await postUploadIntent(body);

  if (intent.status === "exists" || intent.status === "skip") {
    // `skip`: Centrifuge holds a better copy; the commit still records that this instance saw the picture.
    onTiming?.({ intentMs, putMs: null, bytes: buffer.length, linked: false, bytesSaved: 0 });
    return { sha256, key: mediaKeyFor(sha256, p.mime), mime: p.mime };
  }
  if (intent.status === "linked") {
    onTiming?.({ intentMs, putMs: null, bytes: buffer.length, linked: true, bytesSaved: buffer.length });
    return { sha256, key: mediaKeyFor(sha256, p.mime), mime: p.mime };
  }

  const putMs = await putBytes(intent.url, intent.headers, buffer);
  onTiming?.({ intentMs, putMs, bytes: buffer.length, linked: false, bytesSaved: 0 });
  return { sha256, key: intent.key, mime: p.mime };
}

/** The protocol caps `phash` at 256 chars; anything else (empty, oversized) is left out rather than failing the intent. */
function boundedPhash(phash: string | undefined): string | undefined {
  const v = phash?.trim();
  return v && v.length <= 256 ? v : undefined;
}

/** A stored object's content type, when it is one the media key rule knows (a WebP-converting bucket changes it). */
function storedMime(contentType: string | undefined, fallback: string): string {
  const base = contentType?.toLowerCase().split(";")[0].trim();
  return base && EXT_BY_MIME[base] ? base : fallback;
}

async function mintOrNull(key: string): Promise<MintedContentRef | null> {
  try {
    // /_ref/info is cached for 5 min: a bucket (or server) without refs costs no mint round trip per picture.
    const info = await prmS3RefsInfo();
    if (!info || !refsEnabledFor(info, bucketForKey(await getPrmS3Config(), normalizePrmS3Key(key)))) return null;
    return await mintContentRef(key, { aud: "*", expiresSec: 300 });
  } catch (err) {
    // Refs are an optimisation: any mint failure (network, AccessDenied, bad JSON) falls back to bytes.
    console.warn(`[Centrifuge] content ref mint failed for ${key}, sending bytes: ${err instanceof Error ? err.message : String(err)}`);
    return null;
  }
}

/** Throws on any failure; the caller logs and leaves the commit unqueued. `onTiming` is called on success. */
export async function uploadOriginal(
  p: UploadOriginalParams,
  onTiming?: (t: UploadTiming) => void,
): Promise<UploadedOriginal | null> {
  const params = { ...p, phash: boundedPhash(p.phash) };
  if (p.source.kind === "buffer") {
    return uploadFromBuffer(p.source.buffer, params, onTiming);
  }

  const { key, buffer: callerBuffer, ref: callerRef } = p.source;
  let usedRef: { ref: string; sha256: string; expiresAt: Date; size?: number; contentType?: string } | null = null;
  if (
    callerRef &&
    callerRef.expiresAt.getTime() - Date.now() >= MIN_REF_TTL_MS &&
    (callerBuffer !== undefined || callerRef.size !== undefined)
  ) {
    usedRef = callerRef;
  } else {
    usedRef = await mintOrNull(key);
  }

  if (!usedRef) {
    const buffer = callerBuffer ?? (await fetchBufferFromPrmS3(key));
    return uploadFromBuffer(buffer, params, onTiming);
  }

  // If the bucket WebP-converted the upload (CR7), drop the ref and send the original bytes.
  if (callerBuffer && sha256Of(callerBuffer) !== usedRef.sha256) {
    return uploadFromBuffer(callerBuffer, params, onTiming);
  }

  // With the caller's bytes (sha matched) the stored object is those bytes; without them, describe
  // what is stored: its size and, for a converted object, its type.
  const size = callerBuffer?.length ?? usedRef.size!;
  const mime = callerBuffer ? p.mime : storedMime(usedRef.contentType, p.mime);
  const body: UploadIntentRequest = {
    sha256: usedRef.sha256,
    size,
    mime,
    width: p.width,
    height: p.height,
    quality: p.quality,
    ...(p.replaces ? { replaces: p.replaces } : {}),
    ref: usedRef.ref,
    ...(params.phash ? { phash: params.phash } : {}),
  };
  let posted: { intent: UploadIntentResponse; intentMs: number };
  try {
    posted = await postUploadIntent(body);
  } catch (err) {
    // A Centrifuge that rejects the ref fields (pre-0.2 strict schema) answers 400: retry as bytes.
    if (!(err instanceof CentrifugeHttpError && err.status === 400)) throw err;
    console.warn(`[Centrifuge] upload-intent with ref ${contentRefPrefix(usedRef.ref)} rejected (${err.code}), sending bytes`);
    const buffer = callerBuffer ?? (await fetchBufferFromPrmS3(key));
    return uploadFromBuffer(buffer, { ...params, mime }, onTiming);
  }
  const { intent, intentMs } = posted;

  if (intent.status === "linked") {
    onTiming?.({ intentMs, putMs: null, bytes: size, linked: true, bytesSaved: size });
    return { sha256: usedRef.sha256, key: mediaKeyFor(usedRef.sha256, mime), mime };
  }
  if (intent.status === "exists" || intent.status === "skip") {
    onTiming?.({ intentMs, putMs: null, bytes: size, linked: false, bytesSaved: 0 });
    return { sha256: usedRef.sha256, key: mediaKeyFor(usedRef.sha256, mime), mime };
  }

  console.warn(
    `[Centrifuge] upload-intent fell back to upload for ref ${contentRefPrefix(usedRef.ref)}: ${intent.refError ?? "no refError"}`,
  );
  const buffer = callerBuffer ?? (await fetchBufferFromPrmS3(key));
  if (!callerBuffer && sha256Of(buffer) !== usedRef.sha256) {
    // The object changed between the mint and the read: the intent was for other bytes, so start over with these.
    return uploadFromBuffer(buffer, { ...params, mime }, onTiming);
  }
  const putMs = await putBytes(intent.url, intent.headers, buffer);
  onTiming?.({ intentMs, putMs, bytes: buffer.length, linked: false, bytesSaved: 0 });
  return { sha256: usedRef.sha256, key: intent.key, mime };
}
