import { describe, expect, it } from 'vitest';
import {
    OFFICE_PROTOCOL_VERSION,
    isOfficeClientMessage,
    isOfficeWorkerMessage,
} from '@/office/officeProtocol.js';

describe('officeProtocol', () => {
    it('accepts execute/cancel and validates ready messages', () => {
        expect(isOfficeClientMessage({ id: 1, op: 'execute', payload: { sessionId: 'a' } })).toBe(true);
        expect(isOfficeClientMessage({ type: 'cancel', id: 1 })).toBe(true);
        expect(isOfficeClientMessage({ id: 2, op: 'shutdown', sessionId: 'a', sessionDir: '/a' })).toBe(true);
        expect(isOfficeClientMessage({ type: 'cancel', id: 1, sessionId: 'a', sessionDir: '/a' })).toBe(true);
        expect(isOfficeWorkerMessage({
            type: 'ready', protocolVersion: OFFICE_PROTOCOL_VERSION, pid: 123, sessionId: 'a',
        })).toBe(true);
    });

    it('rejects malformed or cross-version messages', () => {
        expect(isOfficeClientMessage({ id: '1', op: 'execute' })).toBe(false);
        expect(isOfficeClientMessage({ id: 1, op: 'unknown' })).toBe(false);
        expect(isOfficeWorkerMessage({ type: 'ready', protocolVersion: 999, pid: 123, sessionId: 'a' })).toBe(false);
        expect(isOfficeWorkerMessage({ id: 1, ok: false })).toBe(false);
    });
});
