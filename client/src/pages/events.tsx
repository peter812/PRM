// Events: things that changed or went wrong, newest first. Each row starts with
// a severity dot; clicking it opens the details in a panel on the right, and
// ?event=<id> reopens that panel (links out of it come back that way).
import { useEffect, useMemo, useRef, useState } from "react";
import { keepPreviousData, useMutation, useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { format, formatDistanceToNow } from "date-fns";
import { Bot, Check, CheckCheck, ChevronRight, ExternalLink, Eye, ImageIcon, Loader2 } from "lucide-react";
import {
  EVENT_SEVERITIES,
  type Event,
  type EventCategory,
  type EventSeverity,
} from "@shared/schema";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from "@/components/ui/collapsible";
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from "@/components/ui/sheet";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { apiRequest, queryClient } from "@/lib/queryClient";
import { cn } from "@/lib/utils";
import { useOsintEnabled } from "@/hooks/use-osint-enabled";
import { PaginationBar } from "@/components/pagination-bar";
import { withImageSize } from "@shared/image-size";

const PAGE_SIZE = 50;

const SEVERITY: Record<EventSeverity, { label: string; dot: string }> = {
  info: { label: "Info", dot: "bg-green-500" },
  change: { label: "Change", dot: "bg-blue-500" },
  warning: { label: "Warning", dot: "bg-yellow-400" },
  critical: { label: "Critical", dot: "bg-orange-600" },
};

const CATEGORY_LABEL: Record<EventCategory, string> = {
  application: "Application",
  osint: "OSINT",
  social: "Social",
};

const CATEGORY_HINT: Record<EventCategory | "all", string> = {
  all: "No events yet.",
  application: "No application events. Problems with PRM, Centrifuge and connected services show up here.",
  osint: "No OSINT events yet. This category is planned for the future.",
  social: "No social events. Deleted posts, bio and profile picture changes, and account issues show up here.",
};

type CategoryTab = EventCategory | "all";

/** GET /api/events/:id: the event plus what the details panel links to. */
type EventDetail = {
  event: Event;
  subEvents: Event[];
  parent: Event | null;
  accounts: { id: string; username: string }[];
  posts: { id: string; socialAccountId: string; postType: string; image: string | null; isDeleted: boolean }[];
};

/** The open event lives in ?event= so pages linked from the panel can come back to it. */
const eventUrl = (id: string) => `/events?event=${id}`;
const withBack = (href: string, eventId: string) =>
  `${href}${href.includes("?") ? "&" : "?"}back=${encodeURIComponent(eventUrl(eventId))}`;

function SeverityDot({ severity, className }: { severity: EventSeverity; className?: string }) {
  const s = SEVERITY[severity] ?? SEVERITY.info;
  return (
    <span
      className={cn("inline-block h-2.5 w-2.5 shrink-0 rounded-full", s.dot, className)}
      title={s.label}
      aria-label={s.label}
    />
  );
}

/** Centrifuge alerts once stored their severity as the subtitle; that says nothing the dot doesn't. */
const subtitleOf = (e: Event) =>
  e.subTitle && !(EVENT_SEVERITIES as readonly string[]).includes(e.subTitle) ? e.subTitle : null;

const ago = (ts: Date | string | null) => (ts ? formatDistanceToNow(new Date(ts), { addSuffix: true }) : null);
const stamp = (ts: Date | string | null) => (ts ? format(new Date(ts), "PPpp") : "—");

function useMark() {
  return useMutation({
    mutationFn: ({ id, mark }: { id: string; mark: "seen" | "acknowledged" }) =>
      apiRequest("PATCH", `/api/events/${id}/${mark}`),
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["/api/events"] }),
  });
}

export default function EventsPage() {
  const [category, setCategory] = useState<CategoryTab>("all");
  const osintEnabled = useOsintEnabled();
  const [severities, setSeverities] = useState<EventSeverity[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(() => new URLSearchParams(window.location.search).get("event"));

  const [page, setPage] = useState(1);

  // A page holds up to PAGE_SIZE top-level events plus their sub-events.
  const query = useQuery<{ events: Event[]; total: number; unseen: number }>({
    queryKey: ["/api/events", { category, severities, page }],
    placeholderData: keepPreviousData,
    queryFn: async () => {
      const params = new URLSearchParams({ limit: String(PAGE_SIZE), offset: String((page - 1) * PAGE_SIZE) });
      if (category !== "all") params.set("category", category);
      if (severities.length) params.set("severity", severities.join(","));
      const res = await apiRequest("GET", `/api/events?${params}`);
      return {
        events: await res.json(),
        total: Number(res.headers.get("X-Total-Count") ?? 0),
        unseen: Number(res.headers.get("X-Unseen-Count") ?? 0),
      };
    },
  });

  const all = useMemo(() => query.data?.events ?? [], [query.data]);
  const topLevel = all.filter((e) => !e.parentEventId);
  const childrenOf = (id: string) => all.filter((e) => e.parentEventId === id);
  const unseen = query.data?.unseen ?? 0;
  const total = query.data?.total ?? 0;
  const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));
  const scrollRef = useRef<HTMLDivElement>(null);
  const goToPage = (p: number) => {
    setPage(p);
    scrollRef.current?.scrollTo({ top: 0 });
  };

  const select = (id: string | null) => {
    setSelectedId(id);
    const params = new URLSearchParams(window.location.search);
    if (id) params.set("event", id);
    else params.delete("event");
    const qs = params.toString();
    window.history.replaceState(null, "", `/events${qs ? `?${qs}` : ""}`);
  };

  // A new filter starts back on the first page.
  const toggleSeverity = (s: EventSeverity) => {
    setSeverities((cur) => (cur.includes(s) ? cur.filter((x) => x !== s) : [...cur, s]));
    setPage(1);
  };

  return (
    <div ref={scrollRef} className="h-full overflow-auto">
      <div className="container mx-auto p-3 md:p-6 max-w-5xl space-y-4">
        <div>
          <h1 className="text-3xl font-bold mb-1">Events</h1>
          <p className="text-muted-foreground">
            Changes and problems worth knowing about.
            {unseen > 0 && <span className="ml-1 font-medium text-foreground">{unseen} unseen.</span>}
          </p>
        </div>

        <div className="flex flex-wrap items-center justify-between gap-3">
          <Tabs value={category} onValueChange={(v) => { setCategory(v as CategoryTab); setPage(1); }}>
            <TabsList>
              <TabsTrigger value="all">All</TabsTrigger>
              <TabsTrigger value="application">Application</TabsTrigger>
              {osintEnabled && <TabsTrigger value="osint">OSINT</TabsTrigger>}
              <TabsTrigger value="social">Social</TabsTrigger>
            </TabsList>
          </Tabs>
          <div className="flex flex-wrap items-center gap-1" role="group" aria-label="Filter by severity">
            {EVENT_SEVERITIES.map((s) => {
              const on = severities.includes(s);
              return (
                <Button
                  key={s}
                  size="sm"
                  variant={on ? "secondary" : "ghost"}
                  aria-pressed={on}
                  onClick={() => toggleSeverity(s)}
                  className={cn("gap-1.5", !on && severities.length > 0 && "text-muted-foreground")}
                >
                  <SeverityDot severity={s} />
                  {SEVERITY[s].label}
                </Button>
              );
            })}
          </div>
        </div>

        <Card className="overflow-hidden">
          {query.isLoading ? (
            <div className="p-6 flex justify-center">
              <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
            </div>
          ) : query.isError ? (
            <p className="p-6 text-sm text-destructive">Couldn't load events: {(query.error as Error).message}</p>
          ) : topLevel.length === 0 ? (
            <p className="p-6 text-sm text-muted-foreground">
              {severities.length ? "No events match these severities." : CATEGORY_HINT[category]}
            </p>
          ) : (
            <ul className="divide-y">
              {topLevel.map((e) => {
                const subs = childrenOf(e.id).length;
                return (
                  <li key={e.id}>
                    <button
                      onClick={() => select(e.id)}
                      className={cn(
                        "w-full flex items-center gap-3 px-4 py-2.5 text-left hover:bg-accent transition-colors",
                        selectedId === e.id && "bg-accent",
                        !e.seenAt && "bg-primary/5",
                      )}
                    >
                      <SeverityDot severity={e.severity} />
                      <div className="flex-1 min-w-0">
                        <div className="flex items-center gap-2 min-w-0">
                          <span className={cn("truncate", !e.seenAt ? "font-semibold" : "font-medium")}>{e.title}</span>
                          {subs > 0 && (
                            <Badge variant="outline" className="shrink-0 text-xs">{subs}</Badge>
                          )}
                        </div>
                        {subtitleOf(e) && <p className="truncate text-sm text-muted-foreground">{subtitleOf(e)}</p>}
                      </div>
                      {category === "all" && (
                        <Badge variant="secondary" className="hidden sm:inline-flex shrink-0 text-xs font-normal">
                          {CATEGORY_LABEL[e.category] ?? e.category}
                        </Badge>
                      )}
                      {e.acknowledgedAt && <CheckCheck className="h-4 w-4 shrink-0 text-muted-foreground" aria-label="Acknowledged" />}
                      <span className="w-28 shrink-0 text-right text-xs text-muted-foreground" title={stamp(e.createdAt)}>
                        {ago(e.createdAt)}
                      </span>
                    </button>
                  </li>
                );
              })}
            </ul>
          )}
        </Card>

        <PaginationBar
          page={page}
          totalPages={totalPages}
          totalItems={total}
          itemLabel="events"
          onPageChange={goToPage}
          className={cn(query.isPlaceholderData && "opacity-60")}
        />
      </div>

      <Sheet open={!!selectedId} onOpenChange={(o) => !o && select(null)}>
        <SheetContent side="right" className="w-full sm:max-w-lg overflow-y-auto">
          {selectedId && <EventDetails id={selectedId} onSelect={select} />}
        </SheetContent>
      </Sheet>
    </div>
  );
}

function EventDetails({ id, onSelect }: { id: string; onSelect: (id: string) => void }) {
  const mark = useMark();
  const { data, isLoading, isError } = useQuery<EventDetail>({
    queryKey: ["/api/events", id],
    queryFn: async () => (await apiRequest("GET", `/api/events/${id}`)).json(),
  });
  const event = data?.event;
  // Opening an event, from the list or a link back to it, marks it seen.
  useEffect(() => {
    if (event && !event.seenAt) mark.mutate({ id: event.id, mark: "seen" });
  }, [event?.id, event?.seenAt]);

  if (isLoading) {
    return (
      <div className="p-6 flex justify-center">
        <SheetTitle className="sr-only">Loading event</SheetTitle>
        <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
      </div>
    );
  }
  if (isError || !data || !event) {
    return <SheetTitle className="text-sm font-normal text-destructive">Couldn't load this event.</SheetTitle>;
  }

  const { subEvents, parent, accounts, posts } = data;
  const steps = parseSteps(event.nextSteps);
  const created = event.log[0]?.data as Record<string, unknown> | undefined;

  return (
    <div className="space-y-6">
      <SheetHeader className="space-y-2 text-left">
        <div className="flex items-center gap-2 text-sm">
          <SeverityDot severity={event.severity} />
          <span className="font-medium">{SEVERITY[event.severity]?.label ?? event.severity}</span>
          <span className="text-muted-foreground">·</span>
          <span className="text-muted-foreground">{CATEGORY_LABEL[event.category] ?? event.category}</span>
        </div>
        <SheetTitle className="pr-6">{event.title}</SheetTitle>
        {subtitleOf(event) && <SheetDescription>{subtitleOf(event)}</SheetDescription>}
        {accounts.length > 0 && (
          <div className="flex flex-wrap gap-x-3 text-sm">
            {accounts.map((a) => (
              <Link
                key={a.id}
                href={withBack(`/social-accounts/${a.id}`, event.id)}
                className="font-medium text-primary hover:underline underline-offset-2"
              >
                @{a.username}
              </Link>
            ))}
          </div>
        )}
      </SheetHeader>

      <div className="flex flex-wrap gap-2">
        {!event.acknowledgedAt ? (
          <Button size="sm" onClick={() => mark.mutate({ id: event.id, mark: "acknowledged" })} disabled={mark.isPending}>
            <Check className="h-4 w-4 mr-1" /> Acknowledge
          </Button>
        ) : (
          <Badge variant="secondary" className="gap-1">
            <CheckCheck className="h-3.5 w-3.5" /> Acknowledged {ago(event.acknowledgedAt)}
          </Badge>
        )}
        {event.personIds.map((id) => (
          <Button key={id} size="sm" variant="outline" asChild>
            <Link href={`/person/${id}`}>
              <ExternalLink className="h-4 w-4 mr-1" /> Person
            </Link>
          </Button>
        ))}
      </div>

      {parent && (
        <Section title="Part of">
          <button className="text-sm underline underline-offset-2" onClick={() => onSelect(parent.id)}>
            {parent.title}
          </button>
        </Section>
      )}

      <ChangeDetails type={event.type} data={created} />

      {steps.length > 0 && (
        <Section title="Next steps">
          <ol className="list-decimal pl-5 space-y-1 text-sm">
            {steps.map((s, i) => <li key={i}>{s}</li>)}
          </ol>
        </Section>
      )}

      {subEvents.length > 0 && (
        <Section title={`Sub-events (${subEvents.length})`}>
          <ul className="divide-y rounded-md border">
            {subEvents.map((s) => (
              <li key={s.id}>
                <button
                  className="w-full flex items-center gap-2 px-3 py-2 text-left text-sm hover:bg-accent"
                  onClick={() => onSelect(s.id)}
                >
                  <SeverityDot severity={s.severity} />
                  <span className="truncate">{s.subTitle ?? s.title}</span>
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}

      {posts.length > 0 && (
        <Section title={posts.length === 1 ? "Referenced post" : `Referenced posts (${posts.length})`}>
          <div className="grid grid-cols-4 sm:grid-cols-5 gap-2">
            {posts.map((p) => (
              <Link
                key={p.id}
                href={withBack(`/social-accounts/${p.socialAccountId}?postId=${p.id}`, event.id)}
                className="relative aspect-square overflow-hidden rounded-md border bg-muted hover:ring-2 hover:ring-primary"
                title={`Open ${p.postType}`}
              >
                {p.image ? (
                  <img src={withImageSize(p.image, 160)} alt="" loading="lazy" className="h-full w-full object-cover" />
                ) : (
                  <ImageIcon className="absolute inset-0 m-auto h-5 w-5 text-muted-foreground/50" />
                )}
                {p.isDeleted && (
                  <span className="absolute bottom-0 inset-x-0 bg-black/60 text-white text-[10px] text-center">Deleted</span>
                )}
              </Link>
            ))}
          </div>
        </Section>
      )}

      <Section title="Details" collapsible>
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          <dt className="text-muted-foreground">Type</dt>
          <dd className="font-mono text-xs self-center break-all">{event.type}</dd>
          <dt className="text-muted-foreground">Created</dt>
          <dd>{stamp(event.createdAt)}</dd>
          <dt className="text-muted-foreground">Updated</dt>
          <dd>{stamp(event.updatedAt)}</dd>
          <dt className="text-muted-foreground flex items-center gap-1"><Eye className="h-3.5 w-3.5" /> Seen</dt>
          <dd>{stamp(event.seenAt)}</dd>
          <dt className="text-muted-foreground flex items-center gap-1"><CheckCheck className="h-3.5 w-3.5" /> Acknowledged</dt>
          <dd>{stamp(event.acknowledgedAt)}</dd>
          <dt className="text-muted-foreground flex items-center gap-1"><Bot className="h-3.5 w-3.5" /> AI seen</dt>
          <dd>{stamp(event.aiSeenAt)}</dd>
        </dl>
      </Section>

      <Section title={`Log (${event.log.length})`} collapsible>
        <ul className="space-y-2 text-xs font-mono">
          {event.log.map((entry, i) => (
            <li key={i}>
              <span className="text-muted-foreground">{new Date(entry.at).toLocaleString()}</span>{" "}
              <span className="font-semibold">{entry.action}</span>
              {entry.note && <span> — {entry.note}</span>}
              {entry.data != null && (
                <pre className="mt-0.5 whitespace-pre-wrap break-all text-muted-foreground">
                  {JSON.stringify(entry.data, null, 2)}
                </pre>
              )}
            </li>
          ))}
        </ul>
      </Section>
    </div>
  );
}

/** The human-readable part of an event's creation data, for the types that have one. */
function ChangeDetails({ type, data }: { type: string; data?: Record<string, unknown> }) {
  if (!data) return null;
  const str = (k: string) => (typeof data[k] === "string" ? (data[k] as string) : null);

  if (type === "social_bio_changed") {
    return (
      <Section title="Bio">
        <div className="grid gap-2 text-sm">
          <Quote label="Before" text={str("previousBio")} />
          <Quote label="After" text={str("newBio")} />
        </div>
      </Section>
    );
  }
  if (type === "social_profile_image_changed") {
    return (
      <Section title="Profile picture">
        <div className="flex gap-4">
          {(["previousImageUrl", "newImageUrl"] as const).map((k, i) => (
            <figure key={k} className="space-y-1">
              {str(k) ? (
                <img src={str(k)!} alt="" className="h-24 w-24 rounded-full object-cover border" />
              ) : (
                <div className="h-24 w-24 rounded-full border bg-muted" />
              )}
              <figcaption className="text-center text-xs text-muted-foreground">{i ? "After" : "Before"}</figcaption>
            </figure>
          ))}
        </div>
      </Section>
    );
  }
  if (type === "instagram_post_deleted" || type === "instagram_post_undeleted") {
    const caption = str("caption");
    return caption ? (
      <Section title="Caption">
        <Quote text={caption} />
      </Section>
    ) : null;
  }
  return null;
}

function Quote({ label, text }: { label?: string; text: string | null }) {
  return (
    <div>
      {label && <p className="text-xs text-muted-foreground mb-0.5">{label}</p>}
      <p className="whitespace-pre-wrap rounded-md border bg-muted/40 px-3 py-2 text-sm">
        {text || <span className="italic text-muted-foreground">empty</span>}
      </p>
    </div>
  );
}

const SECTION_TITLE = "text-xs font-semibold uppercase tracking-wide text-muted-foreground";

/** A titled block; `collapsible` ones start closed behind a toggle. */
function Section({ title, collapsible, children }: { title: string; collapsible?: boolean; children: React.ReactNode }) {
  if (!collapsible) {
    return (
      <section>
        <h3 className={cn(SECTION_TITLE, "mb-2")}>{title}</h3>
        {children}
      </section>
    );
  }
  return (
    <Collapsible asChild>
      <section className="group/section">
        <CollapsibleTrigger className={cn(SECTION_TITLE, "flex items-center gap-1 hover:text-foreground")}>
          <ChevronRight className="h-3.5 w-3.5 transition-transform group-data-[state=open]/section:rotate-90" />
          {title}
        </CollapsibleTrigger>
        <CollapsibleContent className="pt-2">{children}</CollapsibleContent>
      </section>
    </Collapsible>
  );
}

/** nextSteps is `<nextSteps><step>…</step></nextSteps>`; unknown shapes show as one raw step. */
function parseSteps(xml: string | null): string[] {
  if (!xml) return [];
  const steps = [...xml.matchAll(/<step>([\s\S]*?)<\/step>/g)].map((m) => m[1].trim());
  return steps.length ? steps : [xml];
}
