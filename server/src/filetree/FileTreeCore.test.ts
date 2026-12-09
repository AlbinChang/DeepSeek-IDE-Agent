import { describe, expect, it } from 'vitest';
import { computeFileTree } from './FileTreeCore.js';
import type { FileTreeMutationResult, FileTreeNode, FileTreeRow } from './fileTreeWorkerProtocol.js';

const file = (name: string, path = name): FileTreeNode => ({ name, path, isDirectory: false });
const dir = (name: string, path = name, children?: FileTreeNode[]): FileTreeNode => ({
    name, path, isDirectory: true, children,
});

describe('FileTreeCore', () => {
    it('sorts directories/files and preserves expanded children during root refresh', () => {
        const oldDocs = dir('第二章', 'docs-2', [file('nested.txt', 'docs-2/nested.txt')]);
        oldDocs.isOpen = true;
        const result = computeFileTree({
            type: 'refresh',
            nodes: [file('z.txt'), oldDocs, dir('第十章', 'docs-10'), dir('第一章', 'docs-1')],
            parentPath: '.',
            children: [dir('第十章', 'docs-10'), dir('第一章', 'docs-1'), dir('第二章', 'docs-2'), file('a.txt')],
        }) as FileTreeMutationResult;
        expect(result.changed).toBe(true);
        expect(result.nodes.map(node => node.name)).toEqual(['第一章', '第二章', '第十章', 'a.txt']);
        expect(result.nodes[1].isOpen).toBe(true);
        expect(result.nodes[1].children?.[0].name).toBe('nested.txt');
    });

    it('returns unchanged for an identical refresh and updates only the target directory', () => {
        const docs = dir('docs', 'docs', [file('a.txt', 'docs/a.txt')]);
        const same = computeFileTree({
            type: 'refresh', nodes: [docs], parentPath: 'docs', children: [file('a.txt', 'docs/a.txt')],
        }) as FileTreeMutationResult;
        expect(same.changed).toBe(false);
        expect(same.nodes).toEqual([docs]);

        const updated = computeFileTree({
            type: 'refresh', nodes: [docs], parentPath: 'docs', children: [file('b.txt', 'docs/b.txt'), file('a.txt', 'docs/a.txt')],
        }) as FileTreeMutationResult;
        expect(updated.changed).toBe(true);
        expect(updated.nodes[0].children?.map(node => node.name)).toEqual(['a.txt', 'b.txt']);
    });

    it('merges multiple polling updates in order', () => {
        const docs = dir('docs', 'docs', []);
        const result = computeFileTree({
            type: 'refresh-many',
            nodes: [docs],
            updates: [
                { path: 'docs', children: [file('a.txt', 'docs/a.txt')] },
                { path: 'docs', children: [file('b.txt', 'docs/b.txt'), file('a.txt', 'docs/a.txt')] },
            ],
        }) as FileTreeMutationResult;
        expect(result.nodes[0].children?.map(node => node.name)).toEqual(['a.txt', 'b.txt']);
    });

    it('merges independent directories in one pass and preserves untouched subtree references', () => {
        const docs = dir('docs', 'docs', [file('a.txt', 'docs/a.txt')]);
        const src = dir('src', 'src', [file('old.ts', 'src/old.ts')]);
        const untouched = dir('assets', 'assets', [file('logo.png', 'assets/logo.png')]);
        const result = computeFileTree({
            type: 'refresh-many',
            nodes: [docs, src, untouched],
            updates: [
                { path: 'docs', children: [file('b.txt', 'docs/b.txt'), file('a.txt', 'docs/a.txt')] },
                { path: 'src', children: [file('new.ts', 'src/new.ts')] },
            ],
        }) as FileTreeMutationResult;

        expect(result.changed).toBe(true);
        expect(result.nodes[0].children?.map(node => node.name)).toEqual(['a.txt', 'b.txt']);
        expect(result.nodes[1].children?.map(node => node.name)).toEqual(['new.ts']);
        expect(result.nodes[2]).toBe(untouched);
    });

    it('preserves sequential semantics for parent/child refresh ordering', () => {
        const nodes = [dir('docs', 'docs')];
        const childUpdate = { path: 'docs/nested', children: [file('from-child.txt', 'docs/nested/from-child.txt')] };
        const parentUpdate = { path: 'docs', children: [dir('nested', 'docs/nested')] };

        const childBeforeParent = computeFileTree({
            type: 'refresh-many', nodes, updates: [childUpdate, parentUpdate],
        }) as FileTreeMutationResult;
        expect(childBeforeParent.nodes[0].children?.[0].children).toBeUndefined();

        const parentBeforeChild = computeFileTree({
            type: 'refresh-many', nodes, updates: [parentUpdate, childUpdate],
        }) as FileTreeMutationResult;
        expect(parentBeforeChild.nodes[0].children?.[0].children?.[0].name).toBe('from-child.txt');
    });

    it('handles 25 independent polling updates over a 20k-node tree within the CPU budget', () => {
        const directories = Array.from({ length: 25 }, (_, index) =>
            dir(`dir-${index}`, `dir-${index}`, [file('old.txt', `dir-${index}/old.txt`)]));
        const nodes = [
            ...directories,
            ...Array.from({ length: 20_000 }, (_, index) => file(`file-${index}.txt`, `file-${index}.txt`)),
        ];
        const updates = directories.map((directory, index) => ({
            path: directory.path,
            children: [file('new.txt', `${directory.path}/new.txt`), file('old.txt', `${directory.path}/old.txt`)],
        }));

        const startedAt = performance.now();
        const result = computeFileTree({ type: 'refresh-many', nodes, updates }) as FileTreeMutationResult;
        expect(result.changed).toBe(true);
        expect(result.nodes.filter(node => node.isDirectory)).toHaveLength(25);
        expect(result.nodes[0].children?.map(node => node.name)).toEqual(['new.txt', 'old.txt']);
        expect(performance.now() - startedAt).toBeLessThan(2_000);
    });

    it('toggles and sets children without losing the open state', () => {
        const docs = dir('docs');
        const toggled = computeFileTree({ type: 'toggle', nodes: [docs], nodePath: 'docs', isOpen: true }) as FileTreeMutationResult;
        expect(toggled.nodes[0].isOpen).toBe(true);
        const populated = computeFileTree({
            type: 'set-children', nodes: toggled.nodes, nodePath: 'docs', children: [file('b.txt'), file('a.txt')],
        }) as FileTreeMutationResult;
        expect(populated.nodes[0].isOpen).toBe(true);
        expect(populated.nodes[0].children?.map(node => node.name)).toEqual(['a.txt', 'b.txt']);
    });

    it('flattens visible rows and places new-item rows after expanded children', () => {
        const docs = dir('docs', 'docs', [file('a.txt', 'docs/a.txt')]);
        docs.isOpen = true;
        const rows = computeFileTree({
            type: 'flatten', nodes: [docs, file('root.txt')], newItem: { type: 'file', parentPath: 'docs' },
        }) as FileTreeRow[];
        expect(rows.map(row => row.kind === 'node' ? row.node.path : 'new-item')).toEqual([
            'docs', 'docs/a.txt', 'new-item', 'root.txt',
        ]);
        expect(rows[1]).toMatchObject({ depth: 1 });
        expect(rows[2]).toMatchObject({ depth: 1 });
    });

    it('collects open paths while skipping archive internals and log directories', () => {
        const archive = dir('lib.jar', 'lib.jar', [dir('inside', 'lib.jar::inside')]);
        archive.isOpen = true;
        archive.children![0].isOpen = true;
        archive.children![0].jarBase = 'lib.jar';
        const result = computeFileTree({
            type: 'collect-open', maxPaths: 10,
            nodes: [
                { ...dir('docs'), isOpen: true },
                { ...dir('.git'), isOpen: true },
                archive,
            ],
        });
        expect(result).toEqual(['docs', 'lib.jar']);
        const found = computeFileTree({
            type: 'find', normalized: true, path: 'D:\\WORK\\Docs\\', nodes: [dir('Docs', 'D:/work/Docs')],
        });
        expect(found).toMatchObject({ name: 'Docs' });
    });

    it('flattens a wide synthetic tree without renderer recursion or stack overflow', () => {
        const nodes = Array.from({ length: 20_000 }, (_, index) => file(`file-${index}.txt`, `file-${index}.txt`));
        const startedAt = performance.now();
        const rows = computeFileTree({ type: 'flatten', nodes }) as FileTreeRow[];
        expect(rows).toHaveLength(20_000);
        expect(rows[0]).toMatchObject({ depth: 0 });
        expect(performance.now() - startedAt).toBeLessThan(2_000);
    });
});
