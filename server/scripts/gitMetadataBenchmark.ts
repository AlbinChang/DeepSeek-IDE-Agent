import { porcelainStatusTokens, reducePorcelainStatus } from '../src/services/GitStatusMetadata.js';

const CODES = ['M ', ' M', 'MM', '??', 'UU'] as const;

function numberArg(name: string, fallback: number): number {
    const prefix = `--${name}=`;
    const value = process.argv.find(argument => argument.startsWith(prefix));
    if (!value) return fallback;
    const parsed = Number(value.slice(prefix.length));
    if (!Number.isSafeInteger(parsed) || parsed <= 0) throw new Error(`${prefix} must be a positive integer`);
    return parsed;
}

function* generateChunks(total: number, chunkSize: number): Generator<string> {
    for (let base = 0; base < total; base += chunkSize) {
        const records = new Array<string>(Math.min(chunkSize, total - base));
        for (let offset = 0; offset < records.length; offset++) {
            const index = base + offset;
            records[offset] = `${CODES[index % CODES.length]} file-${index}.txt\0`;
        }
        yield records.join('');
    }
}

const entries = numberArg('entries', 10_000_000);
const chunkSize = numberArg('chunk-size', 1000);
const pageOffset = numberArg('page-offset', entries - 64);
const pageLimit = numberArg('page-limit', 64);
let peakRss = process.memoryUsage().rss;
const sampler = setInterval(() => { peakRss = Math.max(peakRss, process.memoryUsage().rss); }, 10);
const heapBefore = process.memoryUsage().heapUsed;
const started = process.hrtime.bigint();
const result = reducePorcelainStatus(
    porcelainStatusTokens(generateChunks(entries, chunkSize)),
    { offset: pageOffset, limit: pageLimit },
);
const elapsedMs = Number(process.hrtime.bigint() - started) / 1e6;
clearInterval(sampler);
const heapAfter = process.memoryUsage().heapUsed;
if (result.totalChanges !== entries) throw new Error(`Count mismatch: ${result.totalChanges} !== ${entries}`);

// elapsedMs is wall time of the production reducer; peakRss is a 10 ms sampled
// process maximum; heapDeltaMiB is before/after JS heap, not a precise peak.
// throughput includes generation, chunk splitting, grouping, counting and paging.
console.log(JSON.stringify({
    entries,
    chunkSize,
    page: { offset: pageOffset, limit: pageLimit, materialized: result.changes.length },
    elapsedMs: Number(elapsedMs.toFixed(2)),
    throughputEntriesPerSecond: Math.round(entries / (elapsedMs / 1000)),
    peakRssMiB: Number((peakRss / 1048576).toFixed(2)),
    heapDeltaMiB: Number(((heapAfter - heapBefore) / 1048576).toFixed(2)),
    groups: result.groups,
}, null, 2));
