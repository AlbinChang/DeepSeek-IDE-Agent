import { describe, expect, it } from 'vitest';

import { toolOkFromStatus } from '@/tools/toolStatus.js';

describe('toolOkFromStatus', () => {
    it('treats both success vocabularies as ok', () => {
        // shell 词表
        expect(toolOkFromStatus('success')).toBe(true);
        // workflow 域词表
        expect(toolOkFromStatus('succeeded')).toBe(true);
        expect(toolOkFromStatus('SUCCESS')).toBe(true);
    });

    it('treats both failure vocabularies as not ok', () => {
        expect(toolOkFromStatus('error')).toBe(false);
        expect(toolOkFromStatus('failed')).toBe(false);
        expect(toolOkFromStatus('cancelled')).toBe(false);
        expect(toolOkFromStatus('interrupted')).toBe(false);
    });

    it('leaves pending states undefined so "still running" is not read as failure', () => {
        expect(toolOkFromStatus('running')).toBeUndefined();
        expect(toolOkFromStatus('queued')).toBeUndefined();
        expect(toolOkFromStatus('waiting_approval')).toBeUndefined();
        expect(toolOkFromStatus('')).toBeUndefined();
        expect(toolOkFromStatus(null)).toBeUndefined();
        expect(toolOkFromStatus(undefined)).toBeUndefined();
    });

    it('passes booleans through', () => {
        expect(toolOkFromStatus(true)).toBe(true);
        expect(toolOkFromStatus(false)).toBe(false);
    });
});
