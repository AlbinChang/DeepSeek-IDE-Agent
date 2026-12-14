/**
 * 转换队列上限与恢复（第 73 轮 R73-1）。
 *
 * `DocumentProcessClient` / `BlenderProcessClient` 都有 maxQueueSize + queuedRequests 计数，
 * 但此前没有任何测试锁「超限拒绝」与「完成后计数回落」：若 finally 遗漏或计数只加不减，
 * 队列会永久 wedge（第 N 次之后所有请求都被判满）。这里用挂起的 convertLocked/requestLocked
 * 把队列撑满再放行，验证拒绝与恢复。
 */
import { describe, expect, it, vi } from 'vitest';

import { BlenderProcessClient } from '@/blender/BlenderProcessClient.js';
import { DocumentProcessClient } from '@/document/DocumentProcessClient.js';

const DOC_PAYLOAD = { sessionId: 's1', sessionDir: 'D:/tmp/queue' } as any;

describe('转换队列上限与恢复（第 73 轮 R73-1）', () => {
    it('Document：超限拒绝，完成后计数回落，不永久占满', async () => {
        const client = new DocumentProcessClient({
            sessionId: 's1',
            sessionDir: 'D:/tmp/queue',
            maxQueueSize: 3,
            idleTimeoutMs: 0,
        }) as any;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        client.convertLocked = vi.fn(async () => { await gate; return { ok: true }; });

        const first = client.convert(DOC_PAYLOAD).catch((error: any) => error);
        const second = client.convert(DOC_PAYLOAD).catch((error: any) => error);
        const third = client.convert(DOC_PAYLOAD).catch((error: any) => error);
        expect(client.queuedCount()).toBe(3);
        await expect(client.convert(DOC_PAYLOAD)).rejects.toThrow(/队列已满/);

        release();
        await Promise.all([first, second, third]);
        expect(client.queuedCount()).toBe(0);
        await expect(client.convert(DOC_PAYLOAD)).resolves.toMatchObject({ ok: true });
    });

    it('Blender：超限拒绝，完成后计数回落', async () => {
        const client = new BlenderProcessClient({ maxQueueSize: 3, idleTimeoutMs: 0 }) as any;
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        client.requestLocked = vi.fn(async () => { await gate; return { ok: true }; });

        const first = client.request('export_glb', {}).catch((error: any) => error);
        const second = client.request('export_glb', {}).catch((error: any) => error);
        const third = client.request('export_glb', {}).catch((error: any) => error);
        expect(client.queuedCount()).toBe(3);
        await expect(client.request('export_glb', {})).rejects.toThrow(/队列已满/);

        release();
        await Promise.all([first, second, third]);
        expect(client.queuedCount()).toBe(0);
        await expect(client.request('export_glb', {})).resolves.toMatchObject({ ok: true });
    });
});
