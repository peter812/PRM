// Shapes for the full search page (/search) and its endpoint (GET /api/search/full).

/** What the filter bar can include. "bios" adds account bios to the text that account searches match. */
export const SEARCH_SOURCES = [
  "people",
  "notes",
  "accounts",
  "bios",
  "interactions",
  "posts",
  "stories",
  "photos",
  "messages",
  "instagramNotes",
  "dailyNotes",
  "chats",
] as const;
export type SearchSource = (typeof SEARCH_SOURCES)[number];

/** Result rows, in the order the page shows them. */
export const SEARCH_ROWS = ["people", "accounts", "media", "interactions", "messages", "instagramNotes", "dailyNotes", "chats"] as const;
export type SearchRow = (typeof SEARCH_ROWS)[number];

/** Rows an account filter can narrow; the rest are hidden while one is set. */
export const ACCOUNT_FILTER_ROWS: SearchRow[] = ["accounts", "media", "messages", "instagramNotes"];

export type PersonMatch = {
  kind: "field" | "note" | "account" | "semantic";
  text: string;
  /** Note or social account id. */
  id?: string;
};

export type PersonHit = {
  id: string;
  name: string;
  imageUrl: string | null;
  subtitle: string;
  matches: PersonMatch[];
};

export type AccountHit = {
  id: string;
  username: string;
  nickname: string | null;
  imageUrl: string | null;
  snippet: string;
  ownerId: string | null;
  ownerName: string | null;
};

export type MediaHit = {
  /** story: the story; post_image: one image of a post; post: a post as a whole; photo: a described photo. */
  kind: "story" | "post_image" | "post" | "photo";
  /** Post id, or photo id for photos. */
  id: string;
  imageIndex: number;
  thumbnailUrl: string | null;
  snippet: string;
  accountId: string | null;
  username: string | null;
  /** Photos sent in a message: the message, for jumping to the conversation. */
  messageId: string | null;
  date: string | null;
};

export type InteractionHit = {
  id: string;
  title: string;
  snippet: string;
  date: string | null;
  people: { id: string; name: string }[];
};

export type MessageHit = {
  id: string;
  /** Set for semantic hits, which match a chunk of messages. */
  chunkId: string | null;
  snippet: string;
  conversationTitle: string | null;
  senderName: string | null;
  date: string | null;
};

/** An Instagram inbox note (social_accounts.sent_notes), matched on its text or song. */
export type InstagramNoteHit = {
  /** The note's Instagram id. */
  id: string;
  text: string;
  song: { title: string; artist: string } | null;
  date: string | null;
  accountId: string;
  username: string;
  imageUrl: string | null;
  ownerName: string | null;
};

export type DailyNoteHit = { id: string; title: string; snippet: string; date: string | null };
export type ChatHit = { id: string; title: string; snippet: string; date: string | null };

export type SearchRows = {
  people: PersonHit[];
  accounts: AccountHit[];
  media: MediaHit[];
  interactions: InteractionHit[];
  messages: MessageHit[];
  instagramNotes: InstagramNoteHit[];
  dailyNotes: DailyNoteHit[];
  chats: ChatHit[];
};

export type SearchResponse = {
  rows: Partial<SearchRows>;
  hasMore: Partial<Record<SearchRow, boolean>>;
  /** Set when semantic search was asked for but could not run (e.g. vectors disabled). */
  semanticError?: string;
};

/** Rows to fetch before "load more" in each row. */
export const SEARCH_PAGE_SIZE = 20;
