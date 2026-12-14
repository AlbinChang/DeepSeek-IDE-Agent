import { describe, expect, it, vi } from 'vitest';
import {
    disposeSessionToolRuntime,
    type SessionToolRuntimeKey,
    type SessionToolRuntimeScope,
} from '@/services/SessionToolRuntime.js';

const KEYS: SessionToolRuntimeKey[] = [
    'workflow', 'playwright', 'desktop', 'mcp', 'image', 'document', 'office', 'duckdb', 'pg', 'esbtcp', 'powershell', 'syntax',
];
const SCOPE: SessionToolRuntimeScope = {
    userId: 'u1', workspaceRoot: 'D:/workspace', sessionId: 'session-a',
};

describe('SessionToolRuntime', () => {
    it('disposes every tool runtime with the same session scope', async () => {
        const calls: Array<[SessionToolRuntimeKey, SessionToolRuntimeScope]> = [];
        const overrides = Object.fromEntries(KEYS.map((key) => [key, (scope: SessionToolRuntimeScope) => {
            calls.push([key, scope]);
        }]));
        await disposeSessionToolRuntime(SCOPE, overrides);
        expect(calls.map(([key]) => key)).toEqual(KEYS);
        expect(calls.every(([, scope]) => scope === SCOPE)).toBe(true);
    });

    it('continues other disposers and aggregates failures', async () => {
        const overrides = Object.fromEntries(KEYS.map((key) => [key, vi.fn()]));
        overrides.workflow = vi.fn(() => { throw new Error('workflow failed'); });
        overrides.playwright = vi.fn(async () => { throw new Error('browser failed'); });
        await expect(disposeSessionToolRuntime(SCOPE, overrides)).rejects.toMatchObject({
            name: 'AggregateError',
        });
        for (const key of KEYS) expect(overrides[key]).toHaveBeenCalledWith(SCOPE);
    });
});
