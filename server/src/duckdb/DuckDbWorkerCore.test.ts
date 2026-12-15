import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DuckDbWorkerCore } from '@/duckdb/DuckDbWorkerCore.js';
let tempRoot: string;
let workspaceRoot: string;
let core: DuckDbWorkerCore;
async function createIsolatedCore(prefix: string): Promise<{ core: DuckDbWorkerCore;
    root: string;
    dir: string;
}> { const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
    const root = path.join(dir, 'workspace');
    await fs.mkdir(path.join(root, '.duckdb'), { recursive: true });
    const isolated = new DuckDbWorkerCore();
    await isolated.open({ dbPath: path.join(root, '.duckdb', 'kg.duckdb'), workspaceRoot: root,
        tempDir: path.join(root, '.duckdb', 'tmp'), memoryLimitMb: 256, threads: 1, });
    return { core: isolated, root, dir };
}
beforeAll(async () => { tempRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-core-test-'));
    workspaceRoot = path.join(tempRoot, 'workspace');
    await fs.mkdir(path.join(workspaceRoot, '.duckdb'), { recursive: true });
    core = new DuckDbWorkerCore();
    await core.open({ dbPath: path.join(workspaceRoot, '.duckdb', 'kg.duckdb'), workspaceRoot,
        tempDir: path.join(workspaceRoot, '.duckdb', 'tmp'), memoryLimitMb: 512, threads: 2, });
});
afterAll(async () => { await core.close();
    await fs.rm(tempRoot, { recursive: true, force: true });
});
describe('DuckDbWorkerCore ontology integration', () => {
    const iri = (name: string): string => `https://example.org/${name}`;
    const document = { ontologyId: iri('ontology'), version: '1', classes: [{ id: iri('Entity') },
            { id: iri('Person'), subClassOf: [iri('Entity')] }, { id: iri('Organization') },], properties: [{
                id: iri('worksAt'), kind: 'object', domain: [iri('Person')], range: [iri('Organization')], }], };
    it('supports model CRUD, compilation, materialization, filters, cache and stale detection', async () => {
        const isolated = await createIsolatedCore('kg-ontology-core-');
        try { const c = isolated.core;
            expect(Number((await c.stats() as any).graphRevision)).toBe(0);
            await c.upsert({ nodes: [{ id: 'alice', type: iri('Person') }, { id: 'acme', type: iri('Organization') }],
                edges: [{ src: 'alice', dst: 'acme', type: iri('worksAt') }], });
            const before = await c.query({ sql: 'SELECT * FROM kg_nodes ORDER BY id' });
            const beforeEdges = await c.query({ sql: 'SELECT * FROM kg_edges ORDER BY src, dst, type' });
            await c.model({ action: 'put', modelId: 'hr', document });
            await expect(c.model({ action: 'put', modelId: 'hr', document })).rejects.toThrow(/confirm/);
            const got = await c.model({ action: 'get', modelId: 'hr' }) as any;
            expect(got.document).toEqual(document);
            expect((await c.model({ action: 'list' }) as any).models).toHaveLength(1);
            await expect(c.model({ action: 'put', modelId: 'too-large', document: { text: 'x'.repeat(2 * 1024 * 1024) },
            })).rejects.toMatchObject({ code: 'LIMIT_EXCEEDED' });
            const compiled = await c.compile({ modelId: 'hr' }) as any;
            expect(compiled).toMatchObject({ ok: true, status: 'compiled', graphRevision: 1 });
            expect(compiled.ontologyHash).toMatch(/^[a-f0-9]{64}$/);
            expect(compiled.capabilities.classHierarchy).toBe(true);
            const reasoned = await c.reason({ buildId: compiled.buildId, includeAsserted: false }) as any;
            expect(reasoned.cacheHit).toBe(false);
            expect(reasoned.types).toEqual(expect.arrayContaining([
                expect.objectContaining({ nodeId: 'alice', type: iri('Entity'), inferred: true, rule_id: expect.any(String) }),
            ]));
            expect(reasoned.triples).toEqual([]);
            expect(reasoned.stats.derivedTypes).toBe(1);
            expect((await c.query({ sql: 'SELECT * FROM kg_nodes ORDER BY id' }) as any).rows).toEqual((before as any).rows);
            expect((await c.query({ sql: 'SELECT * FROM kg_edges ORDER BY src, dst, type' }) as any).rows).toEqual((beforeEdges as any).rows);
            const cached = await c.reason({
                buildId: compiled.buildId, includeAsserted: false, nodeIds: ['alice'], maxRows: 1, }) as any;
            expect(cached.cacheHit).toBe(true);
            expect(cached.types).toHaveLength(1);
            expect(cached.filtered.types).toBe(1);
            expect(cached.truncated.types).toBe(false);
            await c.upsert({ nodes: [{ id: 'new-node', type: iri('Entity') }] });
            await expect(c.reason({ buildId: compiled.buildId })).rejects.toMatchObject({ code: 'STALE_BUILD' });
            await expect(c.model({ action: 'delete', modelId: 'hr' })).rejects.toThrow(/confirm/);
            const deleted = await c.model({ action: 'delete', modelId: 'hr', confirm: true }) as any;
            expect(deleted.deletedBuilds).toBe(1);
            expect(deleted.deletedTypes).toBeGreaterThan(0);
            const derived = await c.query({
                sql: 'SELECT count(*)::INTEGER AS c FROM kg_reason_types WHERE build_id = ?', params: [compiled.buildId],
            }) as any;
            expect(Number(derived.rows[0].c)).toBe(0);
        } finally { await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });
    it('persists invalid and strict-warning builds as not ok and rejects them for reasoning', async () => {
        const isolated = await createIsolatedCore('kg-ontology-invalid-');
        try { const c = isolated.core;
            await c.model({ action: 'put', modelId: 'invalid', document: { classes: 'bad' } });
            const invalid = await c.compile({ modelId: 'invalid' }) as any;
            expect(invalid.ok).toBe(false);
            expect(invalid.status).toBe('failed');
            expect(invalid.diagnostics.length).toBeGreaterThan(0);
            await expect(c.reason({ buildId: invalid.buildId })).rejects.toMatchObject({ code: 'BUILD_NOT_OK' });
            await c.model({ action: 'put', modelId: 'warning',
                document: { ...document, classes: [...document.classes, { id: iri('Local'), subClassOf: [iri('External')] }] },
            });
            const warning = await c.compile({ modelId: 'warning' }) as any;
            expect(warning).toMatchObject({ ok: true, warningCount: 1 });
            const strict = await c.compile({ modelId: 'warning', strict: true }) as any;
            expect(strict).toMatchObject({ ok: false, status: 'failed', warningCount: 1 });
        } finally { await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });
    it('reuses reasoner cancellation and budgets without publishing partial facts', async () => {
        const isolated = await createIsolatedCore('kg-ontology-budget-');
        try { const c = isolated.core;
            await c.upsert({ nodes: [{ id: 'a', type: iri('Person') }] });
            await c.model({ action: 'put', modelId: 'budget', document });
            const compiled = await c.compile({ modelId: 'budget' }) as any;
            const controller = new AbortController();
            controller.abort();
            await expect(c.reason({ buildId: compiled.buildId }, controller.signal))
                .rejects.toMatchObject({ code: 'ABORTED' });
            await expect(c.reason({ buildId: compiled.buildId, maxTotalTypes: 0 }))
                .rejects.toMatchObject({ code: 'TYPE_BUDGET_EXCEEDED' });
            const facts = await c.query({
                sql: 'SELECT count(*)::INTEGER AS c FROM kg_reason_types WHERE build_id = ?', params: [compiled.buildId],
            }) as any;
            expect(Number(facts.rows[0].c)).toBe(0);
            expect((await c.reason({ buildId: compiled.buildId }) as any).ok).toBe(true);
        } finally { await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });
    it('increments graph_revision atomically for upsert, import/replace, merge and delete', async () => {
        const isolated = await createIsolatedCore('kg-revision-core-');
        try { const c = isolated.core;
            expect(Number((await c.stats() as any).graphRevision)).toBe(0);
            let result = await c.upsert({ nodes: [{ id: 'a', type: 'x' }, { id: 'b', type: 'x' }],
                edges: [{ src: 'a', dst: 'b', type: 'link' }], }) as any;
            expect(Number(result.graphRevision)).toBe(1);
            result = await c.upsert({ nodes: [{ id: 'a', type: 'x', name: 'changed' }] }) as any;
            expect(Number(result.graphRevision)).toBe(2);
            const mergePath = path.join(isolated.root, 'merge.json');
            const replacePath = path.join(isolated.root, 'replace.json');
            await fs.writeFile(mergePath, JSON.stringify([{ id: 'c', type: 'x' }]), 'utf8');
            await fs.writeFile(replacePath, JSON.stringify([{ id: 'a', type: 'x' }, { id: 'b', type: 'x' }]), 'utf8');
            result = await c.importData({ target: 'nodes', path: mergePath }) as any;
            expect(Number(result.graphRevision)).toBe(3);
            result = await c.importData({ target: 'nodes', path: replacePath, mode: 'replace', confirm: true }) as any;
            expect(Number(result.graphRevision)).toBe(4);
            result = await c.mergeEntities({ source: 'a', target: 'b', confirm: true }) as any;
            expect(Number(result.graphRevision)).toBe(5);
            result = await c.deleteData({ nodeIds: ['missing'] }) as any;
            expect(Number(result.graphRevision)).toBe(5);
            result = await c.deleteData({ nodeIds: ['b'] }) as any;
            expect(Number(result.graphRevision)).toBe(6);
            expect(Number((await c.stats() as any).graphRevision)).toBe(6);
        } finally { await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });
});
describe('DuckDbWorkerCore', () => { it('bootstraps schema and performs idempotent upserts', async () => {
        const first = await core.upsert({ nodes: [{ id: 'alice', type: 'person', name: 'Alice' },
                { id: 'bob', type: 'person', name: 'Bob' }, { id: 'acme', type: 'company', name: 'Acme' },
                { id: 'carol', type: 'person', name: 'Carol' },], edges: [
                { src: 'alice', dst: 'bob', type: 'knows', weight: 2 }, { src: 'bob', dst: 'acme', type: 'works_at' },
                { src: 'carol', dst: 'acme', type: 'works_at' }, ], }) as any;
        expect(Number(first.changedNodes)).toBe(4);
        expect(Number(first.changedEdges)).toBe(3);
        const second = await core.upsert({ nodes: [{ id: 'alice', type: 'person', name: 'Alice A.' }],
            edges: [{ src: 'alice', dst: 'bob', type: 'knows', weight: 5 }], }) as any;
        expect(Number(second.changedNodes)).toBe(1);
        const result = await core.query({ sql: 'SELECT id, name FROM kg_nodes WHERE id = ?', params: ['alice'],
        }) as any;
        expect(result.rows).toEqual([{ id: 'alice', name: 'Alice A.' }]);
        const stats = await core.stats() as any;
        expect(Number(stats.nodes)).toBe(4);
        expect(Number(stats.edges)).toBe(3);
        expect(String(stats.duckdbVersion)).toMatch(/^v?\d+\./);
    });
    it('rejects write SQL sent through the read-only query path', async () => {
        await expect(core.query({ sql: 'DELETE FROM kg_nodes' })).rejects.toThrow(/只读/);
        await expect(core.query({ sql: "SELECT * FROM read_csv_auto('x.csv')" })).rejects.toThrow(/文件/);
    });
    it('traverses out / in / both with type filters', async () => { const out = await core.traverse({
            startIds: ['alice'], depth: 2, direction: 'out', maxNodes: 50, maxEdges: 50, }) as any;
        expect(out.nodes.map((node: any) => node.id).sort()).toEqual(['acme', 'alice', 'bob']);
        expect(out.edges.some((edge: any) => edge.type === 'works_at')).toBe(true);
        const inbound = await core.traverse({ startIds: ['acme'], depth: 1, direction: 'in', maxNodes: 50, maxEdges: 50,
        }) as any;
        expect(inbound.nodes.map((node: any) => node.id).sort()).toEqual(['acme', 'bob', 'carol']);
        const filtered = await core.traverse({
            startIds: ['alice'], depth: 3, direction: 'both', edgeTypes: ['knows', 'works_at'], maxNodes: 50, maxEdges: 50,
        }) as any;
        expect(filtered.nodes.map((node: any) => node.id).sort()).toEqual(['acme', 'alice', 'bob', 'carol']);
        const knowsOnly = await core.traverse({
            startIds: ['alice'], depth: 3, direction: 'out', edgeTypes: ['works_at'], maxNodes: 50, maxEdges: 50,
        }) as any;
        expect(knowsOnly.nodes.map((node: any) => node.id)).toEqual(['alice']);
        const typed = await core.traverse({
            startIds: ['alice'], depth: 2, direction: 'out', nodeTypes: ['company'], maxNodes: 50, maxEdges: 50,
        }) as any;
        expect(typed.nodes.map((node: any) => node.id)).toEqual(['acme']);
        expect(typed.walkNodes).toBe(3);
    });
    it('finds shortest paths', async () => { const result = await core.findPaths({
            from: 'alice', to: 'acme', maxDepth: 4, direction: 'out', maxPaths: 3, }) as any;
        expect(result.paths[0].nodes).toEqual(['alice', 'bob', 'acme']);
        expect(result.paths[0].length).toBe(2);
        expect(result.nodes).toHaveLength(3);
        const none = await core.findPaths({ from: 'acme', to: 'alice', maxDepth: 2, direction: 'out', }) as any;
        expect(none.paths).toEqual([]);
        // 参数顺序回归：edgeTypes 出现在 maxDepth 之后、to 之前。
        const mixed = await core.findPaths({
            from: 'bob', to: 'carol', maxDepth: 3, direction: 'both', edgeTypes: ['works_at'], }) as any;
        expect(mixed.paths[0].nodes).toEqual(['bob', 'acme', 'carol']);
        const inbound = await core.findPaths({
            from: 'acme', to: 'bob', maxDepth: 3, direction: 'in', edgeTypes: ['works_at'], }) as any;
        expect(inbound.paths[0].nodes).toEqual(['acme', 'bob']);
    });
    it('supports 10-hop traversal and bounded BFS path search', async () => {
        // 独立库，避免影响其它用例的规模假设。
        const chainDir = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-chain-'));
        const chainRoot = path.join(chainDir, 'workspace');
        await fs.mkdir(path.join(chainRoot, '.duckdb'), { recursive: true });
        const chainCore = new DuckDbWorkerCore();
        await chainCore.open({ dbPath: path.join(chainRoot, '.duckdb', 'kg.duckdb'), workspaceRoot: chainRoot,
            tempDir: path.join(chainRoot, '.duckdb', 'tmp'), memoryLimitMb: 256, threads: 1, });
        try {
            const chainNodes = Array.from({ length: 31 }, (_, index) => ({ id: `c${index}`, type: 'chain' }));
            const chainEdges = Array.from({ length: 30 }, (_, index) => ({
                src: `c${index}`, dst: `c${index + 1}`, type: 'next',
            }));
            await chainCore.upsert({ nodes: chainNodes, edges: chainEdges });
            const walk = await chainCore.traverse({
                startIds: ['c0'], depth: 10, direction: 'both', maxNodes: 100, maxEdges: 100, }) as any;
            expect(walk.nodes.map((node: any) => node.id)).toEqual(Array.from({ length: 11 }, (_, index) => `c${index}`));
            const path = await chainCore.findPaths({ from: 'c0', to: 'c10', maxDepth: 10, direction: 'out', }) as any;
            expect(path.paths[0].length).toBe(10);
            expect(path.paths[0].nodes).toHaveLength(11);
            const tooFar = await chainCore.findPaths({ from: 'c0', to: 'c30', maxDepth: 10, direction: 'out', }) as any;
            expect(tooFar.paths).toEqual([]);
            await chainCore.upsert({
                nodes: [{ id: 'd1', type: 'x' }, { id: 'd2', type: 'x' }, { id: 'd3', type: 'x' }, { id: 'd4', type: 'x' }],
                edges: [{ src: 'd1', dst: 'd2', type: 'e' }, { src: 'd1', dst: 'd3', type: 'e' },
                    { src: 'd2', dst: 'd4', type: 'e' }, { src: 'd3', dst: 'd4', type: 'e' },], });
            const multi = await chainCore.findPaths({ from: 'd1', to: 'd4', maxDepth: 5, direction: 'out', maxPaths: 5,
            }) as any;
            expect(multi.paths).toHaveLength(2);
            expect(multi.paths.every((item: any) => item.length === 2)).toBe(true);
        } finally { await chainCore.close();
            await fs.rm(chainDir, { recursive: true, force: true });
        }
    });
    it('computes degree, pagerank, components and communities', async () => {
        const degree = await core.analyze({ algorithm: 'degree', topN: 2 }) as any;
        expect(degree.top[0].id).toBe('acme');
        expect(Number(degree.top[0].degree)).toBe(2);
        const pagerank = await core.analyze({ algorithm: 'pagerank', iterations: 20, topN: 4, persist: true }) as any;
        expect(pagerank.iterations).toBeGreaterThan(0);
        expect(pagerank.top).toHaveLength(4);
        const total = pagerank.top.reduce((sum: number, row: any) => sum + Number(row.score), 0);
        expect(total).toBeGreaterThan(0.9);
        const metrics = await core.query({
            sql: "SELECT count(*)::INTEGER AS c FROM kg_metrics WHERE metric = 'pagerank'", }) as any;
        expect(Number(metrics.rows[0].c)).toBe(4);
        const components = await core.analyze({ algorithm: 'components', iterations: 10 }) as any;
        expect(components.components).toBe(1);
        expect(Number(components.top[0].size)).toBe(4);
        const communities = await core.analyze({ algorithm: 'communities', iterations: 10 }) as any;
        expect(communities.communities).toBeGreaterThanOrEqual(1);
    });
    it('keeps cached analysis/traversal/path results consistent and invalidates on writes', async () => {
        const isolated = await createIsolatedCore('kg-cache-');
        try { const c = isolated.core;
            await c.upsert({ nodes: ['a', 'b', 'c', 'd'].map((id) => ({ id, type: 't', name: id })), edges: [
                    { src: 'a', dst: 'b', type: 'knows' }, { src: 'a', dst: 'b', type: 'knows2' },
                    { src: 'b', dst: 'c', type: 'knows' }, { src: 'a', dst: 'a', type: 'loop' }, ], });
            // 先走 SQL 路径作为基线，再调用分析构建 CSR 缓存后重跑同一批查询。
            const traverseBefore = await c.traverse({
                startIds: ['a'], depth: 2, direction: 'both', edgeTypes: ['knows', 'knows2'],
                maxNodes: 50, maxEdges: 50, }) as any;
            const pathBefore = await c.findPaths({ from: 'a', to: 'c', maxDepth: 2, direction: 'out', maxPaths: 10,
            }) as any;
            const filteredPathBefore = await c.findPaths({
                from: 'a', to: 'b', maxDepth: 1, direction: 'out', maxPaths: 10, edgeTypes: ['knows'], }) as any;
            const prBefore = await c.analyze({ algorithm: 'pagerank', topN: 10, iterations: 5 }) as any;
            const components = await c.analyze({ algorithm: 'components', iterations: 10 }) as any;
            expect(components.components).toBe(2);
            expect(components.top.map((row: any) => [row.component_id, Number(row.size)]))
                .toEqual([['a', 3], ['d', 1]]);
            const traverseAfter = await c.traverse({
                startIds: ['a'], depth: 2, direction: 'both', edgeTypes: ['knows', 'knows2'],
                maxNodes: 50, maxEdges: 50, }) as any;
            expect(traverseAfter.nodes.map((row: any) => [row.id, row.depth]))
                .toEqual(traverseBefore.nodes.map((row: any) => [row.id, row.depth]));
            expect(traverseAfter.edges).toEqual(traverseBefore.edges);
            expect([traverseAfter.totalNodes, traverseAfter.walkNodes, traverseAfter.totalEdges])
                .toEqual([traverseBefore.totalNodes, traverseBefore.walkNodes, traverseBefore.totalEdges]);
            const pathAfter = await c.findPaths({ from: 'a', to: 'c', maxDepth: 2, direction: 'out', maxPaths: 10,
            }) as any;
            expect(pathAfter.paths).toEqual(pathBefore.paths);
            expect(pathAfter.paths).toHaveLength(2);
            const filteredPathAfter = await c.findPaths({
                from: 'a', to: 'b', maxDepth: 1, direction: 'out', maxPaths: 10, edgeTypes: ['knows'], }) as any;
            expect(filteredPathAfter.paths).toEqual(filteredPathBefore.paths);
            expect(filteredPathAfter.paths).toHaveLength(1);
            const prAfter = await c.analyze({ algorithm: 'pagerank', topN: 10, iterations: 5 }) as any;
            expect(prAfter.top.map((row: any) => row.id)).toEqual(prBefore.top.map((row: any) => row.id));
            prAfter.top.forEach((row: any, index: number) => {
                expect(Number(row.score)).toBeCloseTo(Number(prBefore.top[index].score), 8);
            });
            const communities = await c.analyze({ algorithm: 'communities', iterations: 10 }) as any;
            expect(communities.top.reduce((sum: number, row: any) => sum + Number(row.size), 0)).toBe(4);
            const persisted = await c.analyze({ algorithm: 'components', iterations: 10, persist: true }) as any;
            expect(persisted.persisted).toBe(true);
            const metricRows = await c.query({
                sql: "SELECT count(*)::INTEGER AS c FROM kg_metrics WHERE metric = 'component'", }) as any;
            expect(Number(metricRows.rows[0].c)).toBe(4);
            // 写入后缓存必须失效：把孤立节点 d 接入主分量。
            await c.upsert({ edges: [{ src: 'd', dst: 'a', type: 'knows' }] });
            const merged = await c.analyze({ algorithm: 'components', iterations: 10 }) as any;
            expect(merged.components).toBe(1);
            expect(merged.top.map((row: any) => [row.component_id, Number(row.size)]))
                .toEqual([['a', 4]]);
            const traverseAfterWrite = await c.traverse({
                startIds: ['d'], depth: 1, direction: 'out', maxNodes: 10, maxEdges: 10, }) as any;
            expect(traverseAfterWrite.nodes.map((row: any) => row.id).sort()).toEqual(['a', 'd']);
            const validationBefore = await c.validate() as any;
            expect(validationBefore.ok).toBe(true);
            await c.upsert({ edges: [{ src: 'missing', dst: 'a', type: 'knows' }] });
            const validationAfter = await c.validate() as any;
            expect(validationAfter.ok).toBe(false);
            expect(validationAfter.issues).toContain('orphan_edges_src');
        } finally { await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });
    it('keeps analysis and traversal responsive on a medium graph (performance smoke)', async () => {
        const isolated = await createIsolatedCore('kg-perf-');
        try {
            const c = isolated.core;
            const count = 1200;
            await c.upsert({
                nodes: Array.from({ length: count }, (_, i) => ({ id: `n${i}`, type: 't' })),
                edges: [
                    ...Array.from({ length: count }, (_, i) => ({
                        src: `n${i}`, dst: `n${(i + 1) % count}`, type: 'next',
                    })),
                    ...Array.from({ length: count - 1 }, (_, i) => ({
                        src: `n${i + 1}`, dst: 'n0', type: 'back',
                    })),
                ],
            });
            const started = Date.now();
            const components = await c.analyze({ algorithm: 'components', iterations: 10 }) as any;
            const communities = await c.analyze({ algorithm: 'communities', iterations: 5 }) as any;
            const pagerank = await c.analyze({ algorithm: 'pagerank', iterations: 5, topN: 5 }) as any;
            const traversal = await c.traverse({
                startIds: ['n0'], depth: 2, direction: 'out', maxNodes: 100, maxEdges: 100,
            }) as any;
            const path = await c.findPaths({
                from: 'n0', to: 'n3', maxDepth: 3, direction: 'out', maxPaths: 2,
            }) as any;
            expect(components.components).toBe(1);
            expect(communities.communities).toBeGreaterThanOrEqual(1);
            expect(pagerank.top).toHaveLength(5);
            expect(traversal.nodes.length).toBeGreaterThanOrEqual(3);
            expect(path.paths[0]).toMatchObject({ length: 3 });
            expect(Date.now() - started).toBeLessThan(5000);
        } finally {
            await isolated.core.close();
            await fs.rm(isolated.dir, { recursive: true, force: true });
        }
    });

    it('imports ndjson and exports a parquet file', async () => {
        const importPath = path.join(workspaceRoot, 'nodes.ndjson');
        await fs.writeFile(importPath, [
            JSON.stringify({ id: 'dave', type: 'person', name: 'Dave', props: { level: 3 } }),
            JSON.stringify({ id: 'erin', type: 'person', name: 'Erin' }), ].join('\n'), 'utf8');
        const imported = await core.importData({ target: 'nodes', path: importPath }) as any;
        expect(Number(imported.changed)).toBe(2);
        expect(imported.columns).toEqual(expect.arrayContaining(['id', 'type', 'name', 'props']));
        const props = await core.query({ sql: "SELECT props->>'level' AS level FROM kg_nodes WHERE id = 'dave'",
        }) as any;
        expect(String(props.rows[0].level)).toBe('3');
        const exportPath = path.join(workspaceRoot, '.duckdb', 'exports', 'people.parquet');
        const exported = await core.exportData({ sql: "SELECT id, name FROM kg_nodes WHERE type = 'person' ORDER BY id",
            outputPath: exportPath, format: 'parquet', }) as any;
        expect(exported.bytes).toBeGreaterThan(0);
        const roundTrip = await core.query({ sql: "SELECT count(*)::INTEGER AS c FROM read_parquet(?)",
            params: [exportPath], }).catch((error) => error);
        // 只读查询禁止 read_parquet，导出文件的复核请用 kg_import 或外部工具。
        expect(roundTrip).toBeInstanceOf(Error);
        const exportedJson = path.join(workspaceRoot, '.duckdb', 'exports', 'people.json');
        await core.exportData({ sql: 'SELECT id FROM kg_nodes', outputPath: exportedJson, format: 'json' });
        const text = await fs.readFile(exportedJson, 'utf8');
        expect(text).toContain('alice');
    });
    it('validates data and deletes with cascade', async () => { const validation = await core.validate() as any;
        const orphan = validation.checks.find((check: any) => check.check === 'orphan_edges_src');
        expect(Number(orphan.value)).toBe(0);
        const deleted = await core.deleteData({ nodeIds: ['bob'], cascade: true }) as any;
        expect(Number(deleted.changedNodes)).toBe(1);
        expect(Number(deleted.changedEdges)).toBe(2);
        const dangling = await core.query({
            sql: "SELECT count(*)::INTEGER AS c FROM kg_edges WHERE src = 'bob' OR dst = 'bob'", }) as any;
        expect(Number(dangling.rows[0].c)).toBe(0);
        await expect(core.deleteData({ all: true })).rejects.toThrow(/confirm/);
    });
    it('imports edge CSV with a column map and deletes exact edge keys', async () => {
        const csvPath = path.join(workspaceRoot, 'edges.csv');
        await fs.writeFile(csvPath, 'from_id,to_id,rel\nzoe,alice,advises\n', 'utf8');
        const imported = await core.importData({ target: 'edges', path: csvPath,
            columnMap: { src: 'from_id', dst: 'to_id', type: 'rel' }, }) as any;
        expect(Number(imported.changed)).toBe(1);
        const exact = await core.query({
            sql: "SELECT count(*)::INTEGER AS c FROM kg_edges WHERE src='zoe' AND dst='alice' AND type='advises'",
        }) as any;
        expect(Number(exact.rows[0].c)).toBe(1);
        const removed = await core.deleteData({ edgeKeys: [{ src: 'zoe', dst: 'alice', type: 'advises' }], }) as any;
        expect(Number(removed.changedEdges)).toBe(1);
        await core.upsert({ nodes: [{ id: 'tmp1', type: 'temp' }],
            edges: [{ src: 'tmp1', dst: 'alice', type: 'probe' }], });
        const byType = await core.deleteData({ nodeTypes: ['temp'] }) as any;
        expect(Number(byType.changedNodes)).toBe(1);
        expect(Number(byType.changedEdges)).toBe(1);
        const leftovers = await core.query({
            sql: "SELECT count(*)::INTEGER AS c FROM kg_edges WHERE src='tmp1' OR dst='tmp1'", }) as any;
        expect(Number(leftovers.rows[0].c)).toBe(0);
    });
});
