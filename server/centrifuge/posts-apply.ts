// Owned by sub-plan 22. Replace this stub.
import type { HighlightsResponse, PostsPageResponse, StoredCommit } from "@centrifuge/protocol";
import type { DbExec } from "./db-exec";

export async function applyPostCommit(
  _tx: DbExec,
  _c: StoredCommit,
  _localAccountId: string,
): Promise<void> {}

export async function applyHighlightCommit(
  _tx: DbExec,
  _c: StoredCommit,
  _localAccountId: string,
): Promise<void> {}

export async function applyPostSnapshots(
  _tx: DbExec,
  _page: PostsPageResponse,
  _localAccountId: string,
): Promise<void> {}

export async function applyHighlightSnapshots(
  _tx: DbExec,
  _res: HighlightsResponse,
  _localAccountId: string,
): Promise<void> {}

export async function attachPulledPostMedia(_p: {
  postId: string;
  index: number;
  sha256: string;
  s3Url: string;
  photoId: string;
}): Promise<boolean> {
  return false;
}

export async function attachPulledHighlightCover(_p: {
  highlightId: string;
  sha256: string;
  s3Url: string;
  photoId: string;
}): Promise<boolean> {
  return false;
}
