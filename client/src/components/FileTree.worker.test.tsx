import React from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { computeFileTree } from '../../../server/src/filetree/FileTreeCore';

const state = vi.hoisted(() => ({
    workspaceRoot: 'D:/workspace',
    setWorkspaceRoot: vi.fn(),
    listFiles: vi.fn(),
    computeFileTree: vi.fn(),
}));

vi.mock('@/providers/AgentContext', () => ({
    useAgentContext: () => ({ workspaceRoot: state.workspaceRoot, setWorkspaceRoot: state.setWorkspaceRoot }),
}));
vi.mock('@/services/electron-bridge', () => ({
    electronBridge: {
        get isElectron() { return true; },
        listFiles: (...args: any[]) => state.listFiles(...args),
        computeFileTree: (...args: any[]) => state.computeFileTree(...args),
        createFile: vi.fn(), deleteFile: vi.fn(), renameFile: vi.fn(), listJarContents: vi.fn(),
        revealInExplorer: vi.fn(), selectWorkspace: vi.fn(),
    },
}));
vi.mock('react-virtuoso', () => ({
    Virtuoso: ({ data, itemContent, computeItemKey }: any) => (
        <div data-testid="virtuoso-rows" data-row-count={data.length}>
            {data.map((row: any, index: number) => (
                <React.Fragment key={computeItemKey(index, row)}>{itemContent(index, row)}</React.Fragment>
            ))}
        </div>
    ),
}));

import { FileTree } from '@/components/FileTree';

describe('FileTree worker integration', () => {
    beforeEach(() => {
        state.workspaceRoot = 'D:/workspace';
        state.setWorkspaceRoot = vi.fn();
        state.listFiles = vi.fn(async ({ dirPath }: any) => ({
            success: true,
            version: `${dirPath}-v1`,
            files: dirPath === 'docs'
                ? [{ name: 'inside.txt', path: 'docs/inside.txt', type: 'file' }]
                : [
                    { name: 'z.txt', path: 'z.txt', type: 'file' },
                    { name: 'docs', path: 'docs', type: 'directory' },
                    { name: 'a.txt', path: 'a.txt', type: 'file' },
                ],
        }));
        state.computeFileTree = vi.fn(async ({ operation }: any) => ({
            success: true,
            result: computeFileTree(operation),
        }));
    });

    afterEach(() => {
        cleanup();
        vi.clearAllMocks();
    });

    it('delegates refresh, flatten, toggle and child merge to the worker while keeping click interactions', async () => {
        const onFileSelect = vi.fn();
        render(<FileTree onFileSelect={onFileSelect} activeFile="" />);

        await screen.findByTestId('file-node-docs');
        expect(screen.getByTestId('virtuoso-rows').getAttribute('data-row-count')).toBe('3');
        expect(state.computeFileTree.mock.calls.some(call => call[0].operation.type === 'refresh')).toBe(true);
        expect(state.computeFileTree.mock.calls.some(call => call[0].operation.type === 'flatten')).toBe(true);

        fireEvent.click(screen.getByTestId('file-node-docs'));
        await screen.findByTestId('file-node-docs/inside.txt');
        expect(state.computeFileTree.mock.calls.some(call => call[0].operation.type === 'toggle')).toBe(true);
        expect(state.computeFileTree.mock.calls.some(call => call[0].operation.type === 'set-children')).toBe(true);

        fireEvent.click(screen.getByTestId('file-node-docs/inside.txt'));
        expect(onFileSelect).toHaveBeenCalledWith('docs/inside.txt');
    });
});
