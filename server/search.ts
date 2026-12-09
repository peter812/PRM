// Full search (/search page): keyword matching over people, accounts, media,
// interactions, notes, messages, Instagram notes, daily notes and AI chats, one result row per
// kind. With `semantic`, universal vector hits are merged in after the keyword
// hits, loaded through the same row queries by id.
import { sql, type SQL } from "drizzle-orm";
import { db } from "./db";
import { formatPersonName } from "@shared/person-name";
import {
  ACCOUNT_FILTER_ROWS,
  SEARCH_PAGE_SIZE,
  SEARCH_ROWS,
  type AccountHit,
  type ChatHit,
  type DailyNoteHit,
  type InstagramNoteHit,
  type InteractionHit,
  type MediaHit,
  type MessageHit,
  type PersonHit,
  type PersonMatch,
  type SearchResponse,
  type SearchRow,
  type SearchRows,
  type SearchSource,
} from "@shared/search";
import { searchUniversal, type UniversalEntityType } from "./vector-universal";

export type SearchOptions = {
  q: string;
  include: Set<SearchSource>;
  /** YYYY-MM-DD, inclusive. */
  from?: string;
  to?: string;
  accountId?: string;
  semantic: boolean;
  /** Fetch only this row, from `offset` (load more). */
  row?: SearchRow;
  offset: number;
};

// ── Matching ─────────────────────────────────────────────────────────────────

/** How a row query picks rows: by keyword over a text "haystack", or by id. */
type Match = {
  where: (hay: SQL, id: SQL) => SQL;
  /** Lower is better. */
  rank: (hay: SQL) => SQL;
  terms: string[];
};

/** Escape LIKE/ILIKE wildcards so user text matches literally (Postgres' default escape is `\`). */
export const escapeLike = (s: string) => s.replace(/[\\%_]/g, (c) => `\\${c}`);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
const list = (values: string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `);

/** Every word must appear somewhere in the haystack; the whole phrase, then a word-start hit, ranks first. */
function keywordMatch(q: string): Match {
  const terms = q.split(/\s+/).filter(Boolean);
  const patterns = terms.map((t) => `%${escapeLike(t)}%`);
  const phrase = `%${escapeLike(q)}%`;
  const wordStart = `\\m${escapeRegex(q)}`;
  return {
    where: (hay) => sql`(${hay}) ILIKE ALL (ARRAY[${list(patterns)}]::text[])`,
    rank: (hay) => sql`CASE WHEN (${hay}) ILIKE ${phrase} THEN CASE WHEN (${hay}) ~* ${wordStart} THEN 0 ELSE 1 END ELSE 2 END`,
    terms,
  };
}

function idMatch(ids: string[]): Match {
  return {
    where: (_hay, id) => sql`${id} IN (${list(ids)})`,
    rank: () => sql`3`,
    terms: [],
  };
}

/** About `len` characters around the first matched term. */
function snippet(text: string | null | undefined, terms: string[], len = 180): string {
  const clean = (text ?? "").replace(/<[^>]+>/g, " ").replace(/\s+/g, " ").trim();
  if (clean.length <= len) return clean;
  const lower = clean.toLowerCase();
  const at = terms.map((t) => lower.indexOf(t.toLowerCase())).filter((i) => i >= 0).sort((a, b) => a - b)[0] ?? 0;
  const start = Math.max(0, Math.min(at - Math.floor(len / 3), clean.length - len));
  return `${start > 0 ? "…" : ""}${clean.slice(start, start + len)}${start + len < clean.length ? "…" : ""}`;
}

const iso = (d: unknown) => (d instanceof Date ? d.toISOString() : typeof d === "string" ? d : null);

function firstImage(content: string | null, index = 0): string | null {
  try {
    const images = content ? JSON.parse(content) : [];
    const url = Array.isArray(images) ? images[index] ?? images[0] : null;
    return typeof url === "string" ? url : null;
  } catch {
    return null;
  }
}

const personName = (r: any) =>
  formatPersonName({ firstName: r.first_name, lastName: r.last_name, nickname: r.nickname, maidenName: r.maiden_name }) || "Unknown";

/** Account AI summaries were plain strings before AccountAiSummary. */
const accountSummarySql = (a: string) =>
  sql.raw(`CASE WHEN jsonb_typeof(${a}.ai_summary) = 'string' THEN ${a}.ai_summary #>> '{}' ELSE ${a}.ai_summary ->> 'profile' END`);

async function rows<T = any>(query: SQL): Promise<T[]> {
  return (await db.execute(query)).rows as T[];
}

// ── Filters ──────────────────────────────────────────────────────────────────

function dateCond(col: SQL, opts: SearchOptions): SQL {
  const parts: SQL[] = [];
  if (opts.from) parts.push(sql`${col} >= ${opts.from}::date`);
  if (opts.to) parts.push(sql`${col} < ${opts.to}::date + 1`);
  return parts.length ? sql.join(parts, sql` AND `) : sql`TRUE`;
}

/** A message that the filter account sent, or that sits in one of its conversations. */
function accountMessageCond(messageId: SQL, accountId: string): SQL {
  return sql`EXISTS (
    SELECT 1 FROM messages fm JOIN conversations fc ON fc.id = fm.conversation_id
    WHERE fm.id = ${messageId} AND (
      fm.sender_social_account_id = ${accountId} OR fc.social_account_id = ${accountId}
      OR EXISTS (SELECT 1 FROM conversation_participants fp WHERE fp.conversation_id = fc.id AND fp.social_account_id = ${accountId})
    )
  )`;
}

const VISIBLE_ACCOUNT = (a: string) =>
  sql.raw(`${a}.pending_type_name IS NULL AND ${a}.merged_into IS NULL AND ${a}.banned_at IS NULL`);

// ── Rows ─────────────────────────────────────────────────────────────────────

/** People matched by their own fields, their notes, or their linked accounts — one card per person. */
async function peopleRow(m: Match, opts: SearchOptions, noteMatch: Match | null, limit: number, offset: number): Promise<PersonHit[]> {
  const CANDIDATES = 300;
  const hay = sql`concat_ws(' ', p.first_name, p.last_name, p.nickname, p.maiden_name, p.company, p.title, p.email, p.phone, array_to_string(p.tags, ' '))`;
  const accountHay = sql`concat_ws(' ', a.username, a.nickname, ${opts.include.has("bios") ? sql`a.bio` : sql`NULL`}, ${accountSummarySql("a")})`;

  const [direct, noteHits, accountHits] = await Promise.all([
    opts.include.has("people")
      ? rows(sql`SELECT p.id, ${m.rank(hay)} AS rank FROM people p WHERE ${m.where(hay, sql`p.id`)} ORDER BY rank LIMIT ${CANDIDATES}`)
      : [],
    opts.include.has("notes") && noteMatch
      ? rows(sql`
          SELECT n.id, n.person_id, n.content, ${noteMatch.rank(sql`n.content`)} AS rank FROM notes n
          WHERE n.person_id IS NOT NULL AND ${noteMatch.where(sql`n.content`, sql`n.id`)} AND ${dateCond(sql`n.created_at`, opts)}
          ORDER BY rank, n.created_at DESC LIMIT ${CANDIDATES}`)
      : [],
    opts.include.has("accounts") && m.terms.length
      ? rows(sql`
          SELECT a.id, a.owner_uuid, a.username, a.bio, ${accountSummarySql("a")} AS summary, ${m.rank(accountHay)} AS rank
          FROM social_accounts a
          WHERE a.owner_uuid IS NOT NULL AND ${VISIBLE_ACCOUNT("a")} AND ${m.where(accountHay, sql`a.id`)}
          ORDER BY rank LIMIT ${CANDIDATES}`)
      : [],
  ]);

  type Agg = { direct: boolean; rank: number; matches: PersonMatch[] };
  const byPerson = new Map<string, Agg>();
  const add = (id: string, rank: number, match: PersonMatch | null, isDirect = false) => {
    const agg = byPerson.get(id) ?? { direct: false, rank: 99, matches: [] };
    agg.direct ||= isDirect;
    agg.rank = Math.min(agg.rank, Number(rank));
    if (match && agg.matches.length < 5) agg.matches.push(match);
    byPerson.set(id, agg);
  };
  const isSemantic = m.terms.length === 0;
  for (const r of direct) add(r.id, r.rank, isSemantic ? { kind: "semantic", text: "Semantic match" } : null, true);
  for (const r of noteHits) add(r.person_id, r.rank, { kind: "note", id: r.id, text: snippet(r.content, noteMatch!.terms, 120) });
  for (const r of accountHits) {
    const text = [r.bio, r.summary].filter(Boolean).join(" · ");
    add(r.owner_uuid, r.rank, { kind: "account", id: r.id, text: `@${r.username}${text ? `: ${snippet(text, m.terms, 110)}` : ""}` });
  }

  const ordered = Array.from(byPerson.entries())
    .sort(([, a], [, b]) => Number(b.direct) - Number(a.direct) || a.rank - b.rank || b.matches.length - a.matches.length)
    .slice(offset, offset + limit);
  if (ordered.length === 0) return [];

  const people = await rows(sql`
    SELECT id, first_name, last_name, nickname, maiden_name, company, title, image_url FROM people
    WHERE id IN (${list(ordered.map(([id]) => id))})`);
  const byId = new Map(people.map((p) => [p.id, p]));
  return ordered.flatMap(([id, agg]) => {
    const p = byId.get(id);
    if (!p) return [];
    return [{
      id,
      name: personName(p),
      imageUrl: p.image_url,
      subtitle: [p.company, p.title].filter(Boolean).join(" • "),
      matches: agg.matches,
    }];
  });
}

async function accountsRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<AccountHit[]> {
  const hay = sql`concat_ws(' ', a.username, a.nickname, ${opts.include.has("bios") ? sql`a.bio` : sql`NULL`}, ${accountSummarySql("a")})`;
  const result = await rows(sql`
    SELECT a.id, a.username, a.nickname, a.image_url, a.bio, ${accountSummarySql("a")} AS summary, a.owner_uuid,
      p.first_name, p.last_name, p.nickname AS p_nickname, p.maiden_name, ${m.rank(hay)} AS rank
    FROM social_accounts a LEFT JOIN people p ON p.id = a.owner_uuid
    WHERE ${VISIBLE_ACCOUNT("a")} AND ${m.where(hay, sql`a.id`)}
      ${opts.accountId ? sql`AND a.id = ${opts.accountId}` : sql``}
    ORDER BY rank, (a.owner_uuid IS NULL AND a.interest_level = 'none'), a.username
    LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({
    id: r.id,
    username: r.username,
    nickname: r.nickname,
    imageUrl: r.image_url,
    snippet: snippet([opts.include.has("bios") ? r.bio : null, r.summary].filter(Boolean).join(" · "), m.terms),
    ownerId: r.owner_uuid,
    ownerName: r.owner_uuid
      ? formatPersonName({ firstName: r.first_name, lastName: r.last_name, nickname: r.p_nickname, maidenName: r.maiden_name })
      : null,
  }));
}

/** Stories, single post images, whole posts and described photos, best match first. */
async function mediaRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<MediaHit[]> {
  const isKeyword = m.terms.length > 0;
  const postAccount = opts.accountId
    ? sql`AND (p.social_account_id = ${opts.accountId} OR p.coauthor_account_ids ? ${opts.accountId})`
    : sql``;
  const postDate = dateCond(sql`p.posted_at`, opts);
  const images = sql`CASE WHEN jsonb_typeof(p.ai_summary -> 'images') = 'array' THEN p.ai_summary -> 'images' ELSE '[]'::jsonb END`;
  const parts: SQL[] = [];

  if (opts.include.has("stories")) {
    parts.push(sql`
      SELECT 'story' AS kind, p.id, 0 AS image_index, p.content, NULL AS location, h.hay AS text,
        p.social_account_id AS account_id, NULL AS message_id, p.posted_at AS date, ${m.rank(sql`h.hay`)} AS rank
      FROM social_account_posts p
      CROSS JOIN LATERAL (
        SELECT string_agg(e ->> 'description', ' ') AS img_text
        FROM jsonb_array_elements(${images}) e
      ) img
      CROSS JOIN LATERAL (
        SELECT concat_ws(' ', p.ai_summary ->> 'overview', img.img_text, p.description) AS hay
      ) h
      WHERE p.post_type = 'story' AND NOT p.is_deleted AND ${m.where(sql`h.hay`, sql`p.id`)} AND ${postDate} ${postAccount}`);
  }
  if (opts.include.has("posts")) {
    const desc = sql`(img ->> 'description')`;
    if (isKeyword) {
      parts.push(sql`
        SELECT 'post_image' AS kind, p.id, COALESCE((img ->> 'imageIndex')::int, 0) AS image_index, p.content, NULL AS location,
          ${desc} AS text, p.social_account_id AS account_id, NULL AS message_id, p.posted_at AS date, ${m.rank(desc)} AS rank
        FROM social_account_posts p, jsonb_array_elements(${images}) img
        WHERE p.post_type <> 'story' AND NOT p.is_deleted AND ${m.where(desc, sql`p.id`)} AND ${postDate} ${postAccount}`);
    }
    // A post with a matching image already shows as that image.
    const hay = sql`concat_ws(' ', p.ai_summary ->> 'overview', p.description)`;
    parts.push(sql`
      SELECT 'post' AS kind, p.id, 0 AS image_index, p.content, NULL AS location, ${hay} AS text,
        p.social_account_id AS account_id, NULL AS message_id, p.posted_at AS date, ${m.rank(hay)} AS rank
      FROM social_account_posts p
      WHERE p.post_type <> 'story' AND NOT p.is_deleted AND ${m.where(hay, sql`p.id`)} AND ${postDate} ${postAccount}
        ${isKeyword ? sql`AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements(${images}) img WHERE ${m.where(desc, sql`p.id`)})` : sql``}`);
  }
  if (opts.include.has("photos")) {
    // Post photos are covered by the post rows above.
    const hay = sql`ph.image_description`;
    const messageId = sql`CASE WHEN ph.prm_location LIKE 'message:%' THEN substring(ph.prm_location from 9) END`;
    parts.push(sql`
      SELECT 'photo' AS kind, ph.id, 0 AS image_index, NULL AS content, ph.location, ${hay} AS text,
        NULL AS account_id, ${messageId} AS message_id, ph.uploaded_at AS date, ${m.rank(hay)} AS rank
      FROM photos ph
      WHERE ph.image_description IS NOT NULL AND NOT ph.is_sub_image AND ph.prm_location NOT LIKE 'post:%'
        AND ${m.where(hay, sql`ph.id`)} AND ${dateCond(sql`ph.uploaded_at`, opts)}
        ${opts.accountId ? sql`AND ph.prm_location LIKE 'message:%' AND ${accountMessageCond(messageId, opts.accountId)}` : sql``}`);
  }
  if (parts.length === 0) return [];

  const result = await rows(sql`
    SELECT u.*, a.username FROM (${sql.join(parts, sql` UNION ALL `)}) u
    LEFT JOIN social_accounts a ON a.id = u.account_id
    ORDER BY u.rank, u.date DESC NULLS LAST
    LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({
    kind: r.kind,
    id: r.id,
    imageIndex: Number(r.image_index) || 0,
    thumbnailUrl: r.kind === "photo" ? r.location : firstImage(r.content, Number(r.image_index) || 0),
    snippet: snippet(r.text, m.terms),
    accountId: r.account_id,
    username: r.username,
    messageId: r.message_id,
    date: iso(r.date),
  }));
}

async function interactionsRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<InteractionHit[]> {
  const hay = sql`concat_ws(' ', i.title, i.description)`;
  const result = await rows(sql`
    SELECT i.id, i.title, i.description, i.date, i.people_ids FROM interactions i
    WHERE ${m.where(hay, sql`i.id`)} AND ${dateCond(sql`i.date`, opts)}
    ORDER BY ${m.rank(hay)}, i.date DESC LIMIT ${limit} OFFSET ${offset}`);
  const personIds = Array.from(new Set(result.flatMap((r) => r.people_ids ?? [])));
  const people = personIds.length
    ? await rows(sql`SELECT id, first_name, last_name, nickname, maiden_name FROM people WHERE id IN (${list(personIds)})`)
    : [];
  const names = new Map(people.map((p) => [p.id, personName(p)]));
  return result.map((r) => ({
    id: r.id,
    title: r.title || "Interaction",
    snippet: snippet(r.description, m.terms),
    date: iso(r.date),
    people: (r.people_ids ?? []).filter((id: string) => names.has(id)).map((id: string) => ({ id, name: names.get(id)! })),
  }));
}

async function messagesRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<MessageHit[]> {
  const sentAt = sql`COALESCE(msg.sent_at, msg.created_at)`;
  // Speech-to-text of the message's video/audio attachments, searched alongside its text
  const transcripts = sql`(SELECT string_agg(a -> 'transcript' ->> 'text', ' ')
    FROM jsonb_array_elements(CASE WHEN jsonb_typeof(msg.attachments) = 'array' THEN msg.attachments ELSE '[]'::jsonb END) a)`;
  const hay = sql`concat_ws(' ', msg.content, ${transcripts})`;
  const result = await rows(sql`
    SELECT * FROM (
      SELECT msg.id, msg.content, ${transcripts} AS transcript, ${sentAt} AS date, c.title AS conversation_title,
        sp.first_name, sp.last_name, sp.nickname, sp.maiden_name, sa.username, msg.metadata ->> 'senderName' AS sender_name,
        ${m.rank(hay)} AS match_rank
      FROM messages msg
      JOIN conversations c ON c.id = msg.conversation_id
      LEFT JOIN people sp ON sp.id = msg.sender_person_id
      LEFT JOIN social_accounts sa ON sa.id = msg.sender_social_account_id
      WHERE (msg.content IS NOT NULL OR msg.attachments IS NOT NULL) AND ${m.where(hay, sql`msg.id`)} AND ${dateCond(sentAt, opts)}
        ${opts.accountId ? sql`AND ${accountMessageCond(sql`msg.id`, opts.accountId)}` : sql``}
    ) hits
    ORDER BY match_rank, date DESC LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({
    id: r.id,
    chunkId: null,
    snippet: messageSnippet(r.content, r.transcript, m.terms),
    conversationTitle: r.conversation_title,
    senderName: r.first_name || r.last_name ? personName(r) : r.username ? `@${r.username}` : r.sender_name ?? null,
    date: iso(r.date),
  }));
}

/** The message text, or its transcript (labelled) when only the transcript holds the search words. */
function messageSnippet(content: string | null, transcript: string | null, terms: string[]): string {
  const has = (text: string | null) => {
    const lower = (text ?? "").toLowerCase();
    return terms.length > 0 && terms.some((t) => lower.includes(t.toLowerCase()));
  };
  if (transcript && (!content || (!has(content) && has(transcript)))) {
    return `🎤 Transcript: ${snippet(transcript, terms, 160)}`;
  }
  return snippet(content, terms);
}

/** Instagram inbox notes, matched on their text and song; one entry per note id. */
async function instagramNotesRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<InstagramNoteHit[]> {
  const hay = sql`concat_ws(' ', n ->> 'text', n -> 'song' ->> 'title', n -> 'song' ->> 'artist')`;
  const createdAt = sql`(n ->> 'createdAt')::timestamptz`;
  const result = await rows(sql`
    SELECT n AS note, a.id AS account_id, a.username, a.image_url, a.owner_uuid,
      p.first_name, p.last_name, p.nickname, p.maiden_name
    FROM social_accounts a
    CROSS JOIN LATERAL jsonb_array_elements(a.sent_notes) n
    LEFT JOIN people p ON p.id = a.owner_uuid
    WHERE jsonb_array_length(a.sent_notes) > 0 AND a.merged_into IS NULL
      AND ${m.where(hay, sql`n ->> 'noteId'`)} AND ${dateCond(createdAt, opts)}
      ${opts.accountId ? sql`AND a.id = ${opts.accountId}` : sql``}
    ORDER BY ${m.rank(hay)}, ${createdAt} DESC LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({
    id: r.note.noteId,
    text: r.note.text ?? "",
    song: r.note.song ?? null,
    date: r.note.createdAt ?? null,
    accountId: r.account_id,
    username: r.username,
    imageUrl: r.image_url,
    ownerName: r.owner_uuid ? personName(r) : null,
  }));
}

/** The search dropdown's Instagram notes group (mega-search). */
export function searchInstagramNotes(q: string, limit: number): Promise<InstagramNoteHit[]> {
  return instagramNotesRow(keywordMatch(q), { q, include: new Set(), semantic: false, offset: 0 }, limit, 0);
}

async function dailyNotesRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<DailyNoteHit[]> {
  const hay = sql`concat_ws(' ', d.user_title, d.body)`;
  const result = await rows(sql`
    SELECT d.id, d.date, d.user_title, d.body FROM daily_notes d
    WHERE ${m.where(hay, sql`d.id`)} AND ${dateCond(sql`d.date::date`, opts)}
    ORDER BY ${m.rank(hay)}, d.date DESC LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({ id: r.id, title: r.user_title || r.date, snippet: snippet(r.body, m.terms), date: r.date }));
}

async function chatsRow(m: Match, opts: SearchOptions, limit: number, offset: number): Promise<ChatHit[]> {
  const result = await rows(sql`
    SELECT c.id, c.title, t.msg_text AS text, c.updated_at
    FROM ai_chats c
    CROSS JOIN LATERAL (
      SELECT string_agg(e ->> 'content', ' ') AS msg_text
      FROM jsonb_array_elements(CASE WHEN jsonb_typeof(c.messages) = 'array' THEN c.messages ELSE '[]'::jsonb END) e
    ) t
    CROSS JOIN LATERAL (
      SELECT concat_ws(' ', c.title, t.msg_text) AS hay
    ) h
    WHERE ${m.where(sql`h.hay`, sql`c.id`)} AND ${dateCond(sql`c.updated_at`, opts)}
    ORDER BY ${m.rank(sql`h.hay`)}, c.updated_at DESC LIMIT ${limit} OFFSET ${offset}`);
  return result.map((r) => ({ id: r.id, title: r.title || "Chat", snippet: snippet(r.text, m.terms), date: iso(r.updated_at) }));
}

// ── Entry point ──────────────────────────────────────────────────────────────

/** Which include sources feed each row; a row with none of them is skipped. */
const ROW_SOURCES: Record<SearchRow, SearchSource[]> = {
  people: ["people", "notes", "accounts"],
  accounts: ["accounts"],
  media: ["posts", "stories", "photos"],
  interactions: ["interactions"],
  messages: ["messages"],
  instagramNotes: ["instagramNotes"],
  dailyNotes: ["dailyNotes"],
  chats: ["chats"],
};

function runRow(row: SearchRow, m: Match, opts: SearchOptions, limit: number, offset: number, noteMatch: Match | null = m): Promise<any[]> {
  switch (row) {
    case "people": return peopleRow(m, opts, noteMatch, limit, offset);
    case "accounts": return accountsRow(m, opts, limit, offset);
    case "media": return mediaRow(m, opts, limit, offset);
    case "interactions": return interactionsRow(m, opts, limit, offset);
    case "messages": return messagesRow(m, opts, limit, offset);
    case "instagramNotes": return instagramNotesRow(m, opts, limit, offset);
    case "dailyNotes": return dailyNotesRow(m, opts, limit, offset);
    case "chats": return chatsRow(m, opts, limit, offset);
  }
}

const hitKey = (row: SearchRow, hit: any) => (row === "media" ? `${hit.kind}:${hit.id}:${hit.imageIndex}` : hit.id);

/** Semantic hits per row, loaded through the row queries by id. Keyword hits stay first. */
async function semanticRows(opts: SearchOptions, wanted: SearchRow[]): Promise<Partial<SearchRows>> {
  const typeFor: Partial<Record<UniversalEntityType, SearchSource>> = {
    person: "people", note: "notes", social_account: "accounts", post: "posts", story: "stories", image: "photos",
    interaction: "interactions", message_chunk: "messages", daily_note: "dailyNotes", ai_chat: "chats",
  };
  const types = (Object.keys(typeFor) as UniversalEntityType[]).filter((t) => opts.include.has(typeFor[t]!));
  if (types.length === 0) return {};
  const hits = await searchUniversal(opts.q, 60, types);
  const ids = (...t: UniversalEntityType[]) => hits.filter((h) => t.includes(h.type)).map((h) => h.entityId).filter(Boolean);
  const out: Partial<SearchRows> = {};
  const load = async (row: SearchRow, entityIds: string[], noteIds: string[] = []) => {
    if (!wanted.includes(row) || (entityIds.length === 0 && noteIds.length === 0)) return;
    const m = idMatch(entityIds.length ? entityIds : [""]);
    (out as any)[row] = await runRow(row, m, opts, 60, 0, noteIds.length ? idMatch(noteIds) : null);
  };
  await Promise.all([
    load("people", ids("person"), ids("note")),
    load("accounts", ids("social_account")),
    load("media", ids("post", "story", "image")),
    load("interactions", ids("interaction")),
    load("dailyNotes", ids("daily_note")),
    load("chats", ids("ai_chat")),
  ]);
  // Message hits are chunks; link to the chunk, show its text.
  if (wanted.includes("messages")) {
    out.messages = hits.filter((h) => h.type === "message_chunk").map((h) => ({
      id: h.entityId,
      chunkId: h.entityId,
      snippet: snippet(h.snippet, []),
      conversationTitle: h.title || null,
      senderName: null,
      date: h.createdAt ?? null,
    }));
  }
  return out;
}

export async function fullSearch(opts: SearchOptions): Promise<SearchResponse> {
  const m = keywordMatch(opts.q);
  const wanted = (opts.row ? [opts.row] : [...SEARCH_ROWS]).filter(
    (row) => ROW_SOURCES[row].some((s) => opts.include.has(s)) && (!opts.accountId || ACCOUNT_FILTER_ROWS.includes(row)),
  );

  const response: SearchResponse = { rows: {}, hasMore: {} };
  await Promise.all(wanted.map(async (row) => {
    const hits = await runRow(row, m, opts, SEARCH_PAGE_SIZE + 1, opts.offset);
    response.hasMore[row] = hits.length > SEARCH_PAGE_SIZE;
    (response.rows as any)[row] = hits.slice(0, SEARCH_PAGE_SIZE);
  }));

  // Load more pages are keyword-only; semantic hits arrive with the first page.
  if (opts.semantic && !opts.row) {
    try {
      const semantic = await semanticRows(opts, wanted);
      for (const row of wanted) {
        const extra = (semantic as any)[row] as any[] | undefined;
        if (!extra?.length) continue;
        const current = (response.rows as any)[row] as any[];
        const seen = new Set(current.map((h) => hitKey(row, h)));
        // A post already shown as a matched image isn't added again as a whole post.
        if (row === "media") for (const h of current) seen.add(`post:${h.id}:0`);
        current.push(...extra.filter((h) => !seen.has(hitKey(row, h))));
      }
    } catch (err: any) {
      response.semanticError = err?.message ?? String(err);
    }
  }
  return response;
}
