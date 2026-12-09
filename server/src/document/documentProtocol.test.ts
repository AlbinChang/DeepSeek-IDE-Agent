import { describe, expect, it } from 'vitest';
import {
    DOCUMENT_ERROR_CODES,
    DOCUMENT_PROTOCOL_VERSION,
    DocumentToolError,
    isDocumentClientMessage,
    isDocumentWorkerMessage,
} from '@/document/documentProtocol.js';

describe('documentProtocol', () => {
    it('validates client requests and cancellation messages', () => {
        expect(isDocumentClientMessage({ id: 1, op: 'convert', payload: {} })).toBe(true);
        expect(isDocumentClientMessage({ id: 2, op: 'ping' })).toBe(true);
        expect(isDocumentClientMessage({ type: 'cancel', id: 3 })).toBe(true);
        expect(isDocumentClientMessage({ id: 2, op: 'shutdown', sessionId: 'a', sessionDir: '/a' })).toBe(true);
        expect(isDocumentClientMessage({ type: 'cancel', id: 3, sessionId: 'a', sessionDir: '/a' })).toBe(true);
        expect(isDocumentClientMessage({ id: 4, op: 'exec' })).toBe(false);
        expect(isDocumentClientMessage({ id: '5', op: 'convert' })).toBe(false);
    });

    it('validates ready handshake including session identity', () => {
        expect(isDocumentWorkerMessage({
            type: 'ready', protocolVersion: DOCUMENT_PROTOCOL_VERSION, pid: 123, sessionId: 'session-a',
        })).toBe(true);
        expect(isDocumentWorkerMessage({
            type: 'ready', protocolVersion: DOCUMENT_PROTOCOL_VERSION, pid: 123,
        })).toBe(false);
        expect(isDocumentWorkerMessage({ id: 1, ok: true, result: { outputPath: 'a.md' } })).toBe(true);
        expect(isDocumentWorkerMessage({ id: 1, ok: false })).toBe(false);
    });

    it('serializes structured errors without losing the machine-readable code', () => {
        const error = new DocumentToolError(DOCUMENT_ERROR_CODES.sessionMismatch, 'wrong session', 'detail');
        expect(error.toPayload()).toEqual({ code: 'SESSION_MISMATCH', message: 'wrong session', detail: 'detail' });
    });
});
