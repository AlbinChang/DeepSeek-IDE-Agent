import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { LikeC4PreviewApp } from '@/likec4-preview/LikeC4PreviewApp';

vi.mock('@likec4/core/model', () => ({
    LikeC4Model: { create: vi.fn((data: any) => data) },
}));
vi.mock('@likec4/diagram', () => ({
    LikeC4ModelProvider: ({ children, likec4model }: any) => (
        <div data-testid="likec4-model-provider" data-model={likec4model.id}>{children}</div>
    ),
    LikeC4Diagram: ({ view }: any) => <div data-testid="likec4-diagram">{view.id}</div>,
}));
vi.mock('@likec4/diagram/styles.css?raw', () => ({ default: '' }));

const snapshot = {
    root: '/workspace',
    updatedAt: 1,
    views: [{ id: 'index', title: 'System Context' }],
    modelData: { id: 'model-1', views: { index: { id: 'index', title: 'System Context' } } },
    errors: [{ message: 'bad relation', line: 3 }],
};

describe('LikeC4PreviewApp', () => {
    afterEach(() => cleanup());
    beforeEach(() => {
        window.history.pushState({}, '', '/?window=likec4-preview&root=%2Fworkspace');
        (window as any).electronAPI = {
            onLikeC4Snapshot: vi.fn(() => vi.fn()),
            getLikeC4Snapshot: vi.fn(async () => snapshot),
            refreshLikeC4Preview: vi.fn(async () => ({ success: true })),
        };
    });

    it('renders the selected view and parser errors', async () => {
        render(<LikeC4PreviewApp />);
        expect(await screen.findByTestId('likec4-diagram')).toHaveTextContent('index');
        expect(screen.getByTestId('likec4-model-provider')).toHaveAttribute('data-model', 'model-1');
        expect(screen.getByRole('alert')).toHaveTextContent('bad relation');
        expect(screen.getByLabelText('选择架构视图')).toHaveValue('index');
    });

    it('renders an empty state when no views exist', async () => {
        (window as any).electronAPI.getLikeC4Snapshot = vi.fn(async () => ({ ...snapshot, views: [] }));
        render(<LikeC4PreviewApp />);
        expect(await screen.findByTestId('likec4-preview-empty')).toBeInTheDocument();
    });

    it('refreshes through IPC', async () => {
        render(<LikeC4PreviewApp />);
        await screen.findByTestId('likec4-diagram');
        const { fireEvent } = await import('@testing-library/react');
        fireEvent.click(screen.getByRole('button', { name: '刷新' }));
        await waitFor(() => expect((window as any).electronAPI.refreshLikeC4Preview).toHaveBeenCalledWith('/workspace'));
    });
});
