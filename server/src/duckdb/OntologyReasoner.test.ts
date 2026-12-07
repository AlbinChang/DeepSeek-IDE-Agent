import { DuckDBInstance, type DuckDBConnection } from '@duckdb/node-api';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import type { OntologyIR } from '@/ontology/types.js';
import {
    OntologyReasoner,
    OntologyReasonerError,
    OWL_SAME_AS,
} from '@/duckdb/OntologyReasoner.js';

let instance: DuckDBInstance;
let connection: DuckDBConnection;

const IRI = (name: string): string => `https://example.org/${name}`;

function ontology(): OntologyIR {
    const classPairs: [string, string][] = [
        ['A', 'A1'], ['A', 'A2'], ['A1', 'A2'],
        ['PDomain', 'Entity'], ['ChainDomain', 'Entity'],
    ];
    const propertyPairs: [string, string][] = [
        ['p', 'pSuper'], ['p', 'pTop'], ['pSuper', 'pTop'],
        ['chain2', 'chainParent'],
    ];
    const pairs = (values: [string, string][]): Record<string, string[]> => {
        const result: Record<string, string[]> = {};
        for (const [child, parent] of values) {
            (result[IRI(child)] ??= []).push(IRI(parent));
        }
        return result;
    };
    return {
        classes: [],
        properties: [],
        classAncestors: pairs(classPairs),
        subClassRules: classPairs.map(([subClass, superClass]) => ({
            subClass: IRI(subClass), superClass: IRI(superClass),
        })),
        propertyAncestors: pairs(propertyPairs),
        subPropertyRules: propertyPairs.map(([subProperty, superProperty]) => ({
            subProperty: IRI(subProperty), superProperty: IRI(superProperty),
        })),
        domainRules: [
            { property: IRI('p'), class: IRI('PDomain') },
            { property: IRI('pTop'), class: IRI('TopDomain') },
            { property: IRI('chain2'), class: IRI('ChainDomain') },
        ],
        rangeRules: [
            { property: IRI('p'), class: IRI('PRange') },
            { property: IRI('chain3'), class: IRI('ChainRange') },
        ],
        inverseRules: [
            { property: IRI('inverse'), inverseProperty: IRI('inverseBack') },
            { property: IRI('inverseBack'), inverseProperty: IRI('inverse') },
        ],
        symmetricProperties: [OWL_SAME_AS, IRI('symmetric')],
        transitiveProperties: [OWL_SAME_AS, IRI('transitive')],
        chains: [
            { property: IRI('chain2'), chain: [IRI('p'), IRI('q')] },
            { property: IRI('chain3'), chain: [IRI('p'), IRI('q'), IRI('r')] },
        ],
        diagnostics: [],
        contentHash: 'golden-v1',
        profile: 'dumate-ontology-stable-ir-v1',
        capabilities: {
            classHierarchy: true,
            propertyHierarchy: true,
            equivalence: true,
            domainsAndRanges: true,
            inverseProperties: true,
            symmetricProperties: true,
            transitiveProperties: true,
            propertyChains: true,
            sameAs: true,
            externalTerms: true,
            disjointness: false,
            classExpressions: false,
            negation: false,
        },
    };
}

async function rows(sql: string, params: unknown[] = []): Promise<Record<string, unknown>[]> {
    const reader = await connection.runAndReadAll(sql, params);
    return reader.getRowObjectsJson() as Record<string, unknown>[];
}

async function insertGraph(): Promise<void> {
    const nodes = [
        ['a', 'A'], ['a2', 'X'], ['b', 'B'], ['b2', 'X'], ['c', 'C'], ['d', 'D'],
        ['t1', 'T'], ['t2', 'T'], ['t3', 'T'],
    ];
    const edges = [
        ['a', 'b', 'p'], ['b', 'c', 'q'], ['c', 'd', 'r'],
        ['a', 'b', 'inverse'], ['a', 'b', 'symmetric'],
        ['t1', 't2', 'transitive'], ['t2', 't3', 'transitive'], ['t3', 't3', 'transitive'],
        ['a', 'a2', 'sameAs'], ['b', 'b2', 'sameAs'],
    ];
    for (const [id, type] of nodes) {
        await connection.run('INSERT INTO kg_nodes VALUES (?, ?)', [id, IRI(type)]);
    }
    for (const [src, dst, type] of edges) {
        await connection.run(
            'INSERT INTO kg_edges VALUES (?, ?, ?)',
            [src, dst, type === 'sameAs' ? OWL_SAME_AS : IRI(type)],
        );
    }
}

/** Deliberately naive whole-set reference for a small golden graph only. */
function naiveClosure(ir: OntologyIR): { types: string[]; triples: string[] } {
    const types = new Set<string>();
    const triples = new Set<string>();
    const tripleKey = (src: string, dst: string, type: string): string => `${src}\u0000${dst}\u0000${type}`;
    const typeKey = (node: string, type: string): string => `${node}\u0000${type}`;
    const baseNodes = [['a', 'A'], ['a2', 'X'], ['b', 'B'], ['b2', 'X'], ['c', 'C'], ['d', 'D'],
        ['t1', 'T'], ['t2', 'T'], ['t3', 'T']];
    const baseEdges = [['a', 'b', 'p'], ['b', 'c', 'q'], ['c', 'd', 'r'],
        ['a', 'b', 'inverse'], ['a', 'b', 'symmetric'], ['t1', 't2', 'transitive'],
        ['t2', 't3', 'transitive'], ['t3', 't3', 'transitive'], ['a', 'a2', 'sameAs'],
        ['b', 'b2', 'sameAs']];
    baseNodes.forEach(([node, type]) => types.add(typeKey(node, IRI(type))));
    baseEdges.forEach(([src, dst, type]) => triples.add(tripleKey(src, dst, type === 'sameAs' ? OWL_SAME_AS : IRI(type))));

    for (let iteration = 0; iteration < 100; iteration++) {
        const beforeTypes = types.size;
        const beforeTriples = triples.size;
        const currentTriples = [...triples].map((key) => {
            const [src, dst, type] = key.split('\u0000');
            return { src, dst, type };
        });
        const currentTypes = [...types].map((key) => key.split('\u0000') as [string, string]);
        const addTriple = (src: string, dst: string, type: string): void => {
            if (type !== OWL_SAME_AS || src !== dst) triples.add(tripleKey(src, dst, type));
        };
        for (const edge of currentTriples) {
            ir.subPropertyRules.filter((rule) => rule.subProperty === edge.type)
                .forEach((rule) => addTriple(edge.src, edge.dst, rule.superProperty));
            ir.inverseRules.filter((rule) => rule.property === edge.type)
                .forEach((rule) => addTriple(edge.dst, edge.src, rule.inverseProperty));
            if (ir.symmetricProperties.includes(edge.type)) addTriple(edge.dst, edge.src, edge.type);
            ir.domainRules.filter((rule) => rule.property === edge.type)
                .forEach((rule) => types.add(typeKey(edge.src, rule.class)));
            ir.rangeRules.filter((rule) => rule.property === edge.type)
                .forEach((rule) => types.add(typeKey(edge.dst, rule.class)));
        }
        for (const first of currentTriples) {
            for (const second of currentTriples) {
                if (first.type === second.type && first.dst === second.src
                    && ir.transitiveProperties.includes(first.type)) {
                    addTriple(first.src, second.dst, first.type);
                }
            }
        }
        for (const chain of ir.chains) {
            const walk = (position: number, src: string, dst: string): void => {
                if (position === chain.chain.length) {
                    addTriple(src, dst, chain.property);
                    return;
                }
                currentTriples.filter((edge) => edge.src === dst && edge.type === chain.chain[position])
                    .forEach((edge) => walk(position + 1, src, edge.dst));
            };
            currentTriples.filter((edge) => edge.type === chain.chain[0])
                .forEach((edge) => walk(1, edge.src, edge.dst));
        }
        const sameEdges = currentTriples.filter((edge) => edge.type === OWL_SAME_AS);
        for (const same of sameEdges) {
            for (const [node, type] of currentTypes) {
                if (same.src === node) types.add(typeKey(same.dst, type));
                if (same.dst === node) types.add(typeKey(same.src, type));
            }
            for (const edge of currentTriples) {
                if (edge.type === OWL_SAME_AS) continue;
                if (same.src === edge.src) addTriple(same.dst, edge.dst, edge.type);
                if (same.dst === edge.src) addTriple(same.src, edge.dst, edge.type);
                if (same.src === edge.dst) addTriple(edge.src, same.dst, edge.type);
                if (same.dst === edge.dst) addTriple(edge.src, same.src, edge.type);
            }
        }
        for (const [node, type] of currentTypes) {
            ir.subClassRules.filter((rule) => rule.subClass === type)
                .forEach((rule) => types.add(typeKey(node, rule.superClass)));
        }
        if (types.size === beforeTypes && triples.size === beforeTriples) break;
    }
    return {
        types: [...types].sort(),
        triples: [...triples].sort(),
    };
}

async function published(buildId: string): Promise<{ types: string[]; triples: string[] }> {
    const typeRows = await rows(
        'SELECT node_id, type FROM kg_reason_types WHERE build_id = ? ORDER BY node_id, type',
        [buildId],
    );
    const tripleRows = await rows(
        'SELECT src, dst, type FROM kg_reason_triples WHERE build_id = ? ORDER BY src, dst, type',
        [buildId],
    );
    return {
        types: typeRows.map((row) => `${row.node_id}\u0000${row.type}`),
        triples: tripleRows.map((row) => `${row.src}\u0000${row.dst}\u0000${row.type}`),
    };
}

async function sourceSnapshot(): Promise<{ nodes: unknown[]; edges: unknown[] }> {
    return {
        nodes: await rows('SELECT * FROM kg_nodes ORDER BY id'),
        edges: await rows('SELECT * FROM kg_edges ORDER BY src, dst, type'),
    };
}

beforeAll(async () => {
    instance = await DuckDBInstance.create(':memory:');
    connection = await instance.connect();
    await connection.run('CREATE TABLE kg_nodes (id VARCHAR PRIMARY KEY, type VARCHAR NOT NULL)');
    await connection.run('CREATE TABLE kg_edges (src VARCHAR, dst VARCHAR, type VARCHAR, PRIMARY KEY(src,dst,type))');
    await connection.run(`CREATE TABLE kg_reason_types (
        build_id VARCHAR, node_id VARCHAR, type VARCHAR,
        is_inferred BOOLEAN, rule_id VARCHAR
    )`);
    await connection.run(`CREATE TABLE kg_reason_triples (
        build_id VARCHAR, src VARCHAR, dst VARCHAR, type VARCHAR,
        is_inferred BOOLEAN, rule_id VARCHAR
    )`);
});

beforeEach(async () => {
    await connection.run('DELETE FROM kg_reason_types');
    await connection.run('DELETE FROM kg_reason_triples');
    await connection.run('DELETE FROM kg_edges');
    await connection.run('DELETE FROM kg_nodes');
    await insertGraph();
});

afterAll(async () => {
    connection.closeSync();
    instance.closeSync();
});

describe('OntologyReasoner', () => {
    it('matches a naive full-set reference for the joint golden closure', async () => {
        const ir = ontology();
        const stats = await new OntologyReasoner(connection).materialize({ buildId: 'golden', ontology: ir });
        const actual = await published('golden');
        const expected = naiveClosure(ir);
        expect(actual).toEqual(expected);
        expect(stats.base).toEqual({ types: 9, triples: 10 });
        expect(stats.totalTypes).toBe(expected.types.length);
        expect(stats.totalTriples).toBe(expected.triples.length);
        expect(stats.derivedTypes).toBe(stats.totalTypes - stats.baseTypes);
        expect(stats.derivedTriples).toBe(stats.totalTriples - stats.baseTriples);
        expect(stats.iterations).toBeGreaterThan(1);
        expect(stats.rounds).toHaveLength(stats.iterations);
        expect(stats.rounds.reduce((sum, round) => sum + round.types, 0)).toBe(stats.derivedTypes);
        expect(stats.rounds.reduce((sum, round) => sum + round.triples, 0)).toBe(stats.derivedTriples);

        // Explicit golden landmarks: multi-level closure, both chains, derived
        // domain/range, transitive self-loop de-duplication and sameAs joins.
        expect(actual.types).toContain(`a\u0000${IRI('A2')}`);
        expect(actual.types).toContain(`a2\u0000${IRI('Entity')}`);
        expect(actual.types).toContain(`d\u0000${IRI('ChainRange')}`);
        expect(actual.triples).toContain(`a\u0000c\u0000${IRI('chain2')}`);
        expect(actual.triples).toContain(`a\u0000d\u0000${IRI('chain3')}`);
        expect(actual.triples).toContain(`a2\u0000b2\u0000${IRI('pTop')}`);
        expect(actual.triples).toContain(`t1\u0000t3\u0000${IRI('transitive')}`);
        expect(actual.triples).toContain(`t3\u0000t3\u0000${IRI('transitive')}`);
        expect(actual.triples).toContain(`b\u0000a\u0000${IRI('inverseBack')}`);
        expect(actual.triples).toContain(`b\u0000a\u0000${IRI('symmetric')}`);
        expect(actual.triples.filter((key) => key === `t3\u0000t3\u0000${IRI('transitive')}`)).toHaveLength(1);
        expect(actual.triples.some((key) => key.startsWith('a\u0000a\u0000') && key.endsWith(OWL_SAME_AS))).toBe(false);

        const inferred = await rows(
            'SELECT count(*)::INTEGER AS count FROM kg_reason_types WHERE is_inferred AND rule_id IS NULL',
        );
        expect(Number(inferred[0].count)).toBe(0);
    });

    it('is idempotent, keeps source tables unchanged and drops temporary tables', async () => {
        const before = await sourceSnapshot();
        const reasoner = new OntologyReasoner(connection);
        const first = await reasoner.materialize({ buildId: 'repeat', ontology: ontology() });
        const publishedFirst = await rows(
            'SELECT * FROM kg_reason_types WHERE build_id = ? ORDER BY node_id, type', ['repeat'],
        );
        const second = await reasoner.reason({ buildId: 'repeat', ontology: ontology() });
        const publishedSecond = await rows(
            'SELECT * FROM kg_reason_types WHERE build_id = ? ORDER BY node_id, type', ['repeat'],
        );
        expect(publishedSecond).toEqual(publishedFirst);
        expect(second.total).toEqual(first.total);
        expect(await sourceSnapshot()).toEqual(before);
        const temporary = await rows(
            `SELECT count(*)::INTEGER AS count FROM duckdb_tables()
             WHERE temporary AND table_name LIKE 'kg_reason_%'`,
        );
        expect(Number(temporary[0].count)).toBe(0);
    });

    it('does not publish partial results on any budget failure or cancellation', async () => {
        await new OntologyReasoner(connection).materialize({ buildId: 'safe', ontology: ontology() });
        const before = await published('safe');
        const sourceBefore = await sourceSnapshot();
        const controller = new AbortController();
        controller.abort();
        const failures: { options: Record<string, unknown>; code: string }[] = [
            { options: { maxIterations: 0 }, code: 'ITERATION_LIMIT_EXCEEDED' },
            { options: { maxTotalTypes: 10 }, code: 'TYPE_BUDGET_EXCEEDED' },
            { options: { maxTotalTriples: 11 }, code: 'TRIPLE_BUDGET_EXCEEDED' },
            { options: { maxElapsedMs: 0 }, code: 'ELAPSED_TIME_EXCEEDED' },
            { options: { signal: controller.signal }, code: 'ABORTED' },
        ];
        for (const failure of failures) {
            let thrown: unknown;
            try {
                await new OntologyReasoner(connection).materialize({
                    buildId: 'safe', ontology: ontology(), ...failure.options,
                });
            } catch (error) {
                thrown = error;
            }
            expect(thrown).toBeInstanceOf(OntologyReasonerError);
            expect(thrown).toMatchObject({ code: failure.code });
            expect(await published('safe')).toEqual(before);
            expect(await sourceSnapshot()).toEqual(sourceBefore);
        }
    });

    it('binds buildId as a value rather than interpolating SQL', async () => {
        const buildId = "build'; DROP TABLE kg_nodes; --";
        await new OntologyReasoner(connection).materialize({ buildId, ontology: ontology() });
        expect((await published(buildId)).types.length).toBeGreaterThan(9);
        const nodes = await rows('SELECT count(*)::INTEGER AS count FROM kg_nodes');
        expect(Number(nodes[0].count)).toBe(9);
    });
});
