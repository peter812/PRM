/**
 * Parser for "SMS Backup & Restore" (SyncTech) XML exports.
 *
 * Groups every <sms> and <mms> into threads keyed by the set of counterpart
 * numbers, so a 1:1 thread and a group MMS each become one conversation.
 * Attribute-regex parsing is deliberate: files reach hundreds of MB and are
 * flat, so a DOM is not worth its memory.
 */
import crypto from "crypto";
import fs from "fs";
import { cleanPhoneNumberForStorage } from "@shared/schema";
import { unescapeXml } from "./xml-utils";

export interface ParsedSmsMessage {
  externalId: string;
  sentAt: Date;
  /** Sent from the backup owner's phone */
  isOwner: boolean;
  /** Normalized counterpart number; null for owner messages */
  senderAddress: string | null;
  /** Null when the MMS carried only media */
  content: string | null;
  hasMedia: boolean;
}

export interface ParsedSmsThread {
  /** Sorted counterpart numbers joined by "," — stable identity across re-imports */
  key: string;
  addresses: string[];
  /** contact_name from the backup, when the phone had one */
  contactName: string | null;
  messages: ParsedSmsMessage[];
}

const ATTR_REGEX_CACHE = new Map<string, RegExp>();

/** Extract a single XML attribute by name. Handles both quote styles. */
function attr(el: string, name: string): string {
  let re = ATTR_REGEX_CACHE.get(name);
  if (!re) {
    re = new RegExp(`\\b${name}=(?:"([^"]*)"|'([^']*)')`);
    ATTR_REGEX_CACHE.set(name, re);
  }
  const m = el.match(re);
  if (!m) return "";
  const v = m[1] ?? m[2] ?? "";
  return v === "null" ? "" : unescapeXml(v);
}

function contactNameOf(el: string): string | null {
  const name = attr(el, "contact_name");
  return name && name !== "(Unknown)" ? name : null;
}

function externalId(parts: string[]): string {
  return `sms:${crypto.createHash("md5").update(parts.join("|")).digest("hex").slice(0, 16)}`;
}

type AddMessageFn = (addresses: string[], contactName: string | null, msg: ParsedSmsMessage) => void;

function createThreadAccumulator() {
  const threads = new Map<string, ParsedSmsThread>();
  const add: AddMessageFn = (addresses, contactName, msg) => {
    const key = [...new Set(addresses)].sort().join(",");
    if (!key) return;
    let thread = threads.get(key);
    if (!thread) {
      thread = { key, addresses: key.split(","), contactName: null, messages: [] };
      threads.set(key, thread);
    }
    thread.contactName ??= contactName;
    thread.messages.push(msg);
  };
  const finalize = () => {
    for (const t of threads.values()) t.messages.sort((a, b) => a.sentAt.getTime() - b.sentAt.getTime());
    return [...threads.values()];
  };
  return { add, finalize };
}

// Cap per-element buffer so malformed XML (unterminated tag/quote) can't buffer the whole file.
// Carrier MMS is ~1-3.5 MB, but RCS/high-res attachments exported as base64 (~1.33x) can be tens of MB.
const MAX_ELEMENT_BYTES = 50 * 1024 * 1024;

interface TagScanResult {
  endIdx: number;
  selfClosing: boolean;
}

/** Scan from `<` at `startIdx` to the matching unquoted `>`, respecting single/double-quoted attributes. */
function scanTagEnd(src: string, startIdx: number, maxEnd = src.length): TagScanResult | null {
  let quote: '"' | "'" | null = null;
  const limit = Math.min(src.length, maxEnd);
  for (let i = startIdx + 1; i < limit; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (ch === ">") {
      return { endIdx: i + 1, selfClosing: i > startIdx + 1 && src[i - 1] === "/" };
    }
  }
  return null;
}

/** Find the closing `</mms>` tag outside any `<...>` tag's quoted attributes. */
function findMmsClose(src: string, fromIdx: number, maxEnd = src.length): number {
  let inTag = false;
  let quote: '"' | "'" | null = null;
  const limit = Math.min(src.length, maxEnd);
  for (let i = fromIdx; i < limit; i++) {
    const ch = src[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (inTag) {
      if (ch === '"' || ch === "'") quote = ch;
      else if (ch === ">") inTag = false;
      continue;
    }
    if (ch === "<") {
      if (src.startsWith("</mms>", i)) return i + 6;
      inTag = true;
    }
  }
  return -1;
}

/** Extract all `<tagName ... />` elements using the quote-aware scanner. */
function extractSelfClosingTags(el: string, tagName: string): string[] {
  const prefix = `<${tagName} `;
  const out: string[] = [];
  let pos = 0;
  while (pos < el.length) {
    const idx = el.indexOf(prefix, pos);
    if (idx === -1) break;
    const tag = scanTagEnd(el, idx);
    if (!tag) break;
    if (tag.selfClosing) out.push(el.slice(idx, tag.endIdx));
    pos = tag.endIdx;
  }
  return out;
}

function processSmsElement(el: string, add: AddMessageFn): void {
  const address = cleanPhoneNumberForStorage(attr(el, "address"));
  const date = attr(el, "date");
  const body = attr(el, "body");
  if (!address || !date || !body) return;
  const isOwner = attr(el, "type") !== "1";
  add([address], contactNameOf(el), {
    externalId: externalId([date, address, body]),
    sentAt: new Date(parseInt(date)),
    isOwner,
    senderAddress: isOwner ? null : address,
    content: body,
    hasMedia: false,
  });
}

interface ParsedMmsFields {
  date: string;
  isOwner: boolean;
  contactName: string | null;
  addrs: Array<{ addrType: string; address: string }>;
  tildeAddrs: string[];
  content: string | null;
  hasMedia: boolean;
  discoveredOwner: string | null;
}

function parseMmsFields(el: string): ParsedMmsFields | null {
  const date = attr(el, "date");
  if (!date) return null;
  const isOwner = attr(el, "msg_box") !== "1";

  let discoveredOwner: string | null = null;
  const addrs: Array<{ addrType: string; address: string }> = [];
  for (const a of extractSelfClosingTags(el, "addr")) {
    const addrType = attr(a, "type");
    const address = cleanPhoneNumberForStorage(attr(a, "address"));
    if (addrType === "151") {
      if (!discoveredOwner && address) discoveredOwner = address;
      continue;
    }
    if (address) addrs.push({ addrType, address });
  }

  const tildeAddrs = addrs.length === 0
    ? attr(el, "address").split("~").map(cleanPhoneNumberForStorage).filter((a): a is string => Boolean(a))
    : [];

  const texts: string[] = [];
  let hasMedia = false;
  for (const part of extractSelfClosingTags(el, "part")) {
    const ct = attr(part, "ct");
    if (ct === "text/plain") texts.push(attr(part, "text"));
    else if (/^(image|video|audio)\//.test(ct)) hasMedia = true;
  }
  const content = texts.join("\n").trim() || null;
  if (!content && !hasMedia) return null;

  return {
    date,
    isOwner,
    contactName: contactNameOf(el),
    addrs,
    tildeAddrs,
    content,
    hasMedia,
    discoveredOwner,
  };
}

function emitMms(fields: ParsedMmsFields, ownerPhone: string | null, add: AddMessageFn): void {
  let from: string | null = null;
  const others: string[] = [];
  for (const { addrType, address } of fields.addrs) {
    if (address === ownerPhone) continue;
    if (addrType === "137") from = address;
    others.push(address);
  }
  // Older exports have no <addrs>; the address attr is tilde-joined
  if (others.length === 0) {
    for (const address of fields.tildeAddrs) {
      if (address !== ownerPhone) others.push(address);
    }
    if (others.length === 0 && ownerPhone) others.push(ownerPhone); // note to self
    from = others[0] ?? null;
  }

  add(others, fields.contactName, {
    externalId: externalId([fields.date, others.join(","), fields.content ?? "media"]),
    sentAt: new Date(parseInt(fields.date)),
    isOwner: fields.isOwner,
    senderAddress: fields.isOwner ? null : from,
    content: fields.content,
    hasMedia: fields.hasMedia,
  });
}

function createSmsBackupScanner() {
  let ownerPhone: string | null = null;
  const { add, finalize } = createThreadAccumulator();
  const pendingMms: ParsedMmsFields[] = [];
  let buffer = "";

  const flushPendingMms = () => {
    if (pendingMms.length === 0) return;
    for (const fields of pendingMms) emitMms(fields, ownerPhone, add);
    pendingMms.length = 0;
  };

  const feed = (chunk: string, isFinal = false) => {
    buffer += chunk;
    let pos = 0;

    while (pos < buffer.length) {
      const idxSms = buffer.indexOf("<sms ", pos);
      const idxMms = buffer.indexOf("<mms ", pos);
      if (idxSms === -1 && idxMms === -1) {
        // Keep trailing 4 chars in case "<sms " or "<mms " spans a chunk boundary
        pos = isFinal ? buffer.length : Math.max(pos, buffer.length - 4);
        break;
      }

      const isSms = idxSms !== -1 && (idxMms === -1 || idxSms < idxMms);
      if (isSms) {
        const tag = scanTagEnd(buffer, idxSms, idxSms + MAX_ELEMENT_BYTES);
        if (!tag) {
          if (isFinal || buffer.length - idxSms >= MAX_ELEMENT_BYTES) {
            pos = idxSms + 5;
            continue;
          }
          pos = idxSms;
          break;
        }
        if (tag.selfClosing) {
          processSmsElement(buffer.slice(idxSms, tag.endIdx), add);
        }
        pos = tag.endIdx;
      } else {
        const openTag = scanTagEnd(buffer, idxMms, idxMms + MAX_ELEMENT_BYTES);
        if (!openTag) {
          if (isFinal || buffer.length - idxMms >= MAX_ELEMENT_BYTES) {
            pos = idxMms + 5;
            continue;
          }
          pos = idxMms;
          break;
        }
        if (openTag.selfClosing) {
          pos = openTag.endIdx;
          continue;
        }
        // Native indexOf first: "<" can't appear unescaped in attribute values, so with no
        // "</mms>" in the buffer the element is incomplete — skip the char-by-char rescan
        // that would otherwise repeat on every chunk of a multi-MB MMS.
        const closeIdx = buffer.indexOf("</mms>", openTag.endIdx) === -1
          ? -1
          : findMmsClose(buffer, openTag.endIdx, idxMms + MAX_ELEMENT_BYTES);
        if (closeIdx === -1) {
          if (isFinal || buffer.length - idxMms >= MAX_ELEMENT_BYTES) {
            pos = openTag.endIdx;
            continue;
          }
          pos = idxMms;
          break;
        }
        const fields = parseMmsFields(buffer.slice(idxMms, closeIdx));
        if (fields) {
          if (fields.discoveredOwner && !ownerPhone) {
            ownerPhone = fields.discoveredOwner;
            flushPendingMms();
          }
          if (ownerPhone) emitMms(fields, ownerPhone, add);
          else pendingMms.push(fields);
        }
        pos = closeIdx;
      }
    }

    buffer = pos > 0 ? buffer.slice(pos) : buffer;
  };

  const finish = (): { threads: ParsedSmsThread[]; ownerPhone: string | null } => {
    feed("", true);
    flushPendingMms();
    return { threads: finalize(), ownerPhone };
  };

  return { feed, finish };
}

export function parseSmsBackup(xml: string): { threads: ParsedSmsThread[]; ownerPhone: string | null } {
  const scanner = createSmsBackupScanner();
  scanner.feed(xml, true);
  return scanner.finish();
}

/**
 * Streams an SMS Backup & Restore XML file in chunks so multi-hundred-MB
 * backups never load into memory as a single string or block the event loop.
 */
export async function parseSmsBackupStream(
  filePath: string
): Promise<{ threads: ParsedSmsThread[]; ownerPhone: string | null }> {
  const scanner = createSmsBackupScanner();
  const stream = fs.createReadStream(filePath, { encoding: "utf-8", highWaterMark: 256 * 1024 });

  for await (const chunk of stream) {
    scanner.feed(chunk);
  }

  return scanner.finish();
}
