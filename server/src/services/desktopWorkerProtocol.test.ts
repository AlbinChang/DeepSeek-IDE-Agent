import { describe, expect, it } from 'vitest';
import {
    bindDesktopWorkerReadyScope,
    buildDesktopWorkerEnv,
    desktopWorkerServiceName,
    isMainToWorkerMessage,
    isWorkerToMainMessage,
} from '@/services/desktopWorkerProtocol.js';

const scope = {
    sessionId: 'session-A',
    sessionDir: 'D:/agent/sessions/A',
    userId: 'user-1',
    workspaceRoot: 'D:/workspace',
};

describe('desktopWorkerProtocol session binding', () => {
    it('binds worker env and serviceName to the exact session', () => {
        const env = buildDesktopWorkerEnv(scope, {
            AGENT_SESSION_ID: 'stale-session',
            AGENT_SESSION_DIR: 'D:/stale',
            KEEP: 'yes',
        });
        expect(env).toMatchObject({
            AGENT_SESSION_ID: scope.sessionId,
            AGENT_SESSION_DIR: scope.sessionDir,
            DESKTOP_SESSION_ID: scope.sessionId,
            DESKTOP_SESSION_DIR: scope.sessionDir,
            KEEP: 'yes',
        });
        expect(env.TEMP).toContain('desktop');
        expect(desktopWorkerServiceName('agent-desktop-worker', scope.sessionId)).toContain('session-A');
    });

    it('rejects requests with missing or partial scope', () => {
        const request = {
            type: 'mcp.call', requestId: 'r1', name: 'desktop_status', args: {}, timeoutMs: 1000,
            scope: { sessionId: scope.sessionId, sessionDir: scope.sessionDir },
        };
        expect(isMainToWorkerMessage(request)).toBe(true);
        expect(isMainToWorkerMessage({ ...request, scope: { sessionId: '', sessionDir: scope.sessionDir } })).toBe(false);
        expect(isMainToWorkerMessage({ ...request, scope: { sessionId: scope.sessionId } })).toBe(false);
    });

    it('rejects invalid timeoutMs and incomplete launch config', () => {
        const base = {
            type: 'mcp.call', requestId: 'r1', name: 'desktop_status', args: {},
            scope: { sessionId: scope.sessionId, sessionDir: scope.sessionDir },
        };
        for (const timeoutMs of [undefined, 0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
            expect(isMainToWorkerMessage({ ...base, timeoutMs })).toBe(false);
        }
        expect(isMainToWorkerMessage({
            type: 'mcp.connect', requestId: 'c1', scope: { sessionId: scope.sessionId, sessionDir: scope.sessionDir },
            config: { command: '', args: [], cwd: 'D:/ws', env: {} },
        })).toBe(false);
    });

    it('rejects a different valid scope inside a bound worker process', () => {
        const originalId = process.env.DESKTOP_SESSION_ID;
        const originalDir = process.env.DESKTOP_SESSION_DIR;
        process.env.DESKTOP_SESSION_ID = scope.sessionId;
        process.env.DESKTOP_SESSION_DIR = scope.sessionDir;
        const request = {
            type: 'mcp.call', requestId: 'r1', name: 'desktop_status', args: {}, timeoutMs: 1000,
            scope: { sessionId: scope.sessionId, sessionDir: scope.sessionDir },
        };
        try {
            expect(isMainToWorkerMessage(request)).toBe(true);
            expect(isMainToWorkerMessage({
                ...request,
                scope: { sessionId: 'session-B', sessionDir: 'D:/agent/sessions/B' },
            })).toBe(false);
        } finally {
            if (originalId === undefined) delete process.env.DESKTOP_SESSION_ID;
            else process.env.DESKTOP_SESSION_ID = originalId;
            if (originalDir === undefined) delete process.env.DESKTOP_SESSION_DIR;
            else process.env.DESKTOP_SESSION_DIR = originalDir;
        }
    });

    it('only fills a completely missing legacy ready scope and preserves mismatches', () => {
        const ready = bindDesktopWorkerReadyScope(
            { type: 'worker.ready', protocolVersion: 2, pid: 123 },
            scope,
        );
        expect(isWorkerToMainMessage(ready)).toBe(true);
        expect(ready).toMatchObject({ sessionId: scope.sessionId, sessionDir: scope.sessionDir });
        expect(isWorkerToMainMessage({ type: 'worker.ready', protocolVersion: 2, pid: 123 })).toBe(true);

        const mismatched = bindDesktopWorkerReadyScope(
            { type: 'worker.ready', protocolVersion: 2, pid: 123, sessionId: 'session-B', sessionDir: 'D:/agent/sessions/B' },
            scope,
        );
        expect(mismatched).toMatchObject({ sessionId: 'session-B', sessionDir: 'D:/agent/sessions/B' });
        expect(isWorkerToMainMessage(mismatched)).toBe(true);
    });
});
