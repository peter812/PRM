import { useEffect, useRef, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { ChevronDown, ChevronLeft, ChevronRight, Heart, MessageCircle, Edit2, Trash2, Loader2, ScanText } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Badge } from "@/components/ui/badge";
import { LikesHiddenBadge } from "@/components/likes-hidden-badge";
import { Avatar, AvatarImage, AvatarFallback } from "@/components/ui/avatar";
import { Separator } from "@/components/ui/separator";
import { ScrollArea } from "@/components/ui/scroll-area";
import { formatDistanceToNow } from "date-fns";
import type { SocialAccountPost, SocialPostCommentWithAccount } from "@shared/schema";
import { safeJsonParse } from "@/lib/utils";
import { instagramProfileUrl, postPosters } from "@/lib/instagram";
import { withImageSize } from "@shared/image-size";
import { Link } from "wouter";
import { PostSummarySection } from "@/components/account-summary";
import { PhotoFaces, postSlidesKey, type PostSlide } from "@/components/photo-faces";
import { isOcrData } from "@/components/ocr-run-dialog";
import { VideoTranscript } from "@/components/video-transcript";
import { SeenBy } from "@/components/stories-tab";
import { useSlideTransition } from "@/hooks/use-slide-transition";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";

interface MentionEntry {
  imageIndex: number;
  accounts: string[];
}

function getMentionsForImage(raw: string | null | undefined, imageIndex: number): string[] {
  if (!raw) return [];
  const parsed = safeJsonParse<MentionEntry[]>(raw, []);
  if (Array.isArray(parsed) && parsed.length > 0 && typeof parsed[0] === "object" && "imageIndex" in parsed[0]) {
    const entry = parsed.find(e => e.imageIndex === imageIndex);
    return entry?.accounts ?? [];
  }
  return [];
}

export function isVideoUrl(url: string | null | undefined): boolean {
  if (!url) return false;
  const cleanUrl = url.split("?")[0].toLowerCase();
  return (
    cleanUrl.endsWith(".mp4") ||
    cleanUrl.endsWith(".webm") ||
    cleanUrl.endsWith(".mov") ||
    url.startsWith("/api/prm-s3/media/")
  );
}

/** The video stored for a post, per slide: metadata.videoUrls, or videoUrl (the first slide's) on an older post. */
function storedVideos(metadata: unknown): (string | null | undefined)[] {
  const m = (metadata ?? {}) as { videoUrls?: unknown; videoUrl?: unknown };
  if (Array.isArray(m.videoUrls)) return m.videoUrls as (string | null)[];
  return typeof m.videoUrl === "string" ? [m.videoUrl] : [];
}

/**
 * The video to play for slide `i` of a post, or null for a photo: the slide itself when it is a
 * video, else the mp4 stored for it. The slide's own image is then the video's cover frame.
 */
export function slideVideo(post: Pick<SocialAccountPost, "content" | "metadata">, i: number): string | null {
  const slide = safeJsonParse<string[]>(post.content, [])[i];
  if (isVideoUrl(slide)) return slide;
  return storedVideos(post.metadata)[i] || null;
}

/** Whether any slide of a post plays as a video (for a ▶ badge on its thumbnail). */
export function postHasVideo(post: Pick<SocialAccountPost, "content" | "metadata" | "postType">): boolean {
  return post.postType === "video" || storedVideos(post.metadata).some(Boolean) || safeJsonParse<string[]>(post.content, []).some(isVideoUrl);
}

interface PostDetailDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  post: SocialAccountPost;
  onEdit: () => void;
  onDelete: () => void;
  /** The slide to open on; the tagged view opens on the one tagging the account. */
  initialImageIndex?: number;
}

export function PostDetailDialog({ open, onOpenChange, post, onEdit, onDelete, initialImageIndex = 0 }: PostDetailDialogProps) {
  const [currentImageIndex, setCurrentImageIndex] = useState(0);
  const [showFaces, setShowFaces] = useState(false);
  const [commentsOpen, setCommentsOpen] = useState(true);
  const [ocrOpen, setOcrOpen] = useState(false);
  const videoRef = useRef<HTMLVideoElement>(null);

  const images: string[] = safeJsonParse<string[]>(post.content, []);
  const safeImageIndex = images.length > 0 ? Math.min(Math.max(0, currentImageIndex), images.length - 1) : 0;

  // Reset carousel slide, face overlay, and OCR expansion whenever the post or open state changes.
  useEffect(() => {
    setCurrentImageIndex(initialImageIndex);
    setShowFaces(false);
    setOcrOpen(false);
  }, [post.id, open]);

  // Warm the browser cache for every slide so paging through the carousel is instant.
  useEffect(() => {
    if (!open || !post.content) return;
    const urls = safeJsonParse<string[]>(post.content, []);
    if (!Array.isArray(urls)) return;
    const videos: HTMLVideoElement[] = [];
    urls.forEach((url, i) => {
      if (!url || typeof url !== "string") return;
      const video = slideVideo(post, i);
      if (video) {
        const v = document.createElement("video");
        v.preload = "auto";
        v.muted = true;
        v.src = video;
        videos.push(v);
      }
      // A video slide's own image is its cover frame, shown until the video plays.
      if (!isVideoUrl(url)) {
        const sized = withImageSize(url, "max");
        if (sized) {
          new Image().src = sized;
        }
      }
    });
    return () => {
      for (const v of videos) {
        v.removeAttribute("src");
        v.load();
      }
    };
  }, [open, post.content, post.metadata]);

  const { data: comments, isLoading: isLoadingComments } = useQuery<SocialPostCommentWithAccount[]>({
    queryKey: [`/api/social-account-posts/${post.id}/comments`],
    enabled: open && !!post.id,
    staleTime: 10_000,
  });

  const { data: slides } = useQuery<PostSlide[]>({
    queryKey: postSlidesKey(post.id),
    enabled: open && !!post.id,
  });

  const commentCountLabel = comments
    ? post.commentCount && post.commentCount > comments.length
      ? `${comments.length} of ${post.commentCount}`
      : `${comments.length}`
    : `${post.commentCount ?? 0}`;

  const { boxRef: mediaBox, slideRef: slideWrap, slideOut, leavingSlide } = useSlideTransition();
  const goTo = (to: number) => {
    if (to === safeImageIndex || to < 0 || to >= images.length) return;
    slideOut(to > safeImageIndex ? 1 : -1, currentCover);
    setCurrentImageIndex(to);
    setShowFaces(false);
  };
  const nextImage = () => goTo(safeImageIndex + 1);
  const prevImage = () => goTo(safeImageIndex - 1);

  // Mobile: swipe the media left/right to change image.
  const touchStartX = useRef<number | null>(null);
  const handleTouchStart = (e: React.TouchEvent) => {
    touchStartX.current = e.touches[0].clientX;
  };
  const handleTouchEnd = (e: React.TouchEvent) => {
    if (touchStartX.current === null) return;
    const dx = e.changedTouches[0].clientX - touchStartX.current;
    touchStartX.current = null;
    if (dx > 50) prevImage();
    else if (dx < -50) nextImage();
  };

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "ArrowLeft") prevImage();
    if (e.key === "ArrowRight") nextImage();
  };

  const mentionsForCurrentImage = getMentionsForImage(post.mentionedAccounts, safeImageIndex);
  const currentSlide = slides?.find((s) => s.slide === safeImageIndex);
  const currentVideo = slideVideo(post, safeImageIndex);
  // The cover frame behind a stored video (none when the slide itself is the video file).
  const currentCover = isVideoUrl(images[safeImageIndex]) ? undefined : withImageSize(images[safeImageIndex], "max");
  const ocr = isOcrData(currentSlide?.ocrData) && currentSlide.ocrData.text?.trim() ? currentSlide.ocrData : null;
  const posters = postPosters(post);

  const renderDescriptionWithLinks = (text: string) => {
    const urlRegex = /(https?:\/\/[^\s]+)/g;
    const parts = text.split(urlRegex);
    return parts.map((part, i) => {
      if (part.match(urlRegex)) {
        return (
          <a
            key={i}
            href={part}
            target="_blank"
            rel="noopener noreferrer"
            className="text-primary hover:underline break-all"
          >
            {part}
          </a>
        );
      }
      return part;
    });
  };

  return (
    <Dialog open={open} onOpenChange={(o) => {
      onOpenChange(o);
      if (!o) {
        setCurrentImageIndex(0);
        setShowFaces(false);
        setOcrOpen(false);
      }
    }}>
      <DialogContent
        className="max-w-none md:max-w-5xl w-full h-[100dvh] md:h-auto p-0 gap-0 overflow-hidden rounded-none [&>button:last-child]:z-30 [&>button:last-child]:text-white md:[&>button:last-child]:text-current"
        onKeyDown={handleKeyDown}
      >
        <DialogTitle className="sr-only">Post details</DialogTitle>
        <DialogDescription className="sr-only">Post media, caption, and details</DialogDescription>
        {/* Mobile: one vertical scroll, media first then text. Desktop: media | info side by side. */}
        <div className="flex flex-col md:flex-row h-full md:h-[85vh] md:min-h-[400px] md:max-h-[85vh] overflow-y-auto md:overflow-hidden">
          {/* Image/Video Section */}
          <div
            ref={mediaBox}
            className="relative shrink-0 md:shrink md:flex-1 bg-black flex items-center justify-center min-h-[300px] md:min-h-[400px] overflow-hidden"
            onTouchStart={handleTouchStart}
            onTouchEnd={handleTouchEnd}
          >
            {leavingSlide}
            {images.length > 0 ? (
              <>
              <div ref={slideWrap} className="relative max-w-full max-h-[60vh] md:max-h-[80vh] flex items-center justify-center w-fit h-fit">
                <PhotoFaces
                  slidesKey={postSlidesKey(post.id)}
                  slide={safeImageIndex}
                  src={currentCover}
                  imgClassName="max-w-full max-h-[60vh] md:max-h-[80vh] object-contain"
                  mentions={mentionsForCurrentImage}
                  show={showFaces}
                  onShowChange={(on) => {
                    // A video's faces are on its cover frame: showing them pauses it and draws the boxes on the poster.
                    if (on) videoRef.current?.pause();
                    setShowFaces(on);
                  }}
                  onNavigate={() => onOpenChange(false)}
                >
                  {currentVideo ? (
                    <video
                      ref={videoRef}
                      key={currentVideo}
                      src={currentVideo}
                      poster={currentCover}
                      controls
                      autoPlay
                      playsInline
                      className="max-w-full max-h-[60vh] md:max-h-[80vh] object-contain block"
                      data-testid="video-post-detail"
                    />
                  ) : (
                    <img
                      src={withImageSize(images[safeImageIndex], "max")}
                      alt={`Post image ${safeImageIndex + 1}`}
                      className="max-w-full max-h-[60vh] md:max-h-[80vh] object-contain block"
                      data-testid="img-post-detail"
                    />
                  )}
                </PhotoFaces>
              </div>

                {/* Navigation Arrows: on the frame, so they stay put while slides move */}
                {images.length > 1 && (
                  <>
                    {safeImageIndex > 0 && (
                      <button
                        type="button"
                        className="absolute left-3 top-1/2 -translate-y-1/2 z-20 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 text-white shadow-md transition-colors hover:bg-black/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-white cursor-pointer"
                        onClick={prevImage}
                        data-testid="button-prev-image"
                        aria-label="Previous image"
                      >
                        <ChevronLeft className="h-5 w-5" />
                      </button>
                    )}
                    {safeImageIndex < images.length - 1 && (
                      <button
                        type="button"
                        className="absolute right-3 top-1/2 -translate-y-1/2 z-20 flex h-9 w-9 items-center justify-center rounded-full bg-black/60 text-white shadow-md transition-colors hover:bg-black/80 focus:outline-none focus-visible:ring-2 focus-visible:ring-white cursor-pointer"
                        onClick={nextImage}
                        data-testid="button-next-image"
                        aria-label="Next image"
                      >
                        <ChevronRight className="h-5 w-5" />
                      </button>
                    )}

                    {/* Image Dots */}
                    <div className="absolute bottom-3 left-1/2 -translate-x-1/2 z-20 flex gap-1.5">
                      {images.map((_, idx) => (
                        <button
                          type="button"
                          key={idx}
                          className={`w-2 h-2 rounded-full transition-colors ${
                            idx === safeImageIndex ? "bg-white" : "bg-white/40"
                          }`}
                          onClick={() => goTo(idx)}
                          data-testid={`button-image-dot-${idx}`}
                          aria-label={`Go to image ${idx + 1}`}
                        />
                      ))}
                    </div>
                  </>
                )}
              </>
            ) : (
              <div className="flex items-center justify-center text-muted-foreground p-8">
                <p className="text-lg">No images</p>
              </div>
            )}
          </div>

          {/* Info Section */}
          <div className="w-full md:w-[420px] border-t md:border-t-0 md:border-l flex flex-col md:h-full md:overflow-hidden bg-background">
            {/* Header: Posters & Close button area */}
            <div className="p-3.5 border-b shrink-0 flex items-center justify-between gap-2 pr-10">
              {posters.length > 0 ? (
                <div className="flex flex-wrap items-center gap-1 text-sm font-medium" data-testid="text-post-posters">
                  {posters.map((p, i) => (
                    <span key={p.username} className="flex items-center gap-1">
                      {i > 0 && <span className="text-muted-foreground font-normal">with</span>}
                      {p.id ? (
                        <Link
                          href={`/social-accounts/${p.id}`}
                          className={`hover:underline ${p.primary ? "font-semibold text-foreground" : "text-foreground/90"}`}
                          onClick={() => onOpenChange(false)}
                        >
                          @{p.username}
                        </Link>
                      ) : (
                        <span className={p.primary ? "font-semibold text-foreground" : "text-foreground/90"}>
                          @{p.username}
                        </span>
                      )}
                    </span>
                  ))}
                </div>
              ) : (
                <div className="text-sm font-semibold">Post</div>
              )}
            </div>

            {/* Scrollable body: Caption, Mentions, Comments */}
            <ScrollArea className="flex-1 min-h-0">
              <div className="p-4 space-y-4">
                {/* Description */}
                {post.description && (
                  <div>
                    <p className="text-sm whitespace-pre-wrap leading-relaxed break-words" data-testid="text-post-description">
                      {renderDescriptionWithLinks(post.description)}
                    </p>
                  </div>
                )}

                {/* Whisper transcript of the post's video (auto recognition) */}
                <VideoTranscript
                  transcript={post.videoTranscript}
                  onSeek={(t) => {
                    if (!videoRef.current) return;
                    videoRef.current.currentTime = t;
                    videoRef.current.play();
                  }}
                />

                <SeenBy seenBy={post.seenBy} />

                {/* AI Summary */}
                <PostSummarySection
                  postId={post.id}
                  initialSummary={post.aiSummary}
                  currentImageIndex={safeImageIndex}
                />

                {/* Text read from the current image */}
                {ocr && (
                  <div className="rounded-md bg-muted/50 p-2.5 space-y-1.5">
                    <button
                      type="button"
                      className="text-xs text-muted-foreground font-medium flex items-center gap-1 hover:text-foreground"
                      onClick={() => setOcrOpen((o) => !o)}
                      aria-expanded={ocrOpen}
                      data-testid="button-toggle-ocr"
                    >
                      <ChevronDown className={`h-3.5 w-3.5 transition-transform ${ocrOpen ? "" : "-rotate-90"}`} />
                      <ScanText className="h-3.5 w-3.5" />
                      Text in image{images.length > 1 ? ` (slide ${safeImageIndex + 1})` : ""}
                    </button>
                    {ocrOpen && (
                      <p className="text-sm whitespace-pre-wrap leading-relaxed break-words" data-testid="text-post-ocr">
                        {ocr.text}
                      </p>
                    )}
                  </div>
                )}

                <Separator />

                {/* Comments Section */}
                <div className="space-y-3">
                  <button
                    type="button"
                    className="flex items-center gap-1.5 text-xs font-semibold text-muted-foreground uppercase tracking-wider hover:text-foreground"
                    onClick={() => setCommentsOpen((o) => !o)}
                    aria-expanded={commentsOpen}
                    data-testid="button-toggle-comments"
                  >
                    <ChevronDown className={`h-3.5 w-3.5 transition-transform ${commentsOpen ? "" : "-rotate-90"}`} />
                    <MessageCircle className="h-3.5 w-3.5" />
                    <span>Comments ({commentCountLabel})</span>
                  </button>

                  {!commentsOpen ? null : isLoadingComments ? (
                    <div className="flex flex-col items-center justify-center py-8 text-muted-foreground gap-2">
                      <Loader2 className="h-5 w-5 animate-spin text-muted-foreground/60" />
                      <span className="text-xs">Loading comments...</span>
                    </div>
                  ) : comments && comments.length > 0 ? (
                    <div className="space-y-3.5" data-testid="post-comments-list">
                      {comments.map((comment) => (
                        <div key={comment.id} className="flex items-start gap-2.5 text-xs group" data-testid={`comment-item-${comment.id}`}>
                          <Avatar className="h-7 w-7 shrink-0 mt-0.5 border border-border/40">
                            {comment.accountImageUrl && (
                              <AvatarImage src={comment.accountImageUrl} alt={comment.username} />
                            )}
                            <AvatarFallback className="text-[10px] font-semibold bg-muted uppercase">
                              {comment.username.slice(0, 2)}
                            </AvatarFallback>
                          </Avatar>
                          <div className="flex-1 min-w-0 space-y-0.5">
                            <div className="flex items-baseline gap-1.5 flex-wrap">
                              {comment.accountId ? (
                                <Link
                                  href={`/social-accounts/${comment.accountId}`}
                                  className="font-semibold text-foreground hover:underline"
                                  onClick={() => onOpenChange(false)}
                                >
                                  @{comment.username}
                                </Link>
                              ) : (
                                <a
                                  href={instagramProfileUrl(comment.username)}
                                  target="_blank"
                                  rel="noopener noreferrer"
                                  className="font-semibold text-foreground hover:underline"
                                >
                                  @{comment.username}
                                </a>
                              )}
                              {comment.postedAt && (
                                <span className="text-[10px] text-muted-foreground">
                                  {formatDistanceToNow(new Date(comment.postedAt), { addSuffix: true })}
                                </span>
                              )}
                            </div>
                            <p className="whitespace-pre-wrap break-words text-foreground/90 leading-relaxed">
                              {renderDescriptionWithLinks(comment.text)}
                            </p>
                            {comment.likeCount > 0 && (
                              <div className="flex items-center gap-1 text-[11px] text-muted-foreground pt-0.5">
                                <Heart className="h-3 w-3 fill-rose-500 text-rose-500" />
                                <span>{comment.likeCount.toLocaleString()}</span>
                              </div>
                            )}
                          </div>
                        </div>
                      ))}
                    </div>
                  ) : (
                    <div className="py-6 text-center text-muted-foreground space-y-1">
                      <p className="text-xs font-medium">
                        {(post.commentCount ?? 0) > 0
                          ? "No comments imported yet"
                          : "No comments on this post"}
                      </p>
                      {(post.commentCount ?? 0) > 0 && (
                        <p className="text-[11px] text-muted-foreground/70">
                          Comments are imported when &apos;Import comments&apos; is enabled in settings.
                        </p>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </ScrollArea>

            {/* Pinned Bottom / Footer Section */}
            <div className="border-t p-3 space-y-2.5 shrink-0 bg-background/95 backdrop-blur">
              {/* Stats & Meta */}
              <div className="flex items-center justify-between gap-2">
                <div className="flex items-center gap-3">
                  <div className="flex items-center gap-1 text-xs" data-testid="text-post-likes">
                    <Heart className="h-3.5 w-3.5 text-muted-foreground" />
                    {post.likesHidden ? <LikesHiddenBadge /> : <span>{(post.likeCount ?? 0).toLocaleString()}</span>}
                  </div>
                  <div className="flex items-center gap-1 text-xs" data-testid="text-post-comments">
                    <MessageCircle className="h-3.5 w-3.5 text-muted-foreground" />
                    <span>{(post.commentCount ?? 0).toLocaleString()}</span>
                  </div>
                </div>

                {post.isDeleted && (
                  <Badge variant="destructive" className="text-[10px] h-5">
                    Deleted
                  </Badge>
                )}
              </div>

              {/* Dates */}
              <div className="flex items-center justify-between text-[11px] text-muted-foreground">
                {post.postedAt && (
                  <span data-testid="text-post-date">
                    Posted: {new Date(post.postedAt).toLocaleDateString()}
                  </span>
                )}
                <span>
                  Added: {new Date(post.createdAt).toLocaleDateString()}
                </span>
              </div>

              {/* Actions */}
              <div className="flex gap-2 pt-1">
                <Button
                  variant="outline"
                  size="sm"
                  className="flex-1 h-8 text-xs"
                  onClick={() => {
                    onOpenChange(false);
                    onEdit();
                  }}
                  data-testid="button-edit-from-detail"
                >
                  <Edit2 className="h-3.5 w-3.5 mr-1" />
                  Edit
                </Button>
                <Button
                  variant="outline"
                  size="sm"
                  className="h-8 text-destructive hover:text-destructive text-xs"
                  onClick={() => {
                    onOpenChange(false);
                    onDelete();
                  }}
                  data-testid="button-delete-from-detail"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
