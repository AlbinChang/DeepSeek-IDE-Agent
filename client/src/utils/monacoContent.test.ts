import { describe, expect, it, vi } from 'vitest';
import { isModelDirtyAtSavedVersion, readContentAfterModelChange } from './monacoContent';

describe('readContentAfterModelChange', () => {
  it('普通输入存在保存版本时不读取全文，由调用方仅失效缓存', () => {
    const readFullContent = vi.fn(() => 'unexpected full read');

    const result = readContentAfterModelChange({ isFlush: false }, true, readFullContent);

    expect(result).toBeUndefined();
    expect(readFullContent).not.toHaveBeenCalled();
  });

  it('普通输入缺少保存版本时读取全文，建立可靠缓存与 dirty 基线', () => {
    const readFullContent = vi.fn(() => 'complete model');

    expect(readContentAfterModelChange({ isFlush: false }, false, readFullContent))
      .toBe('complete model');
    expect(readFullContent).toHaveBeenCalledOnce();
  });

  it('isFlush 时即使存在保存版本也读取全文', () => {
    const readFullContent = vi.fn(() => 'external agent content');

    expect(readContentAfterModelChange({ isFlush: true }, true, readFullContent))
      .toBe('external agent content');
    expect(readFullContent).toHaveBeenCalledOnce();
  });
});

describe('isModelDirtyAtSavedVersion', () => {
  it('编辑后 dirty，撤销回保存点恢复 clean，再次重做恢复 dirty', () => {
    const savedVersion = 10;
    const editedVersion = 11;
    const undoneVersion = savedVersion;
    const redoneVersion = 12;

    expect(isModelDirtyAtSavedVersion(editedVersion, savedVersion)).toBe(true);
    expect(isModelDirtyAtSavedVersion(undoneVersion, savedVersion)).toBe(false);
    expect(isModelDirtyAtSavedVersion(redoneVersion, savedVersion)).toBe(true);
  });
});
