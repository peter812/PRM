// A message's photo or video, opened by clicking it: the media on the left, what PRM knows about it
// on the right. Photos carry the face panel (photo-faces.tsx); videos start playing on open.
import { useState, type ReactNode } from "react";
import { useQuery } from "@tanstack/react-query";
import { Link } from "wouter";
import { format } from "date-fns";
import { ExternalLink } from "lucide-react";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { PhotoFaces, photoFacesKey } from "@/components/photo-faces";
import { imageDetailHref } from "@/lib/image-link";
import { withImageSize } from "@shared/image-size";
import type { MessageAttachment } from "@shared/schema";

export type MessageMedia =
  | { kind: "photo"; photoId: string; location: string }
  | { kind: "video"; attachment: MessageAttachment };

function formatBytes(bytes: number | undefined): string | null {
  if (!bytes) return null;
  if (bytes < 1024 * 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

export function MessageMediaDialog({
  media,
  onClose,
  senderName,
  sentAt,
}: {
  media: MessageMedia | null;
  onClose: () => void;
  senderName: string;
  sentAt?: string | Date | null;
}) {
  return (
    <Dialog open={!!media} onOpenChange={(o) => !o && onClose()}>
      <DialogContent className="max-w-5xl w-[95vw] p-0 overflow-hidden gap-0" data-testid="dialog-message-media">
        <DialogTitle className="sr-only">{media?.kind === "video" ? "Video" : "Photo"} from {senderName}</DialogTitle>
        {media && (
          <div className="grid md:grid-cols-[1fr_280px] max-h-[85vh]">
            {media.kind === "photo" ? (
              <PhotoPane media={media} senderName={senderName} sentAt={sentAt} onNavigate={onClose} />
            ) : (
              <VideoPane attachment={media.attachment} senderName={senderName} sentAt={sentAt} />
            )}
          </div>
        )}
      </DialogContent>
    </Dialog>
  );
}

function InfoPanel({ rows, children }: { rows: [string, ReactNode][]; children?: ReactNode }) {
  return (
    <aside className="border-t md:border-t-0 md:border-l p-4 space-y-4 overflow-y-auto text-sm">
      <dl className="grid grid-cols-[auto_1fr] gap-x-3 gap-y-1.5 text-xs" data-testid="media-info">
        {rows.map(([k, v]) => (
          <div key={k} className="contents">
            <dt className="text-muted-foreground">{k}</dt>
            <dd className="break-words">{v}</dd>
          </div>
        ))}
      </dl>
      {children}
    </aside>
  );
}

const sentRow = (sentAt?: string | Date | null): [string, ReactNode][] =>
  sentAt ? [["Sent", format(new Date(sentAt), "PPp")]] : [];

function PhotoPane({
  media,
  senderName,
  sentAt,
  onNavigate,
}: {
  media: Extract<MessageMedia, { kind: "photo" }>;
  senderName: string;
  sentAt?: string | Date | null;
  onNavigate: () => void;
}) {
  const [showFaces, setShowFaces] = useState(false);
  // Its own key: the bubble seeds `/api/photos/:id` with just the location
  const { data: photo } = useQuery<{ widthPx: number | null; heightPx: number | null; uploadedAt?: string }>({
    queryKey: [`/api/photos/${media.photoId}`, "detail"],
  });
  const src = withImageSize(media.location, "max");
  const img = <img src={src} alt="" className="max-h-[85vh] w-auto max-w-full object-contain" />;

  const rows: [string, ReactNode][] = [["From", senderName], ...sentRow(sentAt)];
  if (photo?.widthPx || photo?.heightPx) rows.push(["Size", `${photo.widthPx ?? "?"} × ${photo.heightPx ?? "?"} px`]);

  return (
    <>
      <div className="bg-black flex items-center justify-center min-h-[300px]">
        <div className="relative inline-block max-w-full">
          <PhotoFaces
            slidesKey={photoFacesKey(media.photoId)}
            slide={0}
            src={src}
            imgClassName="max-h-[85vh] w-auto max-w-full object-contain"
            mentions={[]}
            show={showFaces}
            onShowChange={setShowFaces}
            onNavigate={onNavigate}
          >
            {img}
          </PhotoFaces>
        </div>
      </div>
      <InfoPanel rows={rows}>
        <Link
          href={imageDetailHref(media.photoId)}
          onClick={onNavigate}
          className="inline-flex items-center gap-1 text-xs text-primary hover:underline"
          data-testid="link-image-page"
        >
          <ExternalLink className="h-3 w-3" />
          Open image page
        </Link>
      </InfoPanel>
    </>
  );
}

function VideoPane({
  attachment,
  senderName,
  sentAt,
}: {
  attachment: MessageAttachment;
  senderName: string;
  sentAt?: string | Date | null;
}) {
  const rows: [string, ReactNode][] = [["From", senderName], ...sentRow(sentAt)];
  if (attachment.fileName) rows.push(["File", attachment.fileName]);
  if (attachment.mimeType) rows.push(["Type", attachment.mimeType]);
  const size = formatBytes(attachment.sizeBytes);
  if (size) rows.push(["Size", size]);
  const transcript = attachment.transcript?.text?.trim();

  return (
    <>
      <div className="bg-black flex items-center justify-center min-h-[300px]">
        <video src={attachment.url} controls autoPlay playsInline className="max-h-[85vh] max-w-full" />
      </div>
      <InfoPanel rows={rows}>
        {transcript && (
          <div className="space-y-1" data-testid="media-transcript">
            <p className="text-[10px] font-semibold uppercase tracking-wider text-muted-foreground">Transcript</p>
            <p className="text-xs whitespace-pre-wrap">{transcript}</p>
          </div>
        )}
      </InfoPanel>
    </>
  );
}
