import { formatPersonName, personInitials } from "@shared/person-name";
import { useState, useRef, useEffect, useLayoutEffect } from "react";
import { Search as SearchIcon, Sparkles, Calendar, FileText, AtSign, BookOpen, MessageSquare, StickyNote, ChevronDown, LayoutGrid, History, X, Loader2 } from "lucide-react";
import { useQuery } from "@tanstack/react-query";
import { Input } from "@/components/ui/input";
import { Card } from "@/components/ui/card";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { useLocation } from "wouter";
import { getInitials } from "@/lib/utils";
import type { Person, Group, Interaction, Note, SocialAccountWithCurrentProfile, DailyNote, AiChat, MegaSearchResult, UuidLookupResult } from "@shared/schema";
import type { InstagramNoteHit } from "@shared/search";
import { withImageSize } from "@shared/image-size";
import {
  type SearchCategory,
  type SearchPreferences,
  loadPreferences,
  CATEGORY_LABELS,
  CATEGORY_ICONS,
} from "@/lib/search-preferences";
import {
  type SearchHistoryItem,
  loadSearchHistory,
  addToSearchHistory,
  removeFromSearchHistory,
  clearSearchHistory,
} from "@/lib/search-history";

function HistoryChip() {
  return (
    <Badge
      variant="secondary"
      className="text-[10px] px-1.5 py-0 h-4 font-normal text-muted-foreground bg-muted/80 border shrink-0"
    >
      history
    </Badge>
  );
}

interface SearchSelectionPayload {
  id: string | number;
  category: SearchCategory;
  title: string;
  subtitle?: string;
  url: string;
  imageUrl?: string | null;
}

interface SearchResultRowProps {
  title: string;
  inHistory: boolean;
  testId: string;
  subtitle?: string | null;
  badges?: string[];
  leading: React.ReactNode;
  boldTitle?: boolean;
  onClick: () => void;
}

function SearchResultRow({
  title,
  inHistory,
  testId,
  subtitle,
  badges,
  leading,
  boldTitle = true,
  onClick,
}: SearchResultRowProps) {
  return (
    <button
      onClick={onClick}
      className="w-full px-3 py-2 hover-elevate active-elevate-2 text-left"
      data-testid={testId}
    >
      <div className="flex items-center gap-3">
        {leading}
        <div className="flex-1 min-w-0">
          <div className="flex items-center gap-1.5">
            <span className={`${boldTitle ? "font-medium " : ""}text-sm truncate`}>
              {title}
            </span>
            {inHistory && <HistoryChip />}
          </div>
          {subtitle && (
            <div className="text-xs text-muted-foreground truncate">{subtitle}</div>
          )}
          {badges && badges.length > 0 && (
            <div className="flex gap-1 mt-1">
              {badges.slice(0, 2).map((t, idx) => (
                <Badge key={idx} variant="secondary" className="text-xs">
                  {t}
                </Badge>
              ))}
            </div>
          )}
        </div>
      </div>
    </button>
  );
}

function MutedIconCircle({ icon: Icon }: { icon: React.ComponentType<{ className?: string }> }) {
  return (
    <div className="w-8 h-8 rounded-full bg-muted flex items-center justify-center">
      <Icon className="h-4 w-4 text-muted-foreground" />
    </div>
  );
}

interface CategoryRendererConfig<T extends { id: any } = any> {
  getItems: (results: MegaSearchResult | undefined) => T[] | undefined;
  getTitle: (item: T) => string;
  mapRow: (
    item: T,
    title: string,
  ) => {
    testId: string;
    subtitle?: string | null;
    badges?: string[];
    leading: React.ReactNode;
    boldTitle?: boolean;
    getSelection: () => SearchSelectionPayload | null;
  };
}

const CATEGORY_RENDERERS: Partial<Record<SearchCategory, CategoryRendererConfig>> = {
  people: {
    getItems: (results) => results?.people,
    getTitle: (p: Person) => formatPersonName(p),
    mapRow: (person: Person, fullName) => ({
      testId: `result-person-${person.id}`,
      subtitle: [person.company, person.title].filter(Boolean).join(" • "),
      leading: (
        <Avatar className="w-8 h-8">
          {person.imageUrl && <AvatarImage src={person.imageUrl} alt={fullName} />}
          <AvatarFallback className="text-xs">{personInitials(person)}</AvatarFallback>
        </Avatar>
      ),
      getSelection: () => ({
        id: person.id,
        category: "people",
        title: fullName,
        subtitle: [person.company, person.title].filter(Boolean).join(" • "),
        url: `/person/${person.id}`,
        imageUrl: person.imageUrl,
      }),
    }),
  },
  groups: {
    getItems: (results) => results?.groups,
    getTitle: (g: Group) => g.name,
    mapRow: (group: Group, groupName) => ({
      testId: `result-group-${group.id}`,
      badges: group.type ?? undefined,
      leading: (
        <Avatar className="w-8 h-8">
          {group.imageUrl && <AvatarImage src={group.imageUrl} alt={groupName} />}
          <AvatarFallback className="text-xs" style={{ backgroundColor: group.color }}>
            {getInitials(groupName)}
          </AvatarFallback>
        </Avatar>
      ),
      getSelection: () => ({
        id: group.id,
        category: "groups",
        title: groupName,
        url: `/group/${group.id}`,
        imageUrl: group.imageUrl,
      }),
    }),
  },
  interactions: {
    getItems: (results) => results?.interactions,
    getTitle: (i: Interaction) => i.title || "Interaction",
    mapRow: (interaction: Interaction, title) => ({
      testId: `result-interaction-${interaction.id}`,
      subtitle: interaction.description,
      leading: <MutedIconCircle icon={Calendar} />,
      getSelection: () =>
        interaction.peopleIds && interaction.peopleIds.length > 0
          ? {
              id: interaction.id,
              category: "interactions",
              title,
              subtitle: interaction.description || undefined,
              url: `/person/${interaction.peopleIds[0]}`,
            }
          : null,
    }),
  },
  notes: {
    getItems: (results) => results?.notes,
    getTitle: (n: Note) => n.content,
    mapRow: (note: Note, title) => ({
      testId: `result-note-${note.id}`,
      boldTitle: false,
      leading: <MutedIconCircle icon={FileText} />,
      getSelection: () => ({
        id: note.id,
        category: "notes",
        title,
        url: `/person/${note.personId}`,
      }),
    }),
  },
  socialProfiles: {
    getItems: (results) => results?.socialProfiles,
    getTitle: (a: SocialAccountWithCurrentProfile) => `@${a.username}`,
    mapRow: (account: SocialAccountWithCurrentProfile, title) => ({
      testId: `result-social-${account.id}`,
      subtitle: account.currentProfile?.accountUrl,
      leading: <MutedIconCircle icon={AtSign} />,
      getSelection: () => ({
        id: account.id,
        category: "socialProfiles",
        title,
        subtitle: account.currentProfile?.accountUrl || undefined,
        url: `/social-accounts/${account.id}`,
      }),
    }),
  },
  instagramNotes: {
    getItems: (results) => results?.instagramNotes,
    getTitle: (n: InstagramNoteHit) => n.text || (n.song ? `♪ ${n.song.title} — ${n.song.artist}` : "Note"),
    mapRow: (note: InstagramNoteHit, title) => ({
      testId: `result-instagram-note-${note.id}`,
      boldTitle: false,
      subtitle: [`@${note.username}`, note.text && note.song ? `♪ ${note.song.title}` : null].filter(Boolean).join(" · "),
      leading: note.imageUrl ? (
        <Avatar className="w-8 h-8">
          <AvatarImage src={withImageSize(note.imageUrl, 64)} alt={note.username} />
          <AvatarFallback className="text-xs">{note.username.slice(0, 2).toUpperCase()}</AvatarFallback>
        </Avatar>
      ) : <MutedIconCircle icon={StickyNote} />,
      getSelection: () => ({
        id: note.id,
        category: "instagramNotes",
        title,
        subtitle: `@${note.username}`,
        url: `/social-accounts/${note.accountId}/notes`,
        imageUrl: note.imageUrl,
      }),
    }),
  },
  dailyNotes: {
    getItems: (results) => results?.dailyNotes,
    getTitle: (d: DailyNote) => d.userTitle || d.date,
    mapRow: (dailyNote: DailyNote, title) => ({
      testId: `result-daily-note-${dailyNote.id}`,
      subtitle: dailyNote.body,
      leading: <MutedIconCircle icon={BookOpen} />,
      getSelection: () => ({
        id: dailyNote.id,
        category: "dailyNotes",
        title,
        subtitle: dailyNote.body || undefined,
        url: `/daily-notes/${dailyNote.id}`,
      }),
    }),
  },
  chats: {
    getItems: (results) => results?.chats,
    getTitle: (c: AiChat) => c.title,
    mapRow: (chat: AiChat, title) => ({
      testId: `result-chat-${chat.id}`,
      leading: <MutedIconCircle icon={MessageSquare} />,
      getSelection: () => ({
        id: chat.id,
        category: "chats",
        title,
        url: `/ai-chat-demo/${chat.id}`,
      }),
    }),
  },
};

type SearchTypeFilter = 'all' | SearchCategory;

interface GlobalSearchProps {
  /** Fires when the search gains/loses focus, so the header can give it the full row on mobile. */
  onActiveChange?: (active: boolean) => void;
}

export function GlobalSearch({ onActiveChange }: GlobalSearchProps = {}) {
  const [searchQuery, setSearchQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 250);
    return () => clearTimeout(timer);
  }, [searchQuery]);
  const [isOpen, setIsOpen] = useState(false);
  const [preferences, setPreferences] = useState<SearchPreferences>(loadPreferences);
  const [history, setHistory] = useState<SearchHistoryItem[]>(loadSearchHistory);
  const [isSuperSearchActive, setIsSuperSearchActive] = useState(false);
  const [typeFilter, setTypeFilter] = useState<SearchTypeFilter>('all');
  const [leadingWidth, setLeadingWidth] = useState(0);
  // True while the user is engaged with search; the type filter only shows then (or when narrowed).
  const [isActive, setIsActive] = useState(false);
  const showTypeFilter = isActive || typeFilter !== 'all';
  const [, setLocation] = useLocation();
  const containerRef = useRef<HTMLDivElement>(null);
  const leadingRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    onActiveChange?.(isActive);
  }, [isActive, onActiveChange]);

  const deactivate = () => {
    setIsOpen(false);
    setIsActive(false);
    inputRef.current?.blur();
  };

  // Keep the input's left padding in sync with the width of the type dropdown + search icon.
  useLayoutEffect(() => {
    const el = leadingRef.current;
    if (!el) return;
    const update = () => setLeadingWidth(el.getBoundingClientRect().width);
    update();
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  // A leading "@" searches social handles only, regardless of the type dropdown.
  const isHandleQuery = searchQuery.trim().startsWith('@');
  const onlyCategory: SearchCategory | null = isHandleQuery ? 'socialProfiles' : typeFilter === 'all' ? null : typeFilter;

  // An explicit type selection overrides the per-category preferences; "all" respects them.
  const effectiveEnabled: Record<SearchCategory, boolean> = onlyCategory === null
    ? preferences.enabled
    : (Object.fromEntries(
        preferences.order.map((category) => [category, category === onlyCategory])
      ) as Record<SearchCategory, boolean>);

  const TypeFilterIcon = typeFilter === 'all' ? LayoutGrid : CATEGORY_ICONS[typeFilter];
  const typeFilterLabel = typeFilter === 'all' ? 'All' : CATEGORY_LABELS[typeFilter];

  // UUID detection regex
  const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
  const isUuidQuery = UUID_REGEX.test(searchQuery.trim());

  const queryParams = new URLSearchParams();
  queryParams.set('q', debouncedQuery);
  Object.entries(effectiveEnabled).forEach(([key, value]) => {
    const paramName = key === 'people' ? 'includePeople' :
      key === 'groups' ? 'includeGroups' :
        key === 'interactions' ? 'includeInteractions' :
          key === 'notes' ? 'includeNotes' :
          key === 'instagramNotes' ? 'includeInstagramNotes' :
            key === 'dailyNotes' ? 'includeDailyNotes' :
              key === 'chats' ? 'includeChats' :
                'includeSocialProfiles';
    queryParams.set(paramName, value.toString());
  });

  const isDebouncing = searchQuery.trim().length > 0 && searchQuery.trim() !== debouncedQuery && !isUuidQuery;

  const { data: results, isFetching: isFetchingSearch } = useQuery<MegaSearchResult>({
    queryKey: debouncedQuery.length > 0 && !isUuidQuery ? [`/api/mega-search?${queryParams.toString()}`] : ["/api/mega-search"],
    enabled: debouncedQuery.length > 0 && !isUuidQuery,
  });

  // UUID lookup query
  const { data: uuidResult, isFetching: isFetchingUuid } = useQuery<UuidLookupResult>({
    queryKey: [`/api/uuid-lookup/${searchQuery.trim()}`],
    enabled: isUuidQuery,
  });

  // Only check vector status once the user engages with search, not on page load.
  const [hasEngaged, setHasEngaged] = useState(false);
  const { data: vectorStatus } = useQuery<{ enabled: boolean; collectionReady: boolean }>({
    queryKey: ["/api/vector/universal/status"],
    enabled: hasEngaged,
  });

  const isSuperSearchReady = !!(vectorStatus?.enabled && vectorStatus?.collectionReady);

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      const target = event.target as Element;
      if (containerRef.current?.contains(target)) return;
      // The type filter menu is portaled out of the container; clicking it isn't "outside".
      if (target.closest?.("[data-radix-popper-content-wrapper]")) return;
      setIsOpen(false);
      setIsActive(false);
    };

    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  useEffect(() => {
    if (searchQuery.length > 0) {
      setIsOpen(true);
    } else {
      setIsOpen(false);
    }
  }, [searchQuery]);

  useEffect(() => {
    const handlePreferencesChanged = () => {
      setPreferences(loadPreferences());
    };
    const handleHistoryChanged = () => {
      setHistory(loadSearchHistory());
    };
    window.addEventListener('searchPreferencesChanged', handlePreferencesChanged);
    window.addEventListener('searchHistoryChanged', handleHistoryChanged);
    return () => {
      window.removeEventListener('searchPreferencesChanged', handlePreferencesChanged);
      window.removeEventListener('searchHistoryChanged', handleHistoryChanged);
    };
  }, []);

  const handleNavigate = (path: string) => {
    setLocation(path);
    setSearchQuery("");
    setIsOpen(false);
    setIsSuperSearchActive(false);
    deactivate();
  };

  const handleSelect = (item: {
    id: string | number;
    category: SearchCategory;
    title: string;
    subtitle?: string;
    url: string;
    imageUrl?: string | null;
  }) => {
    addToSearchHistory({
      id: `${item.category}:${item.id}`,
      category: item.category,
      title: item.title,
      subtitle: item.subtitle,
      url: item.url,
      imageUrl: item.imageUrl,
    });
    handleNavigate(item.url);
  };

  const isHistoryMatch = (category: SearchCategory, id: string | number, title: string) => {
    const normTitle = title.trim().toLowerCase();
    const targetId = `${category}:${id}`;
    return history.some(
      (h) => h.id === targetId || (normTitle && h.title.trim().toLowerCase() === normTitle)
    );
  };

  const sortWithHistory = <T extends { id: any }>(
    category: SearchCategory,
    items: T[] | undefined,
    getTitle: (item: T) => string
  ) => {
    if (!items || items.length === 0) return [];
    const mapped = items.map((item) => {
      const title = getTitle(item);
      return {
        item,
        title,
        inHistory: isHistoryMatch(category, item.id, title),
      };
    });
    mapped.sort((a, b) => (b.inHistory ? 1 : 0) - (a.inHistory ? 1 : 0));
    return mapped.slice(0, 4);
  };

  const totalResults =
    (results?.people?.length || 0) +
    (results?.groups?.length || 0) +
    (results?.interactions?.length || 0) +
    (results?.notes?.length || 0) +
    (results?.socialProfiles?.length || 0) +
    (results?.instagramNotes?.length || 0) +
    (results?.dailyNotes?.length || 0) +
    (results?.chats?.length || 0);

  const renderCategory = (category: SearchCategory) => {
    if (!effectiveEnabled[category]) return null;

    const renderer = CATEGORY_RENDERERS[category];
    if (!renderer) return null;

    const rawItems = renderer.getItems(results);
    const entries = sortWithHistory(category, rawItems, renderer.getTitle);
    if (entries.length === 0) return null;

    const Icon = CATEGORY_ICONS[category];
    const label = CATEGORY_LABELS[category];

    return (
      <div key={category}>
        <div
          className={`px-3 py-2 text-xs font-medium text-muted-foreground flex items-center gap-2 border-t${
            category === 'people' ? ' first:border-t-0' : ''
          }`}
        >
          <Icon className="h-3 w-3" />
          {label}
        </div>
        {entries.map(({ item, title, inHistory }) => {
          const row = renderer.mapRow(item, title);
          return (
            <SearchResultRow
              key={item.id}
              title={title}
              inHistory={inHistory}
              testId={row.testId}
              subtitle={row.subtitle}
              badges={row.badges}
              leading={row.leading}
              boldTitle={row.boldTitle}
              onClick={() => {
                const selection = row.getSelection();
                if (selection) handleSelect(selection);
              }}
            />
          );
        })}
      </div>
    );
  };

  return (
    <div className="relative flex-1 max-w-2xl" ref={containerRef}>
      <div className="relative flex items-center">
        <div
          ref={leadingRef}
          className="absolute left-1 top-1/2 -translate-y-1/2 flex items-center gap-1"
        >
          {showTypeFilter && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button
                variant="ghost"
                size="sm"
                className="h-7 px-2 gap-1 text-xs font-medium text-muted-foreground hover:text-foreground"
                data-testid="btn-search-type-filter"
                aria-label={`Search type: ${typeFilterLabel}`}
              >
                <TypeFilterIcon className="h-3.5 w-3.5" />
                <span>{typeFilterLabel}</span>
                <ChevronDown className="h-3 w-3 opacity-60" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="start" className="min-w-[10rem]">
              <DropdownMenuRadioGroup
                value={typeFilter}
                onValueChange={(value) => setTypeFilter(value as SearchTypeFilter)}
              >
                <DropdownMenuRadioItem value="all" data-testid="search-type-all">
                  <LayoutGrid className="h-3.5 w-3.5 mr-2 text-muted-foreground" />
                  All
                </DropdownMenuRadioItem>
                {preferences.order.map((category) => {
                  const Icon = CATEGORY_ICONS[category];
                  return (
                    <DropdownMenuRadioItem
                      key={category}
                      value={category}
                      data-testid={`search-type-${category}`}
                    >
                      <Icon className="h-3.5 w-3.5 mr-2 text-muted-foreground" />
                      {CATEGORY_LABELS[category]}
                    </DropdownMenuRadioItem>
                  );
                })}
              </DropdownMenuRadioGroup>
            </DropdownMenuContent>
          </DropdownMenu>
          )}
          <SearchIcon className="h-4 w-4 text-muted-foreground pointer-events-none" />
        </div>
        <Input
          ref={inputRef}
          type="search"
          placeholder={isSuperSearchActive ? "Super Search..." : "Search..."}
          style={{ paddingLeft: leadingWidth ? leadingWidth + 12 : undefined }}
          className={`pl-9 transition-all duration-300 ${isSuperSearchReady ? (isActive ? "pr-28 md:pr-20" : "pr-20") : (isActive ? "pr-16 md:pr-10" : "pr-10")} ${
            isSuperSearchActive
              ? "border-red-500 focus-visible:ring-red-500 shadow-[0_0_10px_2px_rgba(239,68,68,0.3)] focus:shadow-[0_0_12px_3px_rgba(239,68,68,0.5)] dark:border-red-500/80 dark:focus-visible:ring-red-500 dark:shadow-[0_0_12px_rgba(239,68,68,0.4)]"
              : ""
          }`}
          value={searchQuery}
          onChange={(e) => setSearchQuery(e.target.value)}
          onFocus={() => {
            setHasEngaged(true);
            setIsActive(true);
            if (searchQuery.length > 0 || history.length > 0) {
              setIsOpen(true);
            }
          }}
          onClick={() => {
            if (searchQuery.length > 0 || history.length > 0) {
              setIsOpen(true);
            }
          }}
          onKeyDown={(e) => {
            if (e.key === "Escape") {
              deactivate();
            } else if (e.key === "Enter" && searchQuery.trim()) {
              // Enter opens the full search page; ✨ adds semantic hits there.
              const ai = isSuperSearchActive && isSuperSearchReady ? "&ai=1" : "";
              setIsOpen(false);
              setIsSuperSearchActive(false);
              setLocation(`/search?q=${encodeURIComponent(searchQuery.trim())}${ai}`);
            }
          }}
          data-testid="input-global-search"
        />
        <div className="absolute right-1 top-1/2 -translate-y-1/2 flex items-center gap-0.5">
          {isSuperSearchReady && (
            <Tooltip>
              <TooltipTrigger asChild>
                <Button
                  variant="ghost"
                  size="icon"
                  className={`h-7 w-7 transition-colors ${
                    isSuperSearchActive
                      ? "text-red-500 hover:text-red-600 hover:bg-red-50 dark:hover:bg-red-950/50 bg-red-50 dark:bg-red-950/30"
                      : "text-blue-500 hover:text-blue-600 hover:bg-blue-50 dark:hover:bg-blue-950"
                  }`}
                  onClick={() => {
                    setIsSuperSearchActive(!isSuperSearchActive);
                  }}
                  data-testid="btn-super-search"
                >
                  <Sparkles className="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>
                  {isSuperSearchActive
                    ? "Disable Super Search (AI-powered)"
                    : "Super Search — AI-powered semantic search"}
                </p>
              </TooltipContent>
            </Tooltip>
          )}
          {isActive && (
            <Button
              variant="ghost"
              size="icon"
              className="h-7 w-7 md:hidden"
              onClick={() => {
                setSearchQuery("");
                deactivate();
              }}
              aria-label="Close search"
              data-testid="btn-close-search"
            >
              <X className="h-4 w-4" />
            </Button>
          )}
        </div>
      </div>

      {isOpen && (searchQuery.trim().length > 0 || history.length > 0) && (
        <Card className="absolute top-full mt-1 w-full max-h-[70vh] md:max-h-96 overflow-auto z-50" data-testid="card-search-results">
          {searchQuery.trim().length === 0 ? (
            <div className="py-1">
              <div className="px-3 py-1.5 text-xs font-medium text-muted-foreground flex items-center justify-between border-b">
                <span className="flex items-center gap-1.5">
                  <History className="h-3.5 w-3.5" />
                  Recent History
                </span>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    clearSearchHistory();
                  }}
                  className="text-[11px] text-muted-foreground hover:text-foreground transition-colors px-1 py-0.5 rounded hover:bg-muted"
                  data-testid="btn-clear-search-history"
                >
                  Clear all
                </button>
              </div>
              <div className="max-h-80 overflow-y-auto">
                {history.map((item) => {
                  const Icon = CATEGORY_ICONS[item.category] || History;
                  return (
                    <div
                      key={item.id}
                      className="group flex items-center justify-between px-3 py-2 hover-elevate active-elevate-2 cursor-pointer text-left"
                      onClick={() => {
                        addToSearchHistory({
                          id: item.id,
                          category: item.category,
                          title: item.title,
                          subtitle: item.subtitle,
                          url: item.url,
                          imageUrl: item.imageUrl,
                        });
                        handleNavigate(item.url);
                      }}
                      data-testid={`history-item-${item.id}`}
                    >
                      <div className="flex items-center gap-3 min-w-0 flex-1">
                        {item.imageUrl ? (
                          <Avatar className="w-8 h-8 shrink-0">
                            <AvatarImage src={item.imageUrl} alt={item.title} />
                            <AvatarFallback className="text-xs">{getInitials(item.title)}</AvatarFallback>
                          </Avatar>
                        ) : (
                          <div className="w-8 h-8 rounded-full bg-muted flex items-center justify-center shrink-0">
                            <Icon className="h-4 w-4 text-muted-foreground" />
                          </div>
                        )}
                        <div className="flex-1 min-w-0">
                          <div className="flex items-center gap-1.5">
                            <span className="font-medium text-sm truncate">{item.title}</span>
                            <span className="text-[10px] px-1.5 py-0.5 rounded bg-muted text-muted-foreground shrink-0">
                              {CATEGORY_LABELS[item.category] || item.category}
                            </span>
                          </div>
                          {item.subtitle && (
                            <div className="text-xs text-muted-foreground truncate">{item.subtitle}</div>
                          )}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="h-6 w-6 opacity-0 group-hover:opacity-100 text-muted-foreground hover:text-foreground shrink-0 ml-2"
                        onClick={(e) => {
                          e.stopPropagation();
                          removeFromSearchHistory(item.id);
                        }}
                        title="Remove from history"
                        data-testid={`btn-remove-history-${item.id}`}
                      >
                        <X className="h-3.5 w-3.5" />
                      </Button>
                    </div>
                  );
                })}
              </div>
            </div>
          ) : isUuidQuery ? (
            isFetchingUuid && !uuidResult ? (
              <div className="p-4 text-center text-sm text-muted-foreground flex items-center justify-center gap-2">
                <Loader2 className="h-4 w-4 animate-spin" />
                Searching...
              </div>
            ) : uuidResult ? (
              <div className="py-2">
                <div className="px-3 py-2 text-xs font-medium text-muted-foreground flex items-center gap-2">
                  <SearchIcon className="h-3 w-3" />
                  UUID Match
                </div>
                <button
                  onClick={() => {
                    const itemCat: SearchCategory = uuidResult.type === 'person' ? 'people' : uuidResult.type === 'social_account' ? 'socialProfiles' : 'people';
                    handleSelect({
                      id: uuidResult.id,
                      category: itemCat,
                      title: uuidResult.id,
                      subtitle: uuidResult.type.replace('_', ' '),
                      url: uuidResult.route,
                    });
                  }}
                  className="w-full px-3 py-2 hover-elevate active-elevate-2 text-left"
                  data-testid="result-uuid-match"
                >
                  <div className="flex items-center gap-3">
                    <div className="w-8 h-8 rounded-full bg-muted flex items-center justify-center">
                      <SearchIcon className="h-4 w-4 text-muted-foreground" />
                    </div>
                    <div className="flex-1 min-w-0">
                      <div className="font-medium text-sm truncate">
                        {uuidResult.type === 'person' ? 'Person' : uuidResult.type === 'social_account' ? 'Social Account' : 'Image'}
                      </div>
                      <div className="text-xs text-muted-foreground truncate">
                        {uuidResult.id}
                      </div>
                    </div>
                    <Badge variant="secondary" className="text-xs">
                      {uuidResult.type.replace('_', ' ')}
                    </Badge>
                  </div>
                </button>
              </div>
            ) : (
              <div className="p-4 text-center text-sm text-muted-foreground">
                No match found for this UUID
              </div>
            )
          ) : isDebouncing || (isFetchingSearch && !results) ? (
            <div className="p-4 text-center text-sm text-muted-foreground flex items-center justify-center gap-2">
              <Loader2 className="h-4 w-4 animate-spin" />
              Searching...
            </div>
          ) : totalResults === 0 ? (
            <div className="p-4 text-center text-sm text-muted-foreground">
              No results found
            </div>
          ) : (
            <div className="py-2">
              {preferences.order.map(category => renderCategory(category))}
            </div>
          )}
        </Card>
      )}
    </div>
  );
}
