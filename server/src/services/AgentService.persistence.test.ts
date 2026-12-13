import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AgentService } from '@/services/AgentService.js';

let tempDir = '';
let originalSessionDir: string | undefined;
let originalKeepLast: string | undefined;
let originalMaxChars: string | undefined;

function freshService(): AgentService {
    (AgentService as any).instance = undefined;
    return AgentService.getInstance();
}

beforeEach(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-history-persistence-'));
    originalSessionDir = process.env.AGENT_SESSION_DIR;
    originalKeepLast = process.env.AGENT_SESSION_HISTORY_KEEP_LAST;
    originalMaxChars = process.env.AGENT_SESSION_HISTORY_MAX_CHARS;
});

afterEach(async () => {
    if (originalSessionDir === undefined) delete process.env.AGENT_SESSION_DIR;
    else process.env.AGENT_SESSION_DIR = originalSessionDir;
    if (originalKeepLast === undefined) delete process.env.AGENT_SESSION_HISTORY_KEEP_LAST;
    else process.env.AGENT_SESSION_HISTORY_KEEP_LAST = originalKeepLast;
    if (originalMaxChars === undefined) delete process.env.AGENT_SESSION_HISTORY_MAX_CHARS;
    else process.env.AGENT_SESSION_HISTORY_MAX_CHARS = originalMaxChars;
    (AgentService as any).instance = undefined;
    await fs.rm(tempDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
});

describe('AgentService persisted session history', () => {
    it('restores two complete turns in a fresh service instance', async () => {
        const sessionDir = path.join(tempDir, 'session-a');
        process.env.AGENT_SESSION_DIR = sessionDir;
        const root = path.join(tempDir, 'workspace');
        let service = freshService();
        await service.updateSessionHistory('u', [
            { role: 'user', content: 'first question' },
            { role: 'assistant', content: 'first answer' },
        ], root);
        await service.updateSessionHistory('u', [
            ...service.getSessionHistory('u', root),
            { role: 'user', content: 'second question' },
            { role: 'assistant', content: 'second answer' },
        ], root);

        service = freshService();
        await service.restoreSessionHistory('u', root);
        expect(service.getSessionHistory('u', root).map((message) => message.content)).toEqual([
            'first question', 'first answer', 'second question', 'second answer',
        ]);
    });

    it('applies deterministic count and character limits and persists the bounded tail', async () => {
        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'bounded');
        process.env.AGENT_SESSION_HISTORY_KEEP_LAST = '4';
        process.env.AGENT_SESSION_HISTORY_MAX_CHARS = '150';
        const root = path.join(tempDir, 'workspace');
        const service = freshService();
        const messages = Array.from({ length: 6 }, (_, index) => ({
            role: index % 2 === 0 ? 'user' : 'assistant',
            content: `message-${index}-${'x'.repeat(20)}`,
        }));
        await service.updateSessionHistory('u', messages, root);
        const bounded = service.getSessionHistory('u', root);
        expect(bounded.length).toBeLessThan(4);
        expect(JSON.stringify(bounded).length).toBeLessThanOrEqual(150);
        expect(bounded).toEqual(messages.slice(-bounded.length));

        process.env.AGENT_SESSION_HISTORY_MAX_CHARS = '1';
        const strictService = freshService();
        await strictService.updateSessionHistory('u', messages, root);
        expect(strictService.getSessionHistory('u', root)).toEqual([]);
    });

    it('serializes each retained-history candidate at most once during trimming', () => {
        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'linear-trim');
        process.env.AGENT_SESSION_HISTORY_KEEP_LAST = '10';
        process.env.AGENT_SESSION_HISTORY_MAX_CHARS = '200000';
        const service = freshService();
        const messages = Array.from({ length: 10 }, (_, index) => ({
            role: index % 2 === 0 ? 'user' : 'assistant',
            content: `message-${index}-${'x'.repeat(100)}`,
        }));
        const stringify = vi.spyOn(JSON, 'stringify');
        try {
            const trimmed = (service as any).trimSessionHistory(messages);
            expect(trimmed).toEqual(messages);
            expect(stringify.mock.calls.length).toBeLessThanOrEqual(messages.length);
            expect(JSON.stringify(trimmed).length).toBeLessThanOrEqual(200000);
        } finally {
            stringify.mockRestore();
        }
    });

    it('clears both memory and disk history', async () => {
        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'clear');
        const root = path.join(tempDir, 'workspace');
        let service = freshService();
        await service.updateSessionHistory('u', [{ role: 'user', content: 'remove me' }], root);
        await service.clearSessionHistory('u', root);
        expect(service.getSessionHistory('u', root)).toEqual([]);

        service = freshService();
        await service.restoreSessionHistory('u', root);
        expect(service.getSessionHistory('u', root)).toEqual([]);
    });

    it('does not leak history between session directories', async () => {
        const root = path.join(tempDir, 'workspace');
        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'one');
        let service = freshService();
        await service.updateSessionHistory('u', [{ role: 'user', content: 'one only' }], root);

        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'two');
        service = freshService();
        await service.updateSessionHistory('u', [{ role: 'user', content: 'two only' }], root);
        await service.restoreSessionHistory('u', root);
        expect(service.getSessionHistory('u', root)[0].content).toBe('two only');

        process.env.AGENT_SESSION_DIR = path.join(tempDir, 'one');
        service = freshService();
        await service.restoreSessionHistory('u', root);
        expect(service.getSessionHistory('u', root)).toEqual([{ role: 'user', content: 'one only' }]);
    });

    it('quarantines a corrupted history file instead of blocking every chat', async () => {
        const sessionDir = path.join(tempDir, 'session-corrupt');
        process.env.AGENT_SESSION_DIR = sessionDir;
        const root = path.join(tempDir, 'workspace');
        const file = path.join(sessionDir, 'chat-history', 'history.json');
        await fs.mkdir(path.dirname(file), { recursive: true });
        // 结构不符的合法 JSON（旧版本 / 手工编辑）与语法损坏都要能降级。
        await fs.writeFile(file, JSON.stringify({ version: 999, histories: {} }), 'utf8');

        const service = freshService();
        await expect(service.restoreSessionHistory('u', root)).resolves.toBeUndefined();
        expect(service.getSessionHistory('u', root)).toEqual([]);

        const entries = await fs.readdir(path.dirname(file));
        expect(entries.some((name) => name.startsWith('history.json.corrupt-'))).toBe(true);
    });

    it('keeps the original synchronous in-memory behavior without a session directory', async () => {
        delete process.env.AGENT_SESSION_DIR;
        const root = path.join(tempDir, 'workspace');
        const service = freshService();
        const update = service.updateSessionHistory('u', [{ role: 'user', content: 'memory only' }], root);
        expect(service.getSessionHistory('u', root)[0].content).toBe('memory only');
        await update;
        await expect(fs.access(path.join(tempDir, 'chat-history'))).rejects.toThrow();
    });
});
