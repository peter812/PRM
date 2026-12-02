// Social Accounts → Posts: every tracked account's feed posts in one Instagram-style column, newest first.
import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useInfiniteQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { format, formatDistanceToNow } from "date-fns";
import { ChevronLeft, ChevronRight, Heart, Info, Loader2, MessageCircle } from "lucide-react";
import { Avatar, AvatarFallback, AvatarImage } from "@/components/ui/avatar";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Skeleton } from "@/components/ui/skeleton";
import { Button } from "@/components/ui/button";
import { PhotoFaces, postSlidesKey } from "@/components/photo-faces";
import { isVideoUrl, slideVideo } from "@/components/post-detail-dialog";
import { PostSummarySection } from "@/components/account-summary";
import { safeJsonParse } from "@/lib/utils";
import { postPosters } from "@/lib/instagram";
import { withImageSize } from "@shared/image-size";
import type { SocialAccountPost } from "@shared/schema";

/** GET /api/social-account-posts?withAccount=true row: a post plus its poster. */
type FeedPost = SocialAccountPost & { username: string; accountImageUrl: string | null };

const PAGE_SIZE = 10;
// Feed posts are stored as post, video or carousel; stories are left out.
const FEED_URL = `/api/social-account-posts?postType=post,video,carousel&withAccount=true&limit=${PAGE_SIZE}`;

export default function SocialPostsFeedPage() {
  const { data, isLoading, isError, fetchNextPage, hasNextPage, isFetchingNextPage } = useInfiniteQuery<FeedPost[]>({
    queryKey: [FEED_URL, "infinite"],
    initialPageParam: 0,
    queryFn: async ({ pageParam }) => {
      const res = await fetch(`${FEED_URL}&offset=${pageParam}`, { credentials: "include" });
      if (!res.ok) throw new Error(`${res.status}: ${await res.text()}`);
      return res.json();
    },
    getNextPageParam: (last, pages) => (last.length < PAGE_SIZE ? undefined : pages.length * PAGE_SIZE),
  });
  const posts = data?.pages.flat() ?? [];

  // The app's <main> clips overflow, so the page scrolls in its own container. Load the next page
  // as the bottom of the column comes within 800px of that container's bottom edge.
  const scroller = useRef<HTMLDivElement>(null);
  const sentinel = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const el = sentinel.current;
    if (!el || !hasNextPage || isFetchingNextPage) return;
    const io = new IntersectionObserver(([entry]) => entry.isIntersecting && fetchNextPage(), {
      root: scroller.current,
      rootMargin: "0px 0px 800px 0px",
    });
    io.observe(el);
    return () => io.disconnect();
  }, [hasNextPage, isFetchingNextPage, fetchNextPage, posts.length]);

  return (
    <div ref={scroller} className="h-full overflow-y-auto" data-testid="posts-feed-scroller">
    <div className="mx-auto w-full max-w-[470px] py-3 md:py-8 px-0 sm:px-4">
      <h1 className="px-4 sm:px-0 mb-4 text-2xl font-semibold">Posts</h1>

      {isLoading ? (
        <div className="space-y-6">
          {Array.from({ length: 2 }).map((_, i) => (
            <div key={i} className="sm:border sm:rounded-md overflow-hidden">
              <div className="flex items-center gap-3 p-3">
                <Skeleton className="h-8 w-8 rounded-full" />
                <Skeleton className="h-4 w-32" />
              </div>
              <Skeleton className="aspect-square w-full rounded-none" />
            </div>
          ))}
        </div>
      ) : isError ? (
        <p className="px-4 text-sm text-destructive">Couldn't load posts.</p>
      ) : posts.length === 0 ? (
        <p className="px-4 text-sm text-muted-foreground">No posts yet.</p>
      ) : (
        <div className="space-y-6">
          {posts.map((post) => (
            <PostCard key={post.id} post={post} />
          ))}
        </div>
      )}

      <div ref={sentinel} className="flex justify-center py-6">
        {isFetchingNextPage ? (
          <Loader2 className="h-5 w-5 animate-spin text-muted-foreground" />
        ) : hasNextPage ? (
          <Button variant="outline" size="sm" onClick={() => fetchNextPage()} data-testid="button-load-more-posts">
            Load more
          </Button>
        ) : (
          posts.length > 0 && <p className="text-xs text-muted-foreground">You're all caught up.</p>
        )}
      </div>
    </div>
    </div>
  );
}

/**
 * Instagram-style: the video plays (muted) while most of it is on screen and pauses once it
 * scrolls away. One the user paused stays paused until it leaves the screen and comes back.
 */
function useAutoplayInView(ref: React.RefObject<HTMLVideoElement>, src: string | null) {
  useEffect(() => {
    const video = ref.current;
    if (!video) return;
    const observer = new IntersectionObserver(
      ([entry]) => {
        if (entry.isIntersecting) video.play().catch(() => {});
        else video.pause();
      },
      { threshold: 0.6 },
    );
    observer.observe(video);
    return () => observer.disconnect();
  }, [ref, src]);
}

function PostCard({ post }: { post: FeedPost }) {
  const media = safeJsonParse<string[]>(post.content, []);
  const [index, setIndex] = useState(0);
  const [showFaces, setShowFaces] = useState(false);
  const [more, setMore] = useState(false);
  const current = media[Math.min(index, Math.max(media.length - 1, 0))];
  const currentVideo = slideVideo(post, Math.min(index, Math.max(media.length - 1, 0)));
  const currentIsVideo = Boolean(currentVideo);
  // A stored video's slide image is its cover frame; a slide that is itself the video file has none.
  const currentCover = current && !isVideoUrl(current) ? withImageSize(current, 1080) : undefined;
  const videoRef = useRef<HTMLVideoElement>(null);
  useAutoplayInView(videoRef, currentVideo);
  const when = post.postedAt ?? post.createdAt;
  const mentions = safeJsonParse<{ imageIndex: number; accounts: string[] }[]>(post.mentionedAccounts, []);
  const slideMentions = Array.isArray(mentions) ? mentions.find((m) => m?.imageIndex === index)?.accounts ?? [] : [];

  const touchX = useRef<number | null>(null);
  const mediaBox = useRef<HTMLDivElement>(null);
  const slideWrap = useRef<HTMLDivElement>(null);
  const hold = useHoldToExpand(mediaBox, currentIsVideo ? undefined : withImageSize(current, "max"));

  // Slide change: a copy of the old slide slides out one way while the new one slides in from the other.
  const [leaving, setLeaving] = useState<{ src: string; isVideo: boolean; rect: Rect; dir: 1 | -1; boxHeight: number } | null>(null);
  const go = (to: number) => {
    const box = mediaBox.current;
    const el = slideWrap.current?.querySelector("img, video");
    if (box && el && current && !leaving) {
      const b = box.getBoundingClientRect();
      const r = el.getBoundingClientRect();
      setLeaving({
        src: currentCover ?? "",
        isVideo: !currentCover,
        rect: { top: r.top - b.top, left: r.left - b.left, width: r.width, height: r.height },
        dir: to > index ? 1 : -1,
        boxHeight: b.height,
      });
    }
    setIndex(to);
    setShowFaces(false);
  };
  useLayoutEffect(() => {
    const box = mediaBox.current;
    if (!leaving || !box) return;
    const w = box.clientWidth;
    const opts = { duration: SLIDE_MS, easing: "cubic-bezier(0.25, 0.8, 0.25, 1)" };
    slideWrap.current?.animate([{ transform: `translateX(${leaving.dir * w}px)` }, { transform: "translateX(0)" }], opts);
    const out = box.querySelector<HTMLElement>("[data-leaving-slide]")?.animate(
      [{ transform: "translateX(0)" }, { transform: `translateX(${-leaving.dir * w}px)` }],
      opts,
    );
    // Ease the frame between slides of different shapes.
    const newHeight = box.getBoundingClientRect().height;
    if (Math.abs(newHeight - leaving.boxHeight) > 1) {
      box.animate([{ height: `${leaving.boxHeight}px` }, { height: `${newHeight}px` }], opts);
    }
    // Clear on finish, or after the duration in case the animation was cancelled.
    const done = () => setLeaving(null);
    if (!out) return done();
    out.onfinish = done;
    const fallback = window.setTimeout(done, SLIDE_MS + 150);
    return () => window.clearTimeout(fallback);
  }, [leaving]);

  // Preload the post's first PRELOAD_SLIDES photos when it loads, and the rest the first time
  // the user goes forward, so slides are ready before they slide in. Videos load when shown.
  const [preloadAll, setPreloadAll] = useState(false);
  const preloadCount = preloadAll ? media.length : PRELOAD_SLIDES;
  useEffect(() => {
    for (const url of media.slice(0, preloadCount)) {
      if (url && !isVideoUrl(url)) new Image().src = withImageSize(url, 1080) ?? url;
    }
  }, [preloadCount, post.content]);
  useEffect(() => {
    if (index > 0) setPreloadAll(true);
  }, [index]);

  return (
    <article className="sm:border sm:rounded-md overflow-hidden bg-background" data-testid={`feed-post-${post.id}`}>
      {/* Top strip: avatar + username, info on the right */}
      <div className="flex items-center gap-3 px-3 py-2.5">
        <Link href={`/social-accounts/${post.socialAccountId}`} className="flex min-w-0 items-center gap-3">
          <Avatar className="h-8 w-8">
            {post.accountImageUrl && <AvatarImage src={withImageSize(post.accountImageUrl, 64)} alt="" />}
            <AvatarFallback className="text-xs">{post.username.slice(0, 2).toUpperCase()}</AvatarFallback>
          </Avatar>
          <span className="truncate text-sm font-semibold hover:underline">{post.username}</span>
        </Link>
        <span className="text-sm text-muted-foreground shrink-0">• {formatDistanceToNow(new Date(when), { addSuffix: false })}</span>
        <Popover>
          <PopoverTrigger asChild>
            <button
              type="button"
              className="ml-auto rounded-full p-1 text-muted-foreground hover:text-foreground"
              aria-label="Post stats"
              data-testid={`button-post-info-${post.id}`}
            >
              <Info className="h-5 w-5" />
            </button>
          </PopoverTrigger>
          <PopoverContent align="end" className="w-64 p-3">
            <PostStats post={post} slides={media.length} />
          </PopoverContent>
        </Popover>
      </div>

      {/* Media: photo/video, faces toggle top-left, slide arrows */}
      <div
        ref={mediaBox}
        className="relative flex min-h-[300px] items-center justify-center overflow-hidden bg-black select-none [-webkit-touch-callout:none]"
        {...hold.handlers}
        onTouchStart={(e) => (touchX.current = e.touches[0].clientX)}
        onTouchEnd={(e) => {
          if (touchX.current === null) return;
          const dx = e.changedTouches[0].clientX - touchX.current;
          touchX.current = null;
          if (dx > 50 && index > 0) go(index - 1);
          else if (dx < -50 && index < media.length - 1) go(index + 1);
        }}
      >
        {leaving && (
          <div data-leaving-slide className="pointer-events-none absolute" style={leaving.rect} aria-hidden>
            {leaving.isVideo ? (
              <div className="h-full w-full bg-black" />
            ) : (
              <img src={leaving.src} alt="" draggable={false} className="block h-full w-full object-contain" />
            )}
          </div>
        )}
        {current ? (
          <div ref={slideWrap} className="relative flex h-fit w-fit max-w-full items-center justify-center">
            <PhotoFaces
              slidesKey={postSlidesKey(post.id)}
              slide={index}
              src={currentCover}
              imgClassName="max-w-full max-h-[585px] object-contain"
              mentions={slideMentions}
              show={showFaces}
              onShowChange={(on) => {
                // A video's faces are on its cover frame: showing them pauses it and draws the boxes on the poster.
                if (on) videoRef.current?.pause();
                setShowFaces(on);
              }}
            >
              {currentVideo ? (
                <video
                  ref={videoRef}
                  key={currentVideo}
                  src={currentVideo}
                  poster={currentCover}
                  controls
                  playsInline
                  muted
                  loop
                  preload="metadata"
                  className="block max-h-[585px] max-w-full"
                  data-testid={`video-feed-post-${post.id}`}
                />
              ) : (
                <img
                  src={withImageSize(current, 1080)}
                  alt={`Post by ${post.username}, slide ${index + 1}`}
                  loading="lazy"
                  draggable={false}
                  className="block max-h-[585px] max-w-full object-contain"
                />
              )}
            </PhotoFaces>
          </div>
        ) : (
          <p className="text-sm text-white/60">No media</p>
        )}

        {hold.overlay}
        {index > 0 && (
          <SlideArrow side="left" onClick={() => go(index - 1)} />
        )}
        {index < media.length - 1 && (
          <SlideArrow side="right" onClick={() => go(index + 1)} />
        )}
        {media.length > 1 && (
          <div className="absolute bottom-3 left-1/2 z-20 flex -translate-x-1/2 gap-1">
            {media.map((_, i) => (
              <span key={i} className={`h-1.5 w-1.5 rounded-full ${i === index ? "bg-white" : "bg-white/40"}`} />
            ))}
          </div>
        )}
      </div>

      {/* Lower content: likes, comments, more */}
      <div className="px-3 pt-2.5 pb-3 space-y-1.5">
        <div className="flex items-center gap-4">
          <span className="flex items-center gap-1.5 text-sm font-semibold" data-testid={`text-likes-${post.id}`}>
            <Heart className="h-6 w-6" />
            {post.likesHidden ? <span className="font-normal text-muted-foreground">hidden</span> : post.likeCount.toLocaleString()}
          </span>
          <span className="flex items-center gap-1.5 text-sm font-semibold" data-testid={`text-comments-${post.id}`}>
            <MessageCircle className="h-6 w-6 -scale-x-100" />
            {post.commentCount.toLocaleString()}
          </span>
        </div>

        {post.description && (
          <p className={`text-sm break-words ${more ? "whitespace-pre-wrap" : "line-clamp-1"}`}>
            <span className="font-semibold mr-1.5">{post.username}</span>
            {post.description}
          </p>
        )}

        <button
          type="button"
          className="text-sm text-muted-foreground hover:text-foreground"
          onClick={() => setMore((m) => !m)}
          aria-expanded={more}
          data-testid={`button-more-${post.id}`}
        >
          {more ? "less" : "more"}
        </button>

        {more && (
          <div className="pt-1">
            <PostSummarySection postId={post.id} initialSummary={post.aiSummary} currentImageIndex={index} />
          </div>
        )}
      </div>
    </article>
  );
}

const SLIDE_MS = 300;
const PRELOAD_SLIDES = 5;
const HOLD_MS = 300;
const EXPAND_MS = 250;

type Rect = { top: number; left: number; width: number; height: number };
const rectOf = (el: Element): Rect => {
  const r = el.getBoundingClientRect();
  return { top: r.top, left: r.left, width: r.width, height: r.height };
};

/**
 * Press and hold a photo to see it full screen: after HOLD_MS it grows from its place in the card to
 * fill the window, and shrinks back on release. Holds that start on a button, or that move (a scroll
 * or swipe), don't count. Videos are left alone so their controls keep working.
 */
function useHoldToExpand(box: React.RefObject<HTMLDivElement>, src: string | undefined) {
  const [shown, setShown] = useState<{ from: Rect; open: boolean } | null>(null);
  const timer = useRef<number>();
  const openTimer = useRef<number>();
  const closeTimer = useRef<number>();
  const start = useRef<{ x: number; y: number } | null>(null);
  const held = useRef(false);

  const cancel = () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
    start.current = null;
  };
  const release = () => {
    cancel();
    if (!held.current) return;
    held.current = false;
    // Shrink back to wherever the photo is now (the page may have scrolled), then unmount.
    const img = box.current?.querySelector("img");
    setShown((s) => s && { from: img ? rectOf(img) : s.from, open: false });
    closeTimer.current = window.setTimeout(() => setShown(null), EXPAND_MS);
  };

  // Release can happen anywhere once the overlay covers the card.
  useEffect(() => {
    if (!shown?.open) return;
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
    };
  }, [shown?.open]);
  useEffect(() => () => {
    window.clearTimeout(timer.current);
    window.clearTimeout(openTimer.current);
    window.clearTimeout(closeTimer.current);
  }, []);

  const handlers = {
    onPointerDown: (e: React.PointerEvent) => {
      if (!src || e.button !== 0 || (e.target as Element).closest("button, a, [data-testid=panel-faces]")) return;
      start.current = { x: e.clientX, y: e.clientY };
      timer.current = window.setTimeout(() => {
        const img = box.current?.querySelector("img");
        if (!img) return;
        held.current = true;
        setShown({ from: rectOf(img), open: false });
        // Once the overlay has painted at the photo's rect, transition it to the full window.
        openTimer.current = window.setTimeout(() => setShown((s) => s && { ...s, open: true }), 20);
      }, HOLD_MS);
    },
    onPointerMove: (e: React.PointerEvent) => {
      if (start.current && Math.hypot(e.clientX - start.current.x, e.clientY - start.current.y) > 10) cancel();
    },
    onPointerUp: release,
    onPointerLeave: () => !held.current && cancel(),
    onPointerCancel: release,
    // Swallow the click (face boxes) and the long-press menu that end a hold.
    onClickCapture: (e: React.MouseEvent) => {
      if (shown) e.stopPropagation();
    },
    onContextMenu: (e: React.MouseEvent) => {
      if (src) e.preventDefault();
    },
  };

  const overlay =
    shown && src
      ? createPortal(
          <div className="fixed inset-0 z-[100] select-none" data-testid="fullscreen-image">
            <div
              className="absolute inset-0 bg-black transition-opacity ease-out"
              style={{ opacity: shown.open ? 0.95 : 0, transitionDuration: `${EXPAND_MS}ms` }}
            />
            <img
              src={src}
              alt=""
              draggable={false}
              className="absolute object-contain transition-all ease-out"
              style={{
                transitionDuration: `${EXPAND_MS}ms`,
                ...(shown.open ? { top: 0, left: 0, width: "100vw", height: "100dvh" } : shown.from),
              }}
            />
          </div>,
          document.body,
        )
      : null;

  return { handlers, overlay };
}

function SlideArrow({ side, onClick }: { side: "left" | "right"; onClick: () => void }) {
  const Icon = side === "left" ? ChevronLeft : ChevronRight;
  return (
    <button
      type="button"
      onClick={onClick}
      className={`absolute top-1/2 z-20 flex h-7 w-7 -translate-y-1/2 items-center justify-center rounded-full bg-white/80 text-black shadow hover:bg-white ${side === "left" ? "left-3" : "right-3"}`}
      aria-label={side === "left" ? "Previous slide" : "Next slide"}
    >
      <Icon className="h-4 w-4" />
    </button>
  );
}

function PostStats({ post, slides }: { post: FeedPost; slides: number }) {
  const posters = postPosters(post).filter((p) => !p.primary);
  const rows: [string, string][] = [
    ["Posted", post.postedAt ? format(new Date(post.postedAt), "PPp") : "Unknown"],
    ["Type", post.postType],
    ["Slides", String(slides)],
    ["Likes", post.likesHidden ? "Hidden by poster" : post.likeCount.toLocaleString()],
    ["Comments", post.commentCount.toLocaleString()],
  ];
  if (posters.length) rows.push(["With", posters.map((p) => `@${p.username}`).join(", ")]);
  if (post.videoTranscript) rows.push(["Transcript", "Yes"]);
  rows.push(["Imported", format(new Date(post.createdAt), "PPp")]);
  return (
    <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1 text-xs" data-testid="post-stats">
      {rows.map(([k, v]) => (
        <div key={k} className="contents">
          <dt className="text-muted-foreground">{k}</dt>
          <dd className="break-words">{v}</dd>
        </div>
      ))}
    </dl>
  );
}
