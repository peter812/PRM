import { useEffect, useRef, useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link, useLocation, useSearch } from "wouter";
import {
  AtSign, BookOpen, Calendar, ChevronLeft, ChevronRight, FileText, Filter, Image as ImageIcon,
  Loader2, MessageSquare, MessagesSquare, Music, Search, Sparkles, StickyNote, Users, X,
} from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { withImageSize } from "@shared/image-size";
import {
  SEARCH_PAGE_SIZE, SEARCH_ROWS, SEARCH_SOURCES,
  type AccountHit, type ChatHit, type DailyNoteHit, type InstagramNoteHit, type InteractionHit, type MediaHit, type MessageHit,
  type PersonHit, type SearchResponse, type SearchRow, type SearchRows, type SearchSource,
} from "@shared/search";

const SOURCE_LABELS: Record<SearchSource, string> = {
  people: "People",
  notes: "Person notes",
  accounts: "Social accounts",
  bios: "Account bios",
  interactions: "Interactions",
  posts: "Posts",
  stories: "Stories",
  photos: "Photos",
  messages: "Messages",
  instagramNotes: "Instagram notes",
  dailyNotes: "Daily notes",
  chats: "AI chats",
};

const ROW_META: Record<SearchRow, { title: string; icon: typeof Users }> = {
  people: { title: "People", icon: Users },
  accounts: { title: "Social accounts", icon: AtSign },
  media: { title: "Images & media", icon: ImageIcon },
  interactions: { title: "Interactions", icon: Calendar },
  messages: { title: "Messages", icon: MessagesSquare },
  instagramNotes: { title: "Instagram notes", icon: StickyNote },
  dailyNotes: { title: "Daily notes", icon: BookOpen },
  chats: { title: "AI chats", icon: MessageSquare },
};

const MEDIA_LABELS: Record<MediaHit["kind"], string> = {
  story: "Story",
  post_image: "Post image",
  post: "Post",
  photo: "Photo",
};

const hitKey = (row: SearchRow, hit: any) => (row === "media" ? `${hit.kind}:${hit.id}:${hit.imageIndex}` : hit.id);
const formatDate = (d: string | null) => (d ? new Date(d).toLocaleDateString() : null);
const escapeRegex = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Bolds the query's words inside a snippet. */
function Highlight({ text, terms }: { text: string; terms: string[] }) {
  if (terms.length === 0) return <>{text}</>;
  const re = new RegExp(`(${terms.map(escapeRegex).join("|")})`, "gi");
  return (
    <>
      {text.split(re).map((part, i) =>
        i % 2 === 1 ? <mark key={i} className="bg-yellow-200/70 dark:bg-yellow-500/30 text-inherit rounded-sm">{part}</mark> : part,
      )}
    </>
  );
}

/** Horizontal row of cards, with scroll buttons on either side. */
function ScrollRow({ children }: { children: ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  const [edges, setEdges] = useState({ left: false, right: false });
  const update = () => {
    const el = ref.current;
    if (!el) return;
    const left = el.scrollLeft > 4;
    const right = el.scrollLeft + el.clientWidth < el.scrollWidth - 4;
    setEdges((prev) => (prev.left === left && prev.right === right ? prev : { left, right }));
  };
  // Re-check after every render (cards added by "load more") and on resize.
  useEffect(update);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  const scroll = (dir: 1 | -1) => ref.current?.scrollBy({ left: dir * ref.current.clientWidth * 0.8, behavior: "smooth" });
  const arrow = "absolute top-1/2 -translate-y-1/2 z-10";
  return (
    <div className="relative">
      {edges.left && (
        <div className={`${arrow} -left-3`}>
          <Button variant="secondary" size="icon" className="h-8 w-8 rounded-full shadow-md" onClick={() => scroll(-1)} aria-label="Scroll left">
            <ChevronLeft className="h-4 w-4" />
          </Button>
        </div>
      )}
      <div ref={ref} onScroll={update} className="flex gap-3 overflow-x-auto pb-2 scroll-smooth [scrollbar-width:thin]">
        {children}
      </div>
      {edges.right && (
        <div className={`${arrow} -right-3`}>
          <Button variant="secondary" size="icon" className="h-8 w-8 rounded-full shadow-md" onClick={() => scroll(1)} aria-label="Scroll right">
            <ChevronRight className="h-4 w-4" />
          </Button>
        </div>
      )}
    </div>
  );
}

/** One result row: first page from the main query, further keyword pages fetched on demand. */
function ResultRow<T>({
  row, first, hasMore, params, render,
}: {
  row: SearchRow;
  first: T[];
  hasMore: boolean;
  params: URLSearchParams;
  render: (hit: T) => ReactNode;
}) {
  const [extra, setExtra] = useState<T[]>([]);
  const [more, setMore] = useState(hasMore);
  const [pages, setPages] = useState(1);
  const [loading, setLoading] = useState(false);
  const { title, icon: Icon } = ROW_META[row];

  const loadMore = async () => {
    setLoading(true);
    try {
      const next = new URLSearchParams(params);
      next.set("row", row);
      next.set("offset", String(SEARCH_PAGE_SIZE * pages));
      next.delete("semantic");
      const res = await fetch(`/api/search/full?${next}`, { credentials: "include" });
      if (!res.ok) throw new Error(await res.text());
      const data: SearchResponse = await res.json();
      const hits = ((data.rows as any)[row] ?? []) as T[];
      setExtra((prev) => {
        const seen = new Set([...first, ...prev].map((h) => hitKey(row, h)));
        return [...prev, ...hits.filter((h) => !seen.has(hitKey(row, h)))];
      });
      setPages((p) => p + 1);
      setMore(!!data.hasMore[row]);
    } catch (err) {
      console.error("Load more failed:", err);
    } finally {
      setLoading(false);
    }
  };

  const items = [...first, ...extra];
  return (
    <section className="space-y-2" data-testid={`search-row-${row}`}>
      <h2 className="flex items-center gap-2 text-sm font-semibold">
        <Icon className="h-4 w-4 text-muted-foreground" />
        {title}
        <span className="text-xs font-normal text-muted-foreground">{items.length}{more ? "+" : ""}</span>
      </h2>
      <ScrollRow>
        {items.map((hit) => <div key={hitKey(row, hit)} className="shrink-0">{render(hit)}</div>)}
        {more && (
          <div className="shrink-0 flex items-center">
            <Button variant="outline" size="sm" onClick={loadMore} disabled={loading}>
              {loading ? <Loader2 className="h-4 w-4 animate-spin" /> : "Load more"}
            </Button>
          </div>
        )}
      </ScrollRow>
    </section>
  );
}

// ── Cards ────────────────────────────────────────────────────────────────────

const cardClass = "block rounded-lg border bg-card text-card-foreground p-3 hover:bg-accent/50 transition-colors text-left";

const initials = (name: string) => name.split(/\s+/).map((w) => w[0]).filter(Boolean).slice(0, 2).join("").toUpperCase();

function PersonCard({ hit, terms }: { hit: PersonHit; terms: string[] }) {
  const [, navigate] = useLocation();
  const icons = { field: null, note: FileText, account: AtSign, semantic: Sparkles };
  return (
    <div role="link" tabIndex={0} onClick={() => navigate(`/person/${hit.id}`)} className={`${cardClass} w-72 h-full cursor-pointer`}>
      <div className="flex items-center gap-3">
        <Avatar className="h-10 w-10">
          {hit.imageUrl && <AvatarImage src={withImageSize(hit.imageUrl, 128)} />}
          <AvatarFallback>{initials(hit.name)}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <div className="font-medium truncate">{hit.name}</div>
          {hit.subtitle && <div className="text-xs text-muted-foreground truncate">{hit.subtitle}</div>}
        </div>
      </div>
      <ul className="mt-2 space-y-1">
        {hit.matches.map((match, i) => {
          const Icon = icons[match.kind];
          const body = (
            <span className="flex gap-1.5 text-xs text-muted-foreground">
              {Icon && <Icon className="h-3 w-3 mt-0.5 shrink-0" />}
              <span className="line-clamp-2"><Highlight text={match.text} terms={terms} /></span>
            </span>
          );
          return (
            <li key={i}>
              {match.kind === "account" && match.id ? (
                <Link href={`/social-accounts/${match.id}`} onClick={(e) => e.stopPropagation()} className="hover:underline">{body}</Link>
              ) : body}
            </li>
          );
        })}
      </ul>
    </div>
  );
}

function AccountCard({ hit, terms }: { hit: AccountHit; terms: string[] }) {
  const [, navigate] = useLocation();
  return (
    <div role="link" tabIndex={0} onClick={() => navigate(`/social-accounts/${hit.id}`)} className={`${cardClass} w-64 h-full cursor-pointer`}>
      <div className="flex items-center gap-3">
        <Avatar className="h-10 w-10">
          {hit.imageUrl && <AvatarImage src={withImageSize(hit.imageUrl, 128)} />}
          <AvatarFallback>{hit.username.slice(0, 2).toUpperCase()}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <div className="font-medium truncate">@{hit.username}</div>
          {hit.nickname && <div className="text-xs text-muted-foreground truncate">{hit.nickname}</div>}
        </div>
      </div>
      {hit.ownerId && hit.ownerName && (
        <Link href={`/person/${hit.ownerId}`} onClick={(e) => e.stopPropagation()} className="mt-2 flex items-center gap-1 text-xs text-primary hover:underline">
          <Users className="h-3 w-3" /> {hit.ownerName}
        </Link>
      )}
      {hit.snippet && <p className="mt-2 text-xs text-muted-foreground line-clamp-4"><Highlight text={hit.snippet} terms={terms} /></p>}
    </div>
  );
}

function mediaHref(hit: MediaHit) {
  if (hit.kind === "photo") return `/image/${hit.id}`;
  const image = hit.kind === "post_image" ? `&image=${hit.imageIndex}` : "";
  return `/social-accounts/${hit.accountId}?postId=${hit.id}${image}`;
}

function MediaCard({ hit, terms }: { hit: MediaHit; terms: string[] }) {
  const meta = [hit.username && `@${hit.username}`, formatDate(hit.date)].filter(Boolean).join(" · ");
  return (
    <div className="w-44 space-y-1.5">
      <Link href={mediaHref(hit)} className="relative block aspect-square rounded-md border bg-muted overflow-hidden hover:opacity-90 transition-opacity" title={hit.snippet}>
        {hit.thumbnailUrl ? (
          <img src={withImageSize(hit.thumbnailUrl, 360)} alt="" loading="lazy" className="w-full h-full object-cover" />
        ) : (
          <p className="p-2 text-[11px] text-muted-foreground line-clamp-6">{hit.snippet}</p>
        )}
        <Badge variant="secondary" className="absolute top-1 left-1 text-[10px] px-1.5 py-0">{MEDIA_LABELS[hit.kind]}</Badge>
        {meta && (
          <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 to-transparent p-1.5 text-[10px] text-white truncate">{meta}</div>
        )}
      </Link>
      {hit.snippet && <p className="text-[11px] text-muted-foreground line-clamp-3"><Highlight text={hit.snippet} terms={terms} /></p>}
      {hit.messageId && (
        <Button asChild variant="outline" size="sm" className="h-7 w-full text-xs">
          <Link href={`/message/${hit.messageId}`}><MessagesSquare className="h-3 w-3 mr-1" /> Go to conversation</Link>
        </Button>
      )}
    </div>
  );
}

/** Card for text hits: interactions, messages, daily notes, AI chats. */
function TextCard({ href, title, meta, snippet, terms, children }: {
  href: string; title: string; meta?: string | null; snippet: string; terms: string[]; children?: ReactNode;
}) {
  return (
    <Link href={href} className={`${cardClass} w-72 h-full`}>
      <div className="font-medium text-sm truncate">{title}</div>
      {meta && <div className="text-xs text-muted-foreground truncate">{meta}</div>}
      <p className="mt-1.5 text-xs text-muted-foreground line-clamp-4"><Highlight text={snippet} terms={terms} /></p>
      {children}
    </Link>
  );
}

/** An Instagram inbox note; opens the account's Notes tab. */
function InstagramNoteCard({ hit, terms }: { hit: InstagramNoteHit; terms: string[] }) {
  const meta = [hit.ownerName, formatDate(hit.date)].filter(Boolean).join(" · ");
  return (
    <Link href={`/social-accounts/${hit.accountId}/notes`} className={`${cardClass} w-64 h-full`}>
      <div className="flex items-center gap-2">
        <Avatar className="h-8 w-8">
          {hit.imageUrl && <AvatarImage src={withImageSize(hit.imageUrl, 64)} />}
          <AvatarFallback>{hit.username.slice(0, 2).toUpperCase()}</AvatarFallback>
        </Avatar>
        <div className="min-w-0">
          <div className="font-medium text-sm truncate">@{hit.username}</div>
          {meta && <div className="text-xs text-muted-foreground truncate">{meta}</div>}
        </div>
      </div>
      {hit.text && <p className="mt-2 text-sm line-clamp-3"><Highlight text={hit.text} terms={terms} /></p>}
      {hit.song && (
        <p className="mt-1.5 flex items-center gap-1 text-xs text-muted-foreground truncate">
          <Music className="h-3 w-3 shrink-0" />
          <span className="truncate"><Highlight text={`${hit.song.title} — ${hit.song.artist}`} terms={terms} /></span>
        </p>
      )}
    </Link>
  );
}

// ── Filters ──────────────────────────────────────────────────────────────────

function AccountPicker({ value, onChange }: { value: string | null; onChange: (id: string | null) => void }) {
  const [open, setOpen] = useState(false);
  const [text, setText] = useState("");
  const { data: selected } = useQuery<{ username: string }>({ queryKey: ["/api/social-accounts", value], enabled: !!value });
  // The search endpoint's accounts row doubles as the picker's lookup.
  const { data: found, isFetching } = useQuery<SearchResponse>({
    queryKey: ["/api/search/full", { q: text.trim(), include: "accounts" }],
    enabled: open && text.trim().length > 0,
  });

  if (value) {
    return (
      <Badge variant="secondary" className="h-8 gap-1 pl-2.5 pr-1 font-normal">
        <AtSign className="h-3 w-3" />{selected?.username ?? "account"}
        <Button variant="ghost" size="icon" className="h-5 w-5" onClick={() => onChange(null)} aria-label="Clear account filter">
          <X className="h-3 w-3" />
        </Button>
      </Badge>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button variant="outline" size="sm" className="h-8"><AtSign className="h-3.5 w-3.5 mr-1" /> Account</Button>
      </PopoverTrigger>
      <PopoverContent className="w-72 p-2" align="start">
        <Input autoFocus placeholder="Find a social account…" value={text} onChange={(e) => setText(e.target.value)} className="h-8" />
        <div className="mt-2 max-h-64 overflow-y-auto">
          {isFetching && <Loader2 className="h-4 w-4 animate-spin mx-auto my-2 text-muted-foreground" />}
          {found?.rows.accounts?.map((a) => (
            <button
              key={a.id}
              type="button"
              className="flex w-full items-center gap-2 rounded px-2 py-1.5 text-sm hover:bg-accent text-left"
              onClick={() => { onChange(a.id); setOpen(false); setText(""); }}
            >
              <span className="truncate">@{a.username}</span>
              {a.ownerName && <span className="ml-auto text-xs text-muted-foreground truncate">{a.ownerName}</span>}
            </button>
          ))}
        </div>
      </PopoverContent>
    </Popover>
  );
}

// ── Page ─────────────────────────────────────────────────────────────────────

export default function SearchPage() {
  const search = useSearch();
  const [location, setLocation] = useLocation();
  const params = new URLSearchParams(search);
  const q = params.get("q")?.trim() ?? "";
  const includeParam = params.get("include");
  const include = new Set<SearchSource>(
    includeParam === null ? SEARCH_SOURCES : (includeParam.split(",").filter((s) => (SEARCH_SOURCES as readonly string[]).includes(s)) as SearchSource[]),
  );
  const from = params.get("from") ?? "";
  const to = params.get("to") ?? "";
  const account = params.get("account");
  const ai = params.get("ai") === "1";

  const [text, setText] = useState(q);
  useEffect(() => setText(q), [q]);

  const { data: vectorStatus } = useQuery<{ enabled: boolean; collectionReady: boolean }>({ queryKey: ["/api/vector/universal/status"] });
  const semanticReady = !!(vectorStatus?.enabled && vectorStatus?.collectionReady);

  const setParams = (changes: Record<string, string | null>) => {
    const next = new URLSearchParams(search);
    for (const [k, v] of Object.entries(changes)) {
      if (v) next.set(k, v);
      else next.delete(k);
    }
    setLocation(`${location}?${next}`, { replace: true });
  };

  const apiParams = new URLSearchParams({ q });
  if (includeParam !== null) apiParams.set("include", [...include].join(","));
  if (from) apiParams.set("from", from);
  if (to) apiParams.set("to", to);
  if (account) apiParams.set("account", account);
  if (ai && semanticReady) apiParams.set("semantic", "true");

  const { data, isLoading, error } = useQuery<SearchResponse>({
    queryKey: ["/api/search/full", Object.fromEntries(apiParams)],
    enabled: !!q,
  });

  const terms = q.split(/\s+/).filter(Boolean);
  const toggleSource = (source: SearchSource, on: boolean) => {
    const next = new Set(include);
    if (on) next.add(source);
    else next.delete(source);
    setParams({ include: next.size === SEARCH_SOURCES.length ? null : [...next].join(",") || "none" });
  };
  const filtersSet = includeParam !== null || from || to || account;

  const renderRow = (row: SearchRow, hit: any) => {
    switch (row) {
      case "people": return <PersonCard hit={hit as PersonHit} terms={terms} />;
      case "accounts": return <AccountCard hit={hit as AccountHit} terms={terms} />;
      case "media": return <MediaCard hit={hit as MediaHit} terms={terms} />;
      case "interactions": {
        const h = hit as InteractionHit;
        return (
          <TextCard
            href={h.people[0] ? `/person/${h.people[0].id}` : "/people"}
            title={h.title}
            meta={[formatDate(h.date), h.people.map((p) => p.name).join(", ")].filter(Boolean).join(" · ")}
            snippet={h.snippet}
            terms={terms}
          />
        );
      }
      case "messages": {
        const h = hit as MessageHit;
        return (
          <TextCard
            href={h.chunkId ? `/message-chunks/${h.chunkId}` : `/message/${h.id}`}
            title={h.conversationTitle ?? "Conversation"}
            meta={[h.senderName, formatDate(h.date)].filter(Boolean).join(" · ")}
            snippet={h.snippet}
            terms={terms}
          />
        );
      }
      case "instagramNotes": return <InstagramNoteCard hit={hit as InstagramNoteHit} terms={terms} />;
      case "dailyNotes": {
        const h = hit as DailyNoteHit;
        return <TextCard href={`/daily-notes/${h.id}`} title={h.title} meta={formatDate(h.date)} snippet={h.snippet} terms={terms} />;
      }
      case "chats": {
        const h = hit as ChatHit;
        return <TextCard href={`/ai-chat-demo/${h.id}`} title={h.title} meta={formatDate(h.date)} snippet={h.snippet} terms={terms} />;
      }
    }
  };

  const rows = data ? SEARCH_ROWS.filter((row) => (data.rows[row]?.length ?? 0) > 0) : [];

  return (
    <div className="h-full overflow-y-auto">
    <div className="mx-auto max-w-7xl p-4 md:p-6 space-y-5">
      <form
        className="flex gap-2"
        onSubmit={(e) => {
          e.preventDefault();
          if (text.trim()) setParams({ q: text.trim() });
        }}
      >
        <div className="relative flex-1">
          <Search className="absolute left-3 top-1/2 -translate-y-1/2 h-4 w-4 text-muted-foreground" />
          <Input value={text} onChange={(e) => setText(e.target.value)} placeholder="Search everything…" className="pl-9" autoFocus={!q} data-testid="input-search-page" />
        </div>
        {semanticReady && (
          <Button
            type="button"
            variant={ai ? "default" : "outline"}
            onClick={() => setParams({ ai: ai ? null : "1" })}
            title={ai ? "Semantic search on" : "Add AI semantic matches"}
            data-testid="btn-search-semantic"
          >
            <Sparkles className="h-4 w-4" />
          </Button>
        )}
        <Button type="submit">Search</Button>
      </form>

      <div className="flex flex-wrap items-center gap-2">
        <Popover>
          <PopoverTrigger asChild>
            <Button variant="outline" size="sm" className="h-8">
              <Filter className="h-3.5 w-3.5 mr-1" /> Include
              {includeParam !== null && <Badge variant="secondary" className="ml-1.5 px-1.5 py-0 text-[10px]">{include.size}</Badge>}
            </Button>
          </PopoverTrigger>
          <PopoverContent className="w-56 p-3 space-y-2" align="start">
            {SEARCH_SOURCES.map((source) => (
              <div key={source} className="flex items-center gap-2">
                <Checkbox id={`inc-${source}`} checked={include.has(source)} onCheckedChange={(v) => toggleSource(source, v === true)} />
                <Label htmlFor={`inc-${source}`} className="text-sm font-normal">{SOURCE_LABELS[source]}</Label>
              </div>
            ))}
          </PopoverContent>
        </Popover>
        <div className="flex items-center gap-1 text-sm text-muted-foreground">
          <Input type="date" value={from} onChange={(e) => setParams({ from: e.target.value })} className="h-8 w-36" aria-label="From date" />
          –
          <Input type="date" value={to} onChange={(e) => setParams({ to: e.target.value })} className="h-8 w-36" aria-label="To date" />
        </div>
        <AccountPicker value={account} onChange={(id) => setParams({ account: id })} />
        {filtersSet && (
          <Button variant="ghost" size="sm" className="h-8" onClick={() => setParams({ include: null, from: null, to: null, account: null })}>
            Clear filters
          </Button>
        )}
      </div>
      {account && (
        <p className="text-xs text-muted-foreground">Filtered to one account: only social accounts, media, messages and Instagram notes tied to it are shown.</p>
      )}
      {data?.semanticError && (
        <p className="text-xs text-destructive">Semantic search didn't run: {data.semanticError}</p>
      )}

      {!q ? (
        <p className="text-sm text-muted-foreground">Type something to search people, accounts, posts, stories, photos, messages and more.</p>
      ) : isLoading ? (
        <div className="space-y-6">
          {[0, 1, 2].map((i) => (
            <div key={i} className="space-y-2">
              <Skeleton className="h-4 w-32" />
              <div className="flex gap-3">{[0, 1, 2, 3].map((j) => <Skeleton key={j} className="h-32 w-64 shrink-0" />)}</div>
            </div>
          ))}
        </div>
      ) : error ? (
        <p className="text-sm text-destructive">{(error as Error).message}</p>
      ) : rows.length === 0 ? (
        <p className="text-sm text-muted-foreground">No results for “{q}”.</p>
      ) : (
        <div className="space-y-6">
          {rows.map((row) => (
            <ResultRow
              key={`${row}:${apiParams}`}
              row={row}
              first={(data!.rows as SearchRows)[row] as any[]}
              hasMore={!!data!.hasMore[row]}
              params={apiParams}
              render={(hit) => renderRow(row, hit)}
            />
          ))}
        </div>
      )}
    </div>
    </div>
  );
}
