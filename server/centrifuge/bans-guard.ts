// Owned by sub-plan 24. Replace this stub.
export async function isBannedImport(_p: {
  typeId: string | null;
  platformUserId: string | null;
  username: string | null;
}): Promise<{ banned: false } | { banned: true; shellId: string }> {
  return { banned: false };
}

export async function isBannedCentrifugeId(_centrifugeId: string): Promise<boolean> {
  return false;
}
