import { describe, expect, it } from 'vitest';
import { BLENDER_ERROR_CODES, BLENDER_PROTOCOL_VERSION, BlenderToolError, isBlenderClientMessage, isBlenderPythonOperation, isBlenderWorkerMessage, normalizeBlenderTimeout, } from '@/blender/blenderProtocol.js';
describe('blenderProtocol', () => { it('validates client requests and cancellation messages', () => {
        expect(isBlenderClientMessage({ id: 1, op: 'render', payload: { outputPath: 'a.png' } })).toBe(true);
        expect(isBlenderClientMessage({ id: 2, op: 'info' })).toBe(true);
        expect(isBlenderClientMessage({ type: 'cancel', id: 3 })).toBe(true);
        expect(isBlenderClientMessage({ id: 4, op: 'shutdown' })).toBe(true);
        expect(isBlenderClientMessage({ id: 5, op: 'run_python', payload: {}, timeoutMs: 1000, workDir: 'C:/ws',
        })).toBe(true);
        expect(isBlenderClientMessage({ id: 12, op: 'render_animation', payload: { outputDir: 'r' } })).toBe(true);
        expect(isBlenderClientMessage({ id: 13, op: 'import_asset', payload: { path: 'a.glb' } })).toBe(true);
        expect(isBlenderClientMessage({ id: 6, op: 'exec' })).toBe(false);
        expect(isBlenderClientMessage({ id: '7', op: 'info' })).toBe(false);
        expect(isBlenderClientMessage({ id: 8, op: 'info', payload: 'x' })).toBe(false);
        expect(isBlenderClientMessage({ id: 9, op: 'info', workDir: 5 })).toBe(false);
        expect(isBlenderClientMessage({ id: 10, op: 'info', timeoutMs: '1s' })).toBe(false);
        expect(isBlenderClientMessage({ type: 'cancel', id: '11' })).toBe(false);
        expect(isBlenderClientMessage(null)).toBe(false);
        expect(isBlenderClientMessage('{"id":1}')).toBe(false);
    });
    it('validates ready handshake, logs and responses', () => { expect(isBlenderWorkerMessage({
            type: 'ready', protocolVersion: BLENDER_PROTOCOL_VERSION, pid: 123, runtime: 'node v20', })).toBe(true);
        expect(isBlenderWorkerMessage({
            type: 'ready', protocolVersion: BLENDER_PROTOCOL_VERSION, pid: 123, runtime: 'CPython 3.13.3', bpyVersion: '5.2.2 LTS',
        })).toBe(true);
        expect(isBlenderWorkerMessage({
            type: 'ready', protocolVersion: BLENDER_PROTOCOL_VERSION + 1, pid: 123, runtime: 'node v20',
        })).toBe(false);
        expect(isBlenderWorkerMessage({ type: 'ready', protocolVersion: BLENDER_PROTOCOL_VERSION, pid: '1' })).toBe(false);
        expect(isBlenderWorkerMessage({ type: 'log', level: 'warn', message: 'x' })).toBe(true);
        expect(isBlenderWorkerMessage({ type: 'log', message: 5 })).toBe(false);
        expect(isBlenderWorkerMessage({ id: 1, ok: true, result: { bytes: 1 } })).toBe(true);
        expect(isBlenderWorkerMessage({ id: 1, ok: false, error: { code: 'BLENDER_ERROR', message: 'x' } })).toBe(true);
        expect(isBlenderWorkerMessage({ id: 1, ok: false })).toBe(false);
        expect(isBlenderWorkerMessage({ id: '1', ok: true })).toBe(false);
    });
    it('serializes structured errors without losing the machine-readable code', () => {
        const error = new BlenderToolError(BLENDER_ERROR_CODES.unavailable, 'no bpy', 'detail');
        expect(error.toPayload()).toEqual({ code: 'BLENDER_UNAVAILABLE', message: 'no bpy', detail: 'detail' });
        expect(new BlenderToolError(BLENDER_ERROR_CODES.timeout, 'slow').toPayload())
            .toEqual({ code: 'BLENDER_TIMEOUT', message: 'slow' });
    });
    it('recognizes only the operations that reach the Python process', () => {
        expect(isBlenderPythonOperation('info')).toBe(true);
        expect(isBlenderPythonOperation('run_python')).toBe(true);
        expect(isBlenderPythonOperation('render')).toBe(true);
        expect(isBlenderPythonOperation('render_animation')).toBe(true);
        expect(isBlenderPythonOperation('export_glb')).toBe(true);
        expect(isBlenderPythonOperation('import_asset')).toBe(true);
        expect(isBlenderPythonOperation('ping')).toBe(false);
        expect(isBlenderPythonOperation('shutdown')).toBe(false);
    });
    it('normalizes timeouts into the allowed range', () => { expect(normalizeBlenderTimeout('render')).toBe(600000);
        expect(normalizeBlenderTimeout('render_animation')).toBe(1800000);
        expect(normalizeBlenderTimeout('import_asset')).toBe(120000);
        expect(normalizeBlenderTimeout('info', undefined)).toBe(60000);
        expect(normalizeBlenderTimeout('info', Number.NaN)).toBe(60000);
        expect(normalizeBlenderTimeout('info', -5)).toBe(60000);
        expect(normalizeBlenderTimeout('info', 10)).toBe(1000);
        expect(normalizeBlenderTimeout('info', 5000.7)).toBe(5000);
        expect(normalizeBlenderTimeout('info', 99999999)).toBe(1800000);
    });
});
