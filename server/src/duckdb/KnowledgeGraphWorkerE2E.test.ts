import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { DuckDbProcessClient } from '@/duckdb/DuckDbProcessClient.js';
import { KnowledgeGraphService } from '@/services/KnowledgeGraphService.js';

let root: string;
let context: { sessionId: string; sessionDir: string };
const ontologyIt = process.env.KG_ONTOLOGY_E2E === '1' ? it : it.skip;


beforeAll(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'kg-worker-e2e-'));
    context = { sessionId: 'agent-e2e', sessionDir: path.join(root, 'agent-e2e') };
    await fs.mkdir(path.join(root, '.duckdb'), { recursive: true });
});

afterAll(async () => {
    await DuckDbProcessClient.getInstance().closeWorkspace(context, root).catch(() => undefined);
    await fs.rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
});

describe('knowledge graph worker end-to-end (multi-type graph)', () => {
    it('scopes identity/unique to rdfs:domain and keeps outputs compact', async () => {
        const service = new KnowledgeGraphService(root);
        const nodesPath = path.join(root, 'nodes.ndjson');
        await fs.writeFile(nodesPath, [
            { id: 'c1', type: 'company', props: { name: 'A', code: '600000' } },
            { id: 'c2', type: 'company', props: { name: 'B', code: '600001' } },
            { id: 'c3', type: 'company', props: { name: 'C' } },
            { id: 'i1', type: 'industry', props: { name: 'bank', code: '600000' } },
            { id: 'i2', type: 'industry', props: { name: 'steel', code: '600000' } },
            { id: 'p1', type: 'person', props: { name: 'X', code: '600000' } },
            { id: 'p2', type: 'person', props: { name: 'Y', code: '600000' } },
        ].map((row) => JSON.stringify(row)).join('\n'), 'utf8');
        const imported = await service.importData({ target: 'nodes', path: 'nodes.ndjson' }, context);
        expect(imported).toContain('写入/更新 7 行');

        for (const name of ['company', 'industry', 'person']) {
            await service.vocab({ action: 'define', kind: 'class', name }, context);
        }
        for (const name of ['belongs_to']) {
            await service.vocab({
                action: 'define', kind: 'property', name,
                domain: ['company'], range: ['industry'],
            }, context);
        }
        const defined = await service.attrDefine({
            scope: 'node', key: 'code', type: 'string',
            unique: true, identity: true, domain: ['company'], confirm: true,
        }, context);
        expect(defined).toContain('身份键索引已写入 2 行');

        const lint = await service.lint({}, context);
        // 身份键统计收敛到 domain 内：只有 company.c3 真正缺键，industry/person 不计入
        expect(lint).toContain('identity_incomplete | 1');
        expect(lint).toContain('仅统计 company');
        // domain 外携带 code 的类型属于真实违规（声明 domain 后才可检出）
        expect(lint).toContain('attr_domain_violation | 4');
        expect(lint).not.toContain('attr_unique_duplicate');
        expect(lint.length).toBeLessThan(1200);

        const validate = await service.admin({ action: 'validate' }, context);
        expect(validate).toContain('✅ 合规');
        expect(validate).toContain('语义门禁请跑 kg_lint');
        expect(validate.length).toBeLessThan(800);

        const status = await service.admin({ action: 'status' }, context);
        expect(status).toContain('空闲回收');
        expect(status).toContain('DUCKDB_IDLE_TIMEOUT_MS');

        await expect(service.upsert({
            nodes: [{ id: 'c9', type: 'company', props: { name: 'D', code: '600000' } }],
        }, context)).rejects.toThrow(/unique|身份键/);
        await expect(service.upsert({
            nodes: [{ id: 'p9', type: 'person', props: { name: 'Z', code: '700000' } }],
        }, context)).rejects.toThrow(/属性域/);
    }, 120_000);

    ontologyIt('runs model/compile/reason through the real worker protocol', async () => {
        const service = new KnowledgeGraphService(root);
        const iri = (name: string): string => `https://example.org/e2e/${name}`;
        await service.model({
            action: 'put', modelId: 'worker-ontology', confirm: true,
            document: {
                ontologyId: iri('ontology'), version: '1',
                classes: [{ id: iri('Entity') }, { id: iri('Company'), subClassOf: [iri('Entity')] }],
                properties: [],
            },
        }, context);
        await service.upsert({ nodes: [{ id: 'ontology-company', type: iri('Company') }] }, context);
        const compiled = await service.compile({ modelId: 'worker-ontology' }, context);
        expect(compiled.ok).toBe(true);
        const reasoned = await service.reason({
            buildId: compiled.buildId, nodeIds: ['ontology-company'], includeAsserted: false,
        }, context);
        expect(reasoned.cacheHit).toBe(false);
        expect(reasoned.types).toEqual(expect.arrayContaining([
            expect.objectContaining({ nodeId: 'ontology-company', type: iri('Entity'), inferred: true }),
        ]));
        expect((await service.reason({ buildId: compiled.buildId }, context)).cacheHit).toBe(true);
    }, 120_000);
});
