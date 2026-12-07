import { EventEmitter } from 'node:events';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { GitSpawn, streamGitStatusPage } from '@/services/GitStatusPage.js';

const TOTAL = 10_000_000;
const CODES = ['M ', ' M', 'MM', 'UU'] as const;

class SyntheticStatusStream extends Readable {
    private emitted = 0;
    private headerPending = true;

    override _read(): void {
        if (this.headerPending) {
            this.headerPending = false;
            this.push('## main...origin/main [ahead 1]\0');
            return;
        }
        if (this.emitted >= TOTAL) {
            this.push(null);
            return;
        }
        const size = Math.min(1000, TOTAL - this.emitted);
        const records = new Array<string>(size);
        for (let index = 0; index < size; index++) {
            const sequence = this.emitted + index;
            records[index] = `${CODES[sequence % CODES.length]} file-${sequence}.txt\0`;
        }
        this.emitted += size;
        this.push(records.join(''));
    }
}

function syntheticSpawn(createStatus: () => Readable): GitSpawn {
    return ((_command: string, args: readonly string[]) => {
        const isStatus = args[2] === 'status';
        const stdout = isStatus ? createStatus() : Readable.from(['']);
        const child = Object.assign(new EventEmitter(), {
            stdout,
            stderr: Readable.from(['']),
        });
        setImmediate(() => child.emit('close', 0));
        return child;
    }) as unknown as GitSpawn;
}

describe('Git status streaming scalability', () => {
    it('runs ten million records through real parsing, reduction, paging and full revision with bounded memory', async () => {
        const heapBefore = process.memoryUsage().heapUsed;
        let heartbeatCount = 0;
        let maxHeartbeatGapMs = 0;
        let previousHeartbeat = performance.now();
        const heartbeat = setInterval(() => {
            const now = performance.now();
            maxHeartbeatGapMs = Math.max(maxHeartbeatGapMs, now - previousHeartbeat);
            previousHeartbeat = now;
            heartbeatCount++;
        }, 25);
        const started = performance.now();
        let statusScans = 0;
        const statusScanDurationsMs: number[] = [];
        try {
            const result = await streamGitStatusPage({
                repoRoot: '/synthetic',
                headHash: 'a'.repeat(40),
                operation: 'none',
                offset: TOTAL - 64,
                limit: 64,
                spawnGit: syntheticSpawn(() => {
                    statusScans++;
                    const scanStarted = performance.now();
                    const stream = new SyntheticStatusStream();
                    stream.once('end', () => statusScanDurationsMs.push(performance.now() - scanStarted));
                    return stream;
                }),
            });
            const elapsedMs = performance.now() - started;
            const heapDeltaMiB = (process.memoryUsage().heapUsed - heapBefore) / 1024 / 1024;
            const metrics = {
                records: result.page.totalChanges,
                statusScans,
                parsedRecords: result.page.totalChanges * statusScans,
                elapsedMs: Number(elapsedMs.toFixed(1)),
                primaryStatusScanMs: Number((statusScanDurationsMs[0] || 0).toFixed(1)),
                verificationStatusScanMs: Number((statusScanDurationsMs[1] || 0).toFixed(1)),
                verificationTimeShare: Number((((statusScanDurationsMs[1] || 0) / elapsedMs) * 100).toFixed(1)),
                recordsPerSecond: Math.round(TOTAL / (elapsedMs / 1000)),
                heapDeltaMiB: Number(heapDeltaMiB.toFixed(1)),
                heartbeatCount,
                maxHeartbeatGapMs: Number(maxHeartbeatGapMs.toFixed(1)),
                materializedChanges: result.snapshot.changes.length,
            };
            console.info(`[git-status-10m] ${JSON.stringify(metrics)}`);

            expect(statusScans).toBe(2);
            expect(result.page).toEqual({ offset: TOTAL - 64, limit: 64, totalChanges: TOTAL, hasMore: false });
            expect(result.snapshot.changes).toHaveLength(64);
            expect(result.snapshot.changes[0].path).toBe(`file-${TOTAL - 64}.txt`);
            expect(result.snapshot.changes[63].path).toBe(`file-${TOTAL - 1}.txt`);
            expect(result.snapshot.groupCounts).toEqual({
                conflicted: 2_500_000,
                staged: 5_000_000,
                unstaged: 5_000_000,
                untracked: 0,
            });
            expect(result.snapshot.structureRevision).toMatch(/^[a-f0-9]{64}$/);
            expect(result.snapshot.revision).toMatch(/^[a-f0-9]{64}$/);
            expect(heartbeatCount).toBeGreaterThan(0);
            expect(maxHeartbeatGapMs).toBeLessThan(500);
            expect(heapDeltaMiB).toBeLessThan(128);
        } finally {
            clearInterval(heartbeat);
        }
    }, 120_000);
});
