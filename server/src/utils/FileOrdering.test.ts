import { describe, expect, it } from 'vitest';

import { compareFileSystemEntries, sortFileEntries } from '@/utils/FileOrdering.js';

describe('file entry ordering', () => {
    it('sorts Chinese chapter numerals by their numeric value', () => {
        const names = [
            'DeepSeek-Harness源码学习教程-第二章.md',
            'DeepSeek-Harness源码学习教程-第十一章.md',
            'DeepSeek-Harness源码学习教程-第一章.md',
            'DeepSeek-Harness源码学习教程-第十章.md',
            'DeepSeek-Harness源码学习教程-第九章.md',
        ];

        const sorted = sortFileEntries(names.map((name) => ({ name, isDirectory: false })));

        expect(sorted.map(({ name }) => name)).toEqual([
            'DeepSeek-Harness源码学习教程-第一章.md',
            'DeepSeek-Harness源码学习教程-第二章.md',
            'DeepSeek-Harness源码学习教程-第九章.md',
            'DeepSeek-Harness源码学习教程-第十章.md',
            'DeepSeek-Harness源码学习教程-第十一章.md',
        ]);
    });

    it('naturally orders ordinary digit sequences and keeps directories first', () => {
        const entries = [
            { name: 'file10.txt', isDirectory: false },
            { name: 'docs10', isDirectory: true },
            { name: 'file2.txt', isDirectory: false },
            { name: 'docs2', isDirectory: true },
            { name: 'file1.txt', isDirectory: false },
        ];

        const sorted = sortFileEntries(entries);

        expect(sorted.map(({ name }) => name)).toEqual([
            'docs2',
            'docs10',
            'file1.txt',
            'file2.txt',
            'file10.txt',
        ]);
        expect(entries.map(({ name }) => name)).toEqual([
            'file10.txt',
            'docs10',
            'file2.txt',
            'docs2',
            'file1.txt',
        ]);
    });

it('sorts Arabic chapter numbers naturally as well', () => {
        const names = ['教程-第10章.md', '教程-第2章.md', '教程-第1章.md'];

        const sorted = sortFileEntries(names.map((name) => ({ name, isDirectory: false })));

        expect(sorted.map(({ name }) => name)).toEqual([
            '教程-第1章.md',
            '教程-第2章.md',
            '教程-第10章.md',
        ]);
    });

    it('预计算章节号后与逐次比较的旧路径完全同序（第 68 轮）', () => {
        const entries = [
            { name: '第1章 引言.md', isDirectory: false },
            { name: '第2章 方法.md', isDirectory: false },
            { name: '第10章 总结.md', isDirectory: false },
            { name: '第2章 附录.md', isDirectory: false },
            { name: '第9章 讨论.md', isDirectory: false },
            { name: '第10章 索引.md', isDirectory: false },
            { name: 'docs10', isDirectory: true },
            { name: 'docs2', isDirectory: true },
            { name: 'file10.txt', isDirectory: false },
            { name: 'file2.txt', isDirectory: false },
            { name: '第〇章 前言.md', isDirectory: false },
            { name: '第十二章 结语.md', isDirectory: false },
        ];
        const legacy = [...entries].sort((left, right) =>
            compareFileSystemEntries(left.name, left.isDirectory, right.name, right.isDirectory),
        );
        const optimized = sortFileEntries(entries);
        expect(optimized).toEqual(legacy);
        // 目录优先且不修改入参
        expect(optimized.slice(0, 2).every((entry) => entry.isDirectory)).toBe(true);
        expect(entries[0].name).toBe('第1章 引言.md');
    });
});
