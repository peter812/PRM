import type { ReactNode } from "react";
import { cn } from "@/lib/utils";
import { spotifySearchUrl } from "@/lib/spotify";

/** A song (title and/or artist) that opens a Spotify search in a new tab. */
export function SongLink({
  title,
  artist,
  icon,
  className,
}: {
  title?: string | null;
  artist?: string | null;
  icon?: ReactNode;
  className?: string;
}) {
  return (
    <a
      href={spotifySearchUrl(title, artist)}
      target="_blank"
      rel="noopener noreferrer"
      title="Search on Spotify"
      onClick={(e) => e.stopPropagation()}
      className={cn("inline-flex items-center gap-1 hover:text-primary hover:underline", className)}
    >
      {icon}
      {[title, artist].filter(Boolean).join(" — ")}
    </a>
  );
}
