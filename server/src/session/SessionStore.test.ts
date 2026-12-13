import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { performance } from 'node:perf_hooks';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SessionStore } from './SessionStore.js';

let tempDir = '';
beforeEach(async () => { tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'agent-session-store-')); });
afterEach(async () => { await fs.rm(tempDir, { recursive: true, force: true }); });

describe('SessionStore', () => {
    it('serializes concurrent creates and uses stable createdAt/sessionId ordering', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state'), now: () => 100 });
        const workspace = path.join(tempDir, 'workspace');
        await Promise.all(Array.from({ length: 20 }, (_, index) => store.create({
            userId: 'user', root: workspace, sessionId: `session-${String(index).padStart(2, '0')}`,
        })));
        const sessions = await store.list('user');
        expect(sessions).toHaveLength(20);
        expect(sessions.map((session) => session.sessionId)).toEqual([...sessions.map((session) => session.sessionId)].sort());
        expect(new Set(sessions.map((session) => session.sessionId)).size).toBe(20);
    });

    it('evicts 100+1 oldest sessions, deletes only their directories, and preserves workspace', async () => {
        let now = 0;
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state'), now: () => ++now });
        const workspace = path.join(tempDir, 'workspace');
        await fs.mkdir(workspace, { recursive: true });
        const sentinel = path.join(workspace, 'keep.txt');
        await fs.writeFile(sentinel, 'shared workspace', 'utf8');
        for (let index = 0; index < 100; index++) {
            await store.create({ userId: 'user', root: workspace, sessionId: `s${index}` });
        }
        const oldestDir = store.getSessionDir('user', 's0');
        await fs.writeFile(path.join(oldestDir, 'private.txt'), 'private', 'utf8');
        const result = await store.create({ userId: 'user', root: workspace, sessionId: 's100' });
        expect(result.evicted.map((session) => session.sessionId)).toEqual(['s0']);
        expect(await store.list('user')).toHaveLength(100);
        await expect(fs.access(oldestDir)).rejects.toThrow();
        await expect(fs.readFile(sentinel, 'utf8')).resolves.toBe('shared workspace');
    });

    it('enforces globally unique, Windows-safe IDs across users and concurrent creates', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'one', root: tempDir, sessionId: 'A' });
        await expect(store.create({ userId: 'one', root: tempDir, sessionId: 'a' })).rejects.toThrow('case-insensitive');
        await expect(store.create({ userId: 'two', root: tempDir, sessionId: 'A' })).rejects.toThrow('globally unique');
        await expect(store.create({ userId: 'two', root: tempDir, sessionId: 'CON' })).rejects.toThrow('reserved');
        await expect(store.create({ userId: 'two', root: tempDir, sessionId: 'name.' })).rejects.toThrow('trailing');
        await expect(store.create({ userId: 'two', root: tempDir, sessionId: 'name ' })).rejects.toThrow('trailing');

        let sequence = 0;
        const concurrent = new SessionStore({ rootDir: path.join(tempDir, 'concurrent'), createId: () => `generated-${sequence++}` });
        const created = await Promise.all([
            concurrent.create({ userId: 'one', root: tempDir }),
            concurrent.create({ userId: 'two', root: tempDir }),
        ]);
        expect(new Set(created.map((entry) => entry.session.sessionId)).size).toBe(2);
    });

    it('keeps old metadata and directories when the 101st creation cannot stop its predecessor', async () => {
        let now = 0;
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state'), now: () => ++now });
        for (let index = 0; index < 100; index++) {
            await store.create({ userId: 'user', root: tempDir, sessionId: `s${String(index).padStart(3, '0')}` });
        }
        const oldDir = store.getSessionDir('user', 's000');
        await fs.writeFile(path.join(oldDir, 'sentinel'), 'keep');
        await expect(store.create(
            { userId: 'user', root: tempDir, sessionId: 's100' },
            { beforeEvict: async () => { throw new Error('stop failed'); } },
        )).rejects.toThrow('stop failed');
        expect(await store.list('user')).toHaveLength(100);
        expect((await store.get('s000'))?.sessionId).toBe('s000');
        expect(await store.get('s100')).toBeNull();
        await expect(fs.readFile(path.join(oldDir, 'sentinel'), 'utf8')).resolves.toBe('keep');
        await expect(fs.access(store.getSessionDir('user', 's100'))).rejects.toThrow();
    });

    it('commits before eviction cleanup and reconciles only orphaned session directories', async () => {
        let failOldRemoval = true;
        const store = new SessionStore({
            rootDir: path.join(tempDir, 'state'), maxSessionsPerUser: 1,
            removePath: async (target) => {
                if (failOldRemoval && target.endsWith(path.sep + 'old')) {
                    failOldRemoval = false;
                    throw new Error('injected EPERM');
                }
                await fs.rm(target, { recursive: true, force: true });
            },
        });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'old' });
        await expect(store.create({ userId: 'user', root: tempDir, sessionId: 'new' })).rejects.toThrow('injected EPERM');
        expect((await store.list('user')).map((session) => session.sessionId)).toEqual(['new']);
        const keep = path.join(path.dirname(store.getSessionDir('user', 'new')), 'not valid!');
        await fs.mkdir(keep, { recursive: true });
        await store.list('user');
        await expect(fs.access(keep)).resolves.toBeUndefined();
    });

    it('caches resolved session directories and writes per-stream event files without metadata rescans', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'cached' });
        await store.getSessionDirForId('cached');
        const read = vi.spyOn(fs, 'readFile');
        await store.appendEvent('cached', { streamId: 'a', type: 'text' });
        await store.appendEvent('cached', { streamId: 'b', type: 'text' });
        expect(read.mock.calls.filter(([file]) => String(file).endsWith('sessions.json'))).toHaveLength(0);
        const eventsDir = path.join(store.getSessionDir('user', 'cached'), 'events');
        expect((await fs.readdir(eventsDir)).filter((name) => name.endsWith('.jsonl')).sort()).toEqual(['a.jsonl', 'b.jsonl']);
        expect((await fs.readdir(eventsDir)).filter((name) => name.endsWith('.index.json')).sort()).toEqual(['a.index.json', 'b.index.json']);
        read.mockRestore();
    });

    it('batches stream appends in order with one data write and one sidecar write', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'batch' });
        const append = vi.spyOn(fs, 'appendFile');
        const write = vi.spyOn(fs, 'writeFile');
        await store.appendEvents('batch', Array.from({ length: 300 }, (_, index) => ({
            streamId: 'stream', seq: index + 1, type: index === 299 ? 'done' : 'text', timestamp: index + 1,
        })));
        expect(append).toHaveBeenCalledTimes(1);
        expect(write.mock.calls.filter(([file]) => String(file).endsWith('.index.json'))).toHaveLength(1);
        const page = await store.readEventStream('batch', 'stream', 290, 20);
        expect(page.entries.map(entry => entry.seq)).toEqual([291, 292, 293, 294, 295, 296, 297, 298, 299, 300]);
        expect(page.terminal).toBe(true);
        expect((await store.listEventStreams('batch'))[0]).toMatchObject({ eventCount: 300, latestSeq: 300 });
    });

    it('replays legacy rows by line number, skips corruption, and paginates with stream latestSeq', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'replay' });
        const streamId = 'stream with spaces';
        const eventsDir = path.join(store.getSessionDir('user', 'replay'), 'events');
        await fs.mkdir(eventsDir, { recursive: true });
        await fs.writeFile(path.join(eventsDir, `${encodeURIComponent(streamId)}.jsonl`), [
            JSON.stringify({ streamId, type: 'init', traceId: 'trace', timestamp: 100 }),
            '{bad json',
            JSON.stringify({ streamId, type: 'text', content: 'kept', timestamp: 200 }),
            JSON.stringify({ streamId, seq: 9, type: 'done', timestamp: 300 }),
            '',
        ].join('\n'), 'utf8');

        const first = await store.readEventStream('replay', streamId, 0, 2);
        expect(first.entries.map((entry) => entry.seq)).toEqual([1, 3]);
        expect(first.entries[1].event.seq).toBe(3);
        expect(first.latestSeq).toBe(9);
        expect(first.hasMore).toBe(true);
        expect(first.terminal).toBe(true);
        const second = await store.readEventStream('replay', streamId, first.entries.at(-1)!.seq, 2);
        expect(second.entries.map((entry) => entry.seq)).toEqual([9]);
        expect(second.hasMore).toBe(false);
        await expect(store.listEventStreams('replay')).resolves.toEqual([expect.objectContaining({
            sessionId: 'replay', streamId, traceId: 'trace', eventCount: 3,
            firstSeq: 1, latestSeq: 9, active: false, terminal: true,
            startedAt: 100, updatedAt: 300,
        })]);
    });

    it('applies the default and maximum event read limits', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'limits' });
        const eventsDir = path.join(store.getSessionDir('user', 'limits'), 'events');
        await fs.mkdir(eventsDir, { recursive: true });
        const rows = Array.from({ length: 2001 }, (_, index) => JSON.stringify({ streamId: 'bulk', seq: index + 1, type: 'text' }));
        await fs.writeFile(path.join(eventsDir, 'bulk.jsonl'), `${rows.join('\n')}\n`, 'utf8');
        const defaultPage = await store.readEventStream('limits', 'bulk');
        expect(defaultPage.entries).toHaveLength(500);
        expect(defaultPage.hasMore).toBe(true);
        const maximumPage = await store.readEventStream('limits', 'bulk', 0, 5000);
        expect(maximumPage.entries).toHaveLength(2000);
        expect(maximumPage.latestSeq).toBe(2001);
        expect(maximumPage.hasMore).toBe(true);
    });

    it('rebuilds a lagging index after a crash-style external append without losing events', async () => {
        const rootDir = path.join(tempDir, 'state');
        const store = new SessionStore({ rootDir });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'healing' });
        for (let seq = 1; seq <= 300; seq++) {
            await store.appendEvent('healing', { streamId: 'stream', seq, type: seq === 300 ? 'done' : 'text', timestamp: seq });
        }
        const eventFile = path.join(store.getSessionDir('user', 'healing'), 'events', 'stream.jsonl');
        await fs.appendFile(eventFile, [
            JSON.stringify({ streamId: 'stream', seq: 301, type: 'text', timestamp: 301 }),
            JSON.stringify({ streamId: 'stream', seq: 302, type: 'text', timestamp: 302 }),
            '',
        ].join('\n'), 'utf8');

        // A fresh store simulates reopening after the data append succeeded but the sidecar did not.
        const recovered = new SessionStore({ rootDir });
        const page = await recovered.readEventStream('healing', 'stream', 299, 10);
        expect(page.entries.map((entry) => entry.seq)).toEqual([300, 301, 302]);
        expect(page).toMatchObject({ latestSeq: 302, hasMore: false, terminal: true });
        await expect(recovered.listEventStreams('healing')).resolves.toEqual([expect.objectContaining({
            eventCount: 302, firstSeq: 1, latestSeq: 302, terminal: true, updatedAt: 302,
        })]);
        const indexFile = path.join(path.dirname(eventFile), 'stream.index.json');
        const index = JSON.parse(await fs.readFile(indexFile, 'utf8'));
        expect(index.fileSize).toBe((await fs.stat(eventFile)).size);
        expect(index.checkpoints.length).toBeGreaterThan(1);

        await fs.writeFile(indexFile, '{interrupted write', 'utf8');
        const afterCorruptIndex = await new SessionStore({ rootDir }).readEventStream('healing', 'stream', 300, 10);
        expect(afterCorruptIndex.entries.map((entry) => entry.seq)).toEqual([301, 302]);
        expect(afterCorruptIndex.latestSeq).toBe(302);
    });

    it('keeps tail pagination and stream listing bounded for a 50,000-event stream', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'large' });
        const eventsDir = path.join(store.getSessionDir('user', 'large'), 'events');
        await fs.mkdir(eventsDir, { recursive: true });
        const eventCount = 50_000;
        const handle = await fs.open(path.join(eventsDir, 'large.jsonl'), 'w');
        try {
            for (let start = 1; start <= eventCount; start += 1000) {
                const rows: string[] = [];
                for (let seq = start; seq < Math.min(start + 1000, eventCount + 1); seq++) {
                    rows.push(JSON.stringify({ streamId: 'large', seq, type: seq === eventCount ? 'done' : 'text', timestamp: seq }));
                }
                await handle.write(`${rows.join('\n')}\n`);
            }
        } finally { await handle.close(); }

        // The first list builds an index by streaming; subsequent reads never materialize the log.
        const coldListStarted = performance.now();
        await store.listEventStreams('large');
        const coldListMs = performance.now() - coldListStarted;
        const heapBefore = process.memoryUsage().heapUsed;
        const readStarted = performance.now();
        const page = await store.readEventStream('large', 'large', 49_500, 500);
        const readMs = performance.now() - readStarted;
        const listStarted = performance.now();
        const listed = await store.listEventStreams('large');
        const listMs = performance.now() - listStarted;
        const heapDeltaBytes = process.memoryUsage().heapUsed - heapBefore;
        console.info(`[SessionStore benchmark] events=${eventCount} coldListMs=${coldListMs.toFixed(2)} tailReadMs=${readMs.toFixed(2)} listMs=${listMs.toFixed(2)} heapDeltaMiB=${(heapDeltaBytes / 1024 / 1024).toFixed(2)}`);

        expect(page.entries).toHaveLength(500);
        expect(page.entries[0].seq).toBe(49_501);
        expect(page.entries.at(-1)?.seq).toBe(50_000);
        expect(page).toMatchObject({ latestSeq: 50_000, hasMore: false, terminal: true });
        expect(listed).toEqual([expect.objectContaining({ eventCount, firstSeq: 1, latestSeq: eventCount, terminal: true })]);
        // The target is <500ms; leave 2x headroom for shared CI hosts while retaining a hard bound.
        expect(coldListMs).toBeLessThan(1000);
        expect(readMs).toBeLessThan(1000);
        expect(listMs).toBeLessThan(1000);
        expect(heapDeltaBytes).toBeLessThan(50 * 1024 * 1024);
    }, 30_000);

    it('rejects traversal stream IDs and invalid cursors without crossing sessions', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'safe' });
        await expect(store.readEventStream('safe', '../outside')).rejects.toThrow('Invalid streamId');
        await expect(store.readEventStream('safe', 'nested/stream')).rejects.toThrow('Invalid streamId');
        await expect(store.readEventStream('safe', 'valid', -1)).rejects.toThrow('afterSeq');
        await expect(store.readEventStream('safe', 'valid', 0, 0)).rejects.toThrow('limit');
        await expect(store.readEventStream('safe', 'missing')).resolves.toEqual({
            entries: [], latestSeq: 0, hasMore: false, active: false, terminal: false,
        });
    });

    it('rejects traversal identifiers and relative roots', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await expect(store.create({ userId: '../bad', root: tempDir })).rejects.toThrow('Invalid userId');
        await expect(store.create({ userId: 'user', root: tempDir, sessionId: '../bad' })).rejects.toThrow('Invalid sessionId');
        await expect(store.create({ userId: 'user', root: 'relative' })).rejects.toThrow('absolute');
    });

    it('serializes concurrent get() and update()/create() without Windows EPERM rename conflicts', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 'concurrent-a' });
        const ops = Array.from({ length: 40 }, (_, i) => (
            i % 2 === 0
                ? store.get('concurrent-a')
                : store.update('concurrent-a', { status: i % 4 === 1 ? 'running' : 'idle' })
        ));
        await expect(Promise.all(ops)).resolves.toBeDefined();
    });

    it('skips user directories with undecodable names instead of failing the whole listing', async () => {
        const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
        await store.create({ userId: 'user', root: tempDir, sessionId: 's-ok' });
        // 目录名含非法 percent 编码：decodeURIComponent('%zz') 会抛 URIError
        await fs.mkdir(path.join(store.rootDir, 'users', '%zz'), { recursive: true });
        const all = await (store as unknown as {
            readAllSessions(): Promise<Map<string, unknown[]>>;
        }).readAllSessions();
        expect(all.has('user')).toBe(true);
        expect(all.has('%zz')).toBe(false);
    });

    describe('损坏的会话元数据', () => {
        const seedCorrupt = async (store: SessionStore, userId: string, body: string) => {
            await store.create({ userId, root: tempDir, sessionId: `s-${userId}` });
            const dir = path.join(store.rootDir, 'users', encodeURIComponent(userId));
            await fs.writeFile(path.join(dir, 'sessions.json'), body, 'utf8');
            return dir;
        };

        it('JSON 语法损坏时隔离文件并按无会话继续，且保留真实会话目录', async () => {
            const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
            const dir = await seedCorrupt(store, 'user-a', '{not-json');
            const sessions = await store.list('user-a');
            expect(sessions).toEqual([]);
            const entries = await fs.readdir(dir);
            expect(entries.some((name) => name.startsWith('sessions.json.corrupt-'))).toBe(true);
            // reconcileOrphans 必须跳过：目录还在，不能被当作孤儿删除
            const sessionDirs = await fs.readdir(path.join(dir, 'sessions'));
            expect(sessionDirs).toContain('s-user-a');
        });

        it('结构不是数组时同样隔离而非抛出', async () => {
            const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
            const dir = await seedCorrupt(store, 'user-b', JSON.stringify({ sessions: [] }));
            await expect(store.list('user-b')).resolves.toEqual([]);
            const entries = await fs.readdir(dir);
            expect(entries.some((name) => name.startsWith('sessions.json.corrupt-'))).toBe(true);
        });

        it('单个用户损坏不影响其它用户的会话列表', async () => {
            const store = new SessionStore({ rootDir: path.join(tempDir, 'state') });
            await store.create({ userId: 'user-ok', root: tempDir, sessionId: 's-ok' });
            await seedCorrupt(store, 'user-bad', '');
            const okSessions = await store.list('user-ok');
            expect(okSessions.some((session) => session.sessionId === 's-ok')).toBe(true);
            await expect(store.list('user-bad')).resolves.toEqual([]);
            const all = await (store as unknown as {
                readAllSessions(): Promise<Map<string, unknown[]>>;
            }).readAllSessions();
            expect(all.has('user-ok')).toBe(true);
        });

        it('隔离标记持久生效：重启后（新实例）仍跳过孤儿回收', async () => {
            const rootDir = path.join(tempDir, 'state');
            const first = new SessionStore({ rootDir });
            const dir = await seedCorrupt(first, 'user-c', 'oops');
            await first.list('user-c');
            const second = new SessionStore({ rootDir });
            await second.list('user-c');
            const sessionDirs = await fs.readdir(path.join(dir, 'sessions'));
            expect(sessionDirs).toContain('s-user-c');
        });
    });
});
