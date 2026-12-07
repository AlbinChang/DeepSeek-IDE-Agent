import { performance } from 'node:perf_hooks';

import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';

import { OntologyReasoner, type OntologyReasonerStats } from '@/duckdb/OntologyReasoner.js';
import { compileOntology } from '@/ontology/OntologyCompiler.js';
import type { OntologyIR } from '@/ontology/types.js';

const IRI = (name: string): string => `https://benchmark.example/${name}`;
const NODE_PREFIX = 'urn:benchmark:node:';
const NODE = (index: number): string => `${NODE_PREFIX}${index}`;
const rssMiB = (): number => Number((process.memoryUsage().rss / 1024 / 1024).toFixed(2));

function compiledBenchmarkOntology(): OntologyIR {
    const namedClasses = (names: string[]): Record<string, unknown>[] => names.map((name) => {
        const parent = name === 'Seed' ? 'Level1'
            : name === 'Level1' ? 'Level2'
                : name === 'Level2' ? 'Root'
                    : name === 'Root' ? undefined : 'Root';
        return { id: IRI(name), ...(parent ? { subClassOf: [IRI(parent)] } : {}) };
    });
    const property = (
        name: string,
        extra: Record<string, unknown> = {},
    ): Record<string, unknown> => ({ id: IRI(name), kind: 'object', ...extra });

    const started = performance.now();
    const ir = compileOntology({
        ontologyId: IRI('ontology'),
        version: '1',
        classes: namedClasses([
            'Seed', 'Level1', 'Level2', 'Root', 'Domain', 'Range',
            'TopDomain', 'TopRange', 'ChainDomain', 'ChainRange',
        ]),
        properties: [
            property('p', {
                subPropertyOf: [IRI('pSuper')], domain: [IRI('Domain')], range: [IRI('Range')],
            }),
            property('pSuper', { subPropertyOf: [IRI('pTop')] }),
            property('pTop', { domain: [IRI('TopDomain')], range: [IRI('TopRange')] }),
            property('q', { inverseOf: [IRI('qBack')] }),
            property('qBack'),
            property('chain', {
                subPropertyOf: [IRI('chainSuper')], chain: [IRI('p'), IRI('q')],
                domain: [IRI('ChainDomain')], range: [IRI('ChainRange')],
            }),
            property('chainSuper'),
        ],
    });
    expect(ir.diagnostics.filter((diagnostic) => diagnostic.severity === 'error')).toEqual([]);
    expect(ir.subClassRules.length).toBeGreaterThan(2);
    expect(ir.chains).toEqual([{ property: IRI('chain'), chain: [IRI('p'), IRI('q')] }]);
    Object.assign(ir, { benchmarkCompileMs: performance.now() - started });
    return ir;
}

async function rows(
    connection: DuckDBConnection,
    sql: string,
    params: unknown[] = [],
): Promise<Record<string, unknown>[]> {
    const reader = await connection.runAndReadAll(sql, params);
    return reader.getRowObjectsJson() as Record<string, unknown>[];
}

async function generateGraph(connection: DuckDBConnection, size: number): Promise<void> {
    await connection.run('CREATE TABLE kg_nodes (id VARCHAR PRIMARY KEY, type VARCHAR NOT NULL)');
    await connection.run('CREATE TABLE kg_edges (src VARCHAR, dst VARCHAR, type VARCHAR, PRIMARY KEY(src, dst, type))');
    await connection.run(`CREATE TABLE kg_reason_types (
        build_id VARCHAR, node_id VARCHAR, type VARCHAR,
        is_inferred BOOLEAN, rule_id VARCHAR
    )`);
    await connection.run(`CREATE TABLE kg_reason_triples (
        build_id VARCHAR, src VARCHAR, dst VARCHAR, type VARCHAR,
        is_inferred BOOLEAN, rule_id VARCHAR
    )`);

    // All bulk data stays in DuckDB; JavaScript only supplies scalar parameters.
    await connection.run(
        `INSERT INTO kg_nodes
         SELECT ? || i::VARCHAR, ?
         FROM range(0, ?, 1) AS r(i)`,
        [NODE_PREFIX, IRI('Seed'), size],
    );
    await connection.run(
        `INSERT INTO kg_edges
         SELECT ? || i::VARCHAR,
                ? || ((i + 1) % ?)::VARCHAR, ?
         FROM range(0, ?, 1) AS r(i)`,
        [NODE_PREFIX, NODE_PREFIX, size, IRI('p'), size],
    );
    await connection.run(
        `INSERT INTO kg_edges
         SELECT ? || ((i + 1) % ?)::VARCHAR,
                ? || ((i + 2) % ?)::VARCHAR, ?
         FROM range(0, ?, 1) AS r(i)`,
        [NODE_PREFIX, size, NODE_PREFIX, size, IRI('q'), size],
    );
}

async function sourceDigest(connection: DuckDBConnection): Promise<unknown> {
    const result = await rows(connection, `SELECT
        (SELECT count(*)::INTEGER FROM kg_nodes) AS node_count,
        (SELECT md5(string_agg(id || '|' || type, ',' ORDER BY id)) FROM kg_nodes) AS node_digest,
        (SELECT count(*)::INTEGER FROM kg_edges) AS edge_count,
        (SELECT md5(string_agg(src || '|' || dst || '|' || type, ',' ORDER BY src, dst, type))
         FROM kg_edges) AS edge_digest`);
    return result[0];
}

async function factDistribution(
    connection: DuckDBConnection,
    buildId: string,
    table: 'kg_reason_types' | 'kg_reason_triples',
): Promise<Record<string, unknown>[]> {
    return rows(connection, `SELECT type, is_inferred, count(*)::INTEGER AS count
        FROM ${table} WHERE build_id = ? GROUP BY type, is_inferred ORDER BY type, is_inferred`, [buildId]);
}

function expectedDistribution(names: string[], inferredNames: string[], size: number): unknown[] {
    return [
        ...names.map((type) => ({ type: IRI(type), is_inferred: false, count: size })),
        ...inferredNames.map((type) => ({ type: IRI(type), is_inferred: true, count: size })),
    ].sort((a, b) => String(a.type).localeCompare(String(b.type)) || Number(a.is_inferred) - Number(b.is_inferred));
}

function logRun(
    label: string,
    size: number,
    ir: OntologyIR,
    stats: OntologyReasonerStats,
    wallMs: number,
    run: number,
    phases: { verificationMs: number; sourceDigestMs: number },
): void {
    console.log(`[OntologyReasoner benchmark] ${JSON.stringify({
        label,
        run,
        individuals: size,
        compileMs: Number((ir as OntologyIR & { benchmarkCompileMs?: number }).benchmarkCompileMs?.toFixed(2)),
        materializationMs: stats.elapsedMs,
        wallMs: Number(wallMs.toFixed(2)),
        verificationMs: Number(phases.verificationMs.toFixed(2)),
        sourceDigestMs: Number(phases.sourceDigestMs.toFixed(2)),
        iterations: stats.iterations,
        rounds: stats.rounds,
        facts: {
            baseTypes: stats.baseTypes,
            derivedTypes: stats.derivedTypes,
            totalTypes: stats.totalTypes,
            baseTriples: stats.baseTriples,
            derivedTriples: stats.derivedTriples,
            totalTriples: stats.totalTriples,
        },
        rssMiB: rssMiB(),
    })}`);
}

async function verifyClosure(
    connection: DuckDBConnection,
    size: number,
    buildId: string,
    stats: OntologyReasonerStats,
): Promise<void> {
    expect(stats.base).toEqual({ types: size, triples: size * 2 });
    expect(stats.derived).toEqual({ types: size * 9, triples: size * 5 });
    expect(stats.total).toEqual({ types: size * 10, triples: size * 7 });
    expect(stats.iterations).toBe(2);
    expect(stats.rounds).toHaveLength(stats.iterations);
    expect(stats.rounds.reduce((sum, round) => sum + round.types, 0)).toBe(stats.derivedTypes);
    expect(stats.rounds.reduce((sum, round) => sum + round.triples, 0)).toBe(stats.derivedTriples);

    const expectedTypes = expectedDistribution(
        ['Seed'],
        ['Level1', 'Level2', 'Root', 'Domain', 'Range', 'TopDomain', 'TopRange', 'ChainDomain', 'ChainRange'],
        size,
    );
    const expectedTriples = expectedDistribution(
        ['p', 'q'], ['pSuper', 'pTop', 'qBack', 'chain', 'chainSuper'], size,
    );
    expect(await factDistribution(connection, buildId, 'kg_reason_types')).toEqual(expectedTypes);
    expect(await factDistribution(connection, buildId, 'kg_reason_triples')).toEqual(expectedTriples);

    const uniqueness = await rows(connection, `SELECT
        (SELECT count(*)::INTEGER FROM (SELECT DISTINCT node_id, type FROM kg_reason_types WHERE build_id = ?))
            AS distinct_types,
        (SELECT count(*)::INTEGER FROM (SELECT DISTINCT src, dst, type FROM kg_reason_triples WHERE build_id = ?))
            AS distinct_triples`, [buildId, buildId]);
    expect(uniqueness[0]).toEqual({ distinct_types: size * 10, distinct_triples: size * 7 });

    const landmarks = await rows(connection, `SELECT
        (SELECT count(*)::INTEGER FROM kg_reason_types
            WHERE build_id = ? AND node_id = ? AND type = ? AND is_inferred) AS multi_level_type,
        (SELECT count(*)::INTEGER FROM kg_reason_types
            WHERE build_id = ? AND node_id = ? AND type = ? AND is_inferred) AS derived_domain,
        (SELECT count(*)::INTEGER FROM kg_reason_triples
            WHERE build_id = ? AND src = ? AND dst = ? AND type = ? AND is_inferred) AS two_step_chain,
        (SELECT count(*)::INTEGER FROM kg_reason_triples
            WHERE build_id = ? AND src = ? AND dst = ? AND type = ? AND is_inferred) AS inverse_edge`, [
        buildId, NODE(0), IRI('Level2'),
        buildId, NODE(0), IRI('TopDomain'),
        buildId, NODE(0), NODE(2), IRI('chain'),
        buildId, NODE(2), NODE(1), IRI('qBack'),
    ]);
    expect(landmarks[0]).toEqual({
        multi_level_type: 1, derived_domain: 1, two_step_chain: 1, inverse_edge: 1,
    });
}

async function runBenchmark(label: string, size: number): Promise<void> {
    const instance = await DuckDBInstance.create(':memory:');
    const connection = await instance.connect();
    const initialRssMiB = rssMiB();
    try {
        const ir = compiledBenchmarkOntology();
        const generationStarted = performance.now();
        await generateGraph(connection, size);
        const sourceBefore = await sourceDigest(connection);
        expect(sourceBefore).toMatchObject({ node_count: size, edge_count: size * 2 });
        console.log(`[OntologyReasoner benchmark] ${JSON.stringify({
            label, individuals: size, generationMs: Number((performance.now() - generationStarted).toFixed(2)),
            initialRssMiB, afterGenerationRssMiB: rssMiB(),
            rules: {
                classes: ir.subClassRules.length,
                properties: ir.subPropertyRules.length,
                domains: ir.domainRules.length,
                ranges: ir.rangeRules.length,
                inverses: ir.inverseRules.length,
                chains: ir.chains.length,
            },
        })}`);

        const reasoner = new OntologyReasoner(connection);
        const buildId = `benchmark-${label}`;
        const firstStarted = performance.now();
        const first = await reasoner.materialize({
            buildId, ontology: ir, maxIterations: 20,
            maxTotalTypes: size * 10, maxTotalTriples: size * 7, maxElapsedMs: 570_000,
        });
        const firstWallMs = performance.now() - firstStarted;
        const firstVerificationStarted = performance.now();
        await verifyClosure(connection, size, buildId, first);
        const firstVerificationMs = performance.now() - firstVerificationStarted;
        const firstDigestStarted = performance.now();
        expect(await sourceDigest(connection)).toEqual(sourceBefore);
        logRun(label, size, ir, first, firstWallMs, 1, {
            verificationMs: firstVerificationMs,
            sourceDigestMs: performance.now() - firstDigestStarted,
        });

        const secondStarted = performance.now();
        const second = await reasoner.reason({
            buildId, ontology: ir, maxIterations: 20,
            maxTotalTypes: size * 10, maxTotalTriples: size * 7, maxElapsedMs: 570_000,
        });
        const secondWallMs = performance.now() - secondStarted;
        const secondVerificationStarted = performance.now();
        await verifyClosure(connection, size, buildId, second);
        expect(second.total).toEqual(first.total);
        expect(second.rounds.map(({ iteration, types, triples }) => ({ iteration, types, triples })))
            .toEqual(first.rounds.map(({ iteration, types, triples }) => ({ iteration, types, triples })));
        const secondVerificationMs = performance.now() - secondVerificationStarted;
        const secondDigestStarted = performance.now();
        expect(await sourceDigest(connection)).toEqual(sourceBefore);
        logRun(label, size, ir, second, secondWallMs, 2, {
            verificationMs: secondVerificationMs,
            sourceDigestMs: performance.now() - secondDigestStarted,
        });
    } finally {
        connection.closeSync();
        instance.closeSync();
    }
}

describe('OntologyReasoner reproducible bulk benchmark', () => {
    it('smoke: checks exact closure counts on a small SQL-generated graph', async () => {
        await runBenchmark('smoke', 128);
    }, 120_000);

    it.runIf(process.env.KG_ONTOLOGY_BENCH === '1')(
        'million: materializes exactly 1,000,000 individuals twice with idempotent output',
        async () => {
            await runBenchmark('million', 1_000_000);
        },
        600_000,
    );
});
