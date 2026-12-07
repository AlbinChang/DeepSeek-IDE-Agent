export interface ModelContentUpdate {
  isFlush: boolean;
}

/**
 * Ordinary edits with a saved version only invalidate the cached snapshot. Full
 * content is needed for flushes or when there is no reliable save-point version.
 */
export function readContentAfterModelChange(
  event: ModelContentUpdate,
  hasSavedVersion: boolean,
  readFullContent: () => string,
): string | undefined {
  if (!event.isFlush && hasSavedVersion) return undefined;
  return readFullContent();
}

/** Alternative version ids let Monaco undo back to the exact save point. */
export function isModelDirtyAtSavedVersion(
  currentVersionId: number,
  savedVersionId: number,
): boolean {
  return currentVersionId !== savedVersionId;
}
