/** Spotify search for "{title} - {artist}", or whichever part is known. */
export function spotifySearchUrl(title?: string | null, artist?: string | null): string {
  const query = [title, artist].filter(Boolean).join(" - ");
  return `https://open.spotify.com/search/${encodeURIComponent(query)}`;
}
