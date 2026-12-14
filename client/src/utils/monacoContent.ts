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

export interface ContentSelectionLike {
  startLineNumber: number;
  startColumn: number;
  endLineNumber: number;
  endColumn: number;
}

export interface SelectionModelLike {
  getValueInRange(selection: any): string;
  getOffsetAt?(position: { lineNumber: number; column: number }): number;
  getPositionAt?(offset: number): { lineNumber: number; column: number };
}

export interface SelectionSnapshot {
  text: string;
  totalChars: number;
  truncated: boolean;
}

/**
 * 读取编辑器选区快照。大文件 Ctrl+A 时 Monaco 没有 length API 可直接限制拷贝，
 * 因此先通过 offset 计算选区总长度，超限时只回读前 maxChars 个字符，
 * 避免为生成截断提示而复制整份/数百 KB 选区字符串。
 */
export function readSelectionSnapshot(
  model: SelectionModelLike | null | undefined,
  selection: ContentSelectionLike,
  maxChars: number,
  createRange?: (
    startLineNumber: number,
    startColumn: number,
    endLineNumber: number,
    endColumn: number,
  ) => any,
): SelectionSnapshot {
  if (!model) return { text: '', totalChars: 0, truncated: false };
  const safeMaxChars = Math.max(0, Math.floor(maxChars));

  if (model.getOffsetAt && model.getPositionAt && createRange) {
    const startOffset = model.getOffsetAt({
      lineNumber: selection.startLineNumber,
      column: selection.startColumn,
    });
    const endOffset = model.getOffsetAt({
      lineNumber: selection.endLineNumber,
      column: selection.endColumn,
    });
    const totalChars = Math.abs(endOffset - startOffset);
    if (totalChars <= safeMaxChars) {
      return {
        text: totalChars === 0 ? '' : model.getValueInRange(selection),
        totalChars,
        truncated: false,
      };
    }
    const from = Math.min(startOffset, endOffset);
    const start = model.getPositionAt(from);
    const end = model.getPositionAt(from + safeMaxChars);
    return {
      text: model.getValueInRange(
        createRange(start.lineNumber, start.column, end.lineNumber, end.column),
      ),
      totalChars,
      truncated: true,
    };
  }

  const raw = model.getValueInRange(selection);
  if (raw.length <= safeMaxChars) {
    return { text: raw, totalChars: raw.length, truncated: false };
  }
  return {
    text: raw.slice(0, safeMaxChars),
    totalChars: raw.length,
    truncated: true,
  };
}
