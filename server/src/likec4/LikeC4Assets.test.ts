import { promises as fs } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
    likeC4ModelRelativePath,
    loadLikeC4Snapshot,
    readLikeC4Model,
    writeLikeC4Model,
} from '@/likec4/LikeC4Assets.js';

const VALID_MODEL = `specification { element system }
model {
  system api "API"
  system db "Database"
  api -> db "SQL"
}
views {
  view index {
    title "System Context"
    include *
  }
}
`;

describe('LikeC4Assets', () => {
    let root: string;

    beforeEach(async () => {
        root = await fs.mkdtemp(path.join(tmpdir(), 'likec4-assets-'));
    });

    afterEach(async () => {
        await fs.rm(root, { recursive: true, force: true });
    });

    it('keeps all assets in the workspace .c4 directory and rejects traversal', async () => {
        expect(likeC4ModelRelativePath('order-system')).toBe('.c4/order-system.c4');
        expect(likeC4ModelRelativePath('.c4/order-system.c4')).toBe('.c4/order-system.c4');
        expect(() => likeC4ModelRelativePath('../outside')).toThrow(/不能包含目录/);
        expect(() => likeC4ModelRelativePath('nested/model')).toThrow(/不能包含目录/);

        await writeLikeC4Model(root, 'order-system', VALID_MODEL, { overwrite: false });
        expect(await readLikeC4Model(root, 'order-system')).toContain('System Context');
        expect(await fs.readFile(path.join(root, '.c4', 'order-system.c4'), 'utf8')).toContain('api -> db');
    });

    it('creates, updates and validates a model with a layouted view', async () => {
        await writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: false });
        await expect(writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: false }))
            .rejects.toThrow(/已存在/);
        await writeLikeC4Model(root, 'system', VALID_MODEL.replace('System Context', 'Updated'), { overwrite: true });

        const snapshot = await loadLikeC4Snapshot(root);
        expect(snapshot.errors).toEqual([]);
        expect(snapshot.views.map((view) => view.id)).toContain('index');
        expect(snapshot.views.find((view) => view.id === 'index')?.title).toBe('Updated');
        expect(snapshot.modelData?._stage).toBe('layouted');
        expect(snapshot.modelData?.views?.index?.title).toBe('Updated');
    });

    it('returns model errors instead of hiding them behind a blank preview', async () => {
        await writeLikeC4Model(root, 'broken', 'this is not likec4', { overwrite: true });
        const snapshot = await loadLikeC4Snapshot(root);
        expect(snapshot.errors.length).toBeGreaterThan(0);
    });

    it('layout:false 跳过布局，并与默认 layouted 快照隔离缓存', async () => {
        await writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: false });

        const computed = await loadLikeC4Snapshot(root, { layout: false });
        expect(computed.errors).toEqual([]);
        expect(computed.views.map((view) => view.id)).toContain('index');
        expect(computed.modelData?._stage).not.toBe('layouted');

        const layouted = await loadLikeC4Snapshot(root);
        expect(layouted.modelData?._stage).toBe('layouted');
        expect(layouted.views.find((view) => view.id === 'index')?.title).toBe('System Context');

        const computedAgain = await loadLikeC4Snapshot(root, { layout: false });
        const layoutedAgain = await loadLikeC4Snapshot(root);
        expect(computedAgain.cached).toBe(true);
        expect(layoutedAgain.cached).toBe(true);
        expect(computedAgain.modelData?._stage).not.toBe('layouted');
        expect(layoutedAgain.modelData?._stage).toBe('layouted');
    });

    it('持久实例增量刷新：改写/新增/删除模型文件无需重新 fromWorkspace', async () => {
        await writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: false });
        const initial = await loadLikeC4Snapshot(root, { layout: false });
        expect(initial.errors).toEqual([]);
        expect(initial.modelData?.elements?.api).toBeTruthy();

        await writeLikeC4Model(root, 'system', VALID_MODEL.replace('API', 'API v2').replace('System Context', 'Updated'), { overwrite: true });
        const updated = await loadLikeC4Snapshot(root, { layout: false });
        expect(updated.errors).toEqual([]);
        expect(updated.views.find((view) => view.id === 'index')?.title).toBe('Updated');

        await writeLikeC4Model(root, 'extra', 'model { system extra "Extra" }', { overwrite: false });
        const added = await loadLikeC4Snapshot(root, { layout: false });
        expect(added.errors).toEqual([]);
        expect(added.modelData?.elements?.extra).toBeTruthy();

        await fs.rm(path.join(root, '.c4', 'extra.c4'));
        const removed = await loadLikeC4Snapshot(root, { layout: false });
        expect(removed.errors).toEqual([]);
        expect(removed.modelData?.elements?.extra).toBeFalsy();
    });

    it('增量刷新能反映语法错误并恢复，且非模型 JSON 变化不破坏实例', async () => {
        await writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: false });
        expect((await loadLikeC4Snapshot(root, { layout: false })).errors).toEqual([]);

        await writeLikeC4Model(root, 'system', 'model { system broken', { overwrite: true });
        const broken = await loadLikeC4Snapshot(root, { layout: false });
        expect(broken.errors.length).toBeGreaterThan(0);

        await writeLikeC4Model(root, 'system', VALID_MODEL, { overwrite: true });
        const recovered = await loadLikeC4Snapshot(root, { layout: false });
        expect(recovered.errors).toEqual([]);
        expect(recovered.views.map((view) => view.id)).toContain('index');

        await fs.writeFile(path.join(root, '.c4', 'likec4.rules.json'), '{"id":"rules-v1"}', 'utf8');
        const afterRules = await loadLikeC4Snapshot(root, { layout: false });
        expect(afterRules.errors).toEqual([]);
        expect(afterRules.views.map((view) => view.id)).toContain('index');
    });
});
