import { describe, expect, it } from 'vitest';
import { canRefreshManyInOnePass, computeFileTree } from './FileTreeCore.js';
import type { FileTreeNode, FileTreeRefreshUpdate } from './fileTreeWorkerProtocol.js';

const normalize = (value: string): string =>
    value.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

/** 第 74 轮改动前的参考实现（两两比较），用于证明新算法判定语义等价。 */
function referenceCanRefreshManyInOnePass(updates: { path: string }[]): boolean {
    const paths = Array.from(new Set(updates.map((update) => normalize(update.path))));
    if (paths.includes('.')) return false;
    for (let left = 0; left < paths.length; left++) {
        for (let right = left + 1; right < paths.length; right++) {
            const a = paths[left];
            const b = paths[right];
            if (a.startsWith(`${b}/`) || b.startsWith(`${a}/`)) return false;
        }
    }
    return true;
}

function node(pathValue: string, isDirectory = true): FileTreeNode {
    return {
        name: pathValue.split('/').pop() || pathValue,
        path: pathValue,
        isDirectory,
        isOpen: true,
    };
}

function updatesOf(paths: string[]): FileTreeRefreshUpdate[] {
    return paths.map((pathValue) => ({ path: pathValue, children: [] }));
}

describe('canRefreshManyInOnePass (第 74 轮 O(n·depth) 升级)', () => {
    it('accepts a large batch of independent directories', () => {
        const paths = Array.from({ length: 800 }, (_, index) => `src/module-${index}/components`);
        expect(canRefreshManyInOnePass(updatesOf(paths))).toBe(true);
        expect(referenceCanRefreshManyInOnePass(updatesOf(paths))).toBe(true);
    });

    it('rejects parent/child pairs in either order', () => {
        expect(canRefreshManyInOnePass(updatesOf(['src', 'src/components']))).toBe(false);
        expect(canRefreshManyInOnePass(updatesOf(['src/components', 'src']))).toBe(false);
        expect(canRefreshManyInOnePass(updatesOf(['a/b/c', 'a/b']))).toBe(false);
    });

    it('rejects the workspace root and normalizes separators/trailing slashes', () => {
        expect(canRefreshManyInOnePass(updatesOf(['.']))).toBe(false);
        expect(canRefreshManyInOnePass(updatesOf(['src\\components']))).toBe(true);
        expect(canRefreshManyInOnePass(updatesOf(['src/', 'components/']))).toBe(true);
    });

    it('does not confuse same-prefix siblings with ancestors', () => {
        expect(canRefreshManyInOnePass(updatesOf(['src', 'src2']))).toBe(true);
        expect(canRefreshManyInOnePass(updatesOf(['app', 'appendix/page']))).toBe(true);
    });

    it('matches the reference pairwise implementation on randomized batches', () => {
        let seed = 20261214;
        const random = () => {
            seed = (seed * 1103515245 + 12345) % 2147483648;
            return seed / 2147483648;
        };
        const alphabet = ['a', 'b', 'ab', 'a/b', 'a/b/c', 'x', 'x/y'];
        for (let round = 0; round < 200; round += 1) {
            const size = 1 + Math.floor(random() * 6);
            const paths = Array.from({ length: size }, () => alphabet[Math.floor(random() * alphabet.length)]);
            const updates = updatesOf(paths);
            const expected = referenceCanRefreshManyInOnePass(updates);
            const actual = canRefreshManyInOnePass(updates);
            expect(actual, JSON.stringify(paths)).toBe(expected);
        }
    });
});

describe('computeFileTree refresh-many 语义', () => {
    it('merges independent directory updates in one pass', () => {
        const nodes: FileTreeNode[] = [
            { ...node('a'), children: [node('a/old')] },
            { ...node('b'), children: [node('b/old')] },
        ];
        const result = computeFileTree({
            type: 'refresh-many',
            nodes,
            updates: [
                { path: 'a', children: [node('a/new')] },
                { path: 'b', children: [node('b/old')] },
            ],
        }) as any;
        expect(result.changed).toBe(true);
        // 一次遍历同时合并两个目录：a 换成新子项，b 内容未变但保持原样。
        expect(result.nodes[0].children.map((item: FileTreeNode) => item.path)).toEqual(['a/new']);
        expect(result.nodes[1].children.map((item: FileTreeNode) => item.path)).toEqual(['b/old']);
    });

    it('keeps sequential semantics when a parent and its child are refreshed together', () => {
        const child = node('p/c');
        const parent = { ...node('p'), children: [child] };
        const nodes: FileTreeNode[] = [parent];
        const result = computeFileTree({
            type: 'refresh-many',
            nodes,
            updates: [
                { path: 'p', children: [child] },
                { path: 'p/c', children: [node('p/c/d')] },
            ],
        }) as any;
        expect(result.changed).toBe(true);
        const p = result.nodes[0];
        expect(p.children?.[0]?.path).toBe('p/c');
        expect(p.children?.[0]?.children?.[0]?.path).toBe('p/c/d');
    });
});