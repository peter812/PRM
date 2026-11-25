// Uploads an original image to Centrifuge's media store (via upload intent) and returns the
// sha256 and key that the commit's media op records.
import { createHash } from "node:crypto";
import { uploadIntentResponseSchema, type UploadIntentRequest, type UploadIntentResponse } from "@centrifuge/protocol";
import type { z } from "zod";
import { cfRequest } from "./transport";

const EXT_BY_MIME: Record<string, string> = {
  "image/jpeg": "jpg",
  "image/jpg": "jpg",
  "image/png": "png",
  "image/webp": "webp",
  "image/gif": "gif",
  "video/mp4": "mp4",
};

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

/** Throws on any failure; the caller logs and leaves the commit unqueued. */
export async function uploadOriginal(p: {
  buffer: Buffer;
  mime: string;
  width: number;
  height: number;
  quality: "lq" | "hq";
  replaces?: string;
}): Promise<{ sha256: string; key: string } | null> {
  const sha256 = sha256Of(p.buffer);
  const body: UploadIntentRequest = {
    sha256,
    size: p.buffer.length,
    mime: p.mime,
    width: p.width,
    height: p.height,
    quality: p.quality,
    ...(p.replaces ? { replaces: p.replaces } : {}),
  };
  const intent = await cfRequest<UploadIntentResponse>("POST", "/v1/media/upload-intent", {
    body,
    schema: uploadIntentResponseSchema as unknown as z.ZodType<UploadIntentResponse>,
  });

  if (intent.status === "exists" || intent.status === "skip") {
    // `skip`: Centrifuge holds a better copy; the commit still records that this instance saw the picture.
    return { sha256, key: mediaKeyFor(sha256, p.mime) };
  }

  const res = await fetch(intent.url, {
    method: "PUT",
    headers: intent.headers,
    body: p.buffer,
    signal: AbortSignal.timeout(60_000),
  });
  if (!res.ok) throw new Error(`Media upload failed: HTTP ${res.status}`);
  return { sha256, key: intent.key };
}
