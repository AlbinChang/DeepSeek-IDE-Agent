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
});
