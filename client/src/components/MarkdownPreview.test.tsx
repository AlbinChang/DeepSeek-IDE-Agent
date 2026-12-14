import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { MarkdownPreview } from './MarkdownPreview';
import { splitMarkdownIntoChunks } from '@/utils/markdownChunks';

vi.mock('@/services/electron-bridge', () => ({
  electronBridge: {
    readFileBinary: vi.fn(async () => ({ success: false, error: 'not needed' })),
    fileExists: vi.fn(async () => ({ success: true, exists: true })),
  },
}));

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function createLargeMarkdown(): string {
  const sections = Array.from({ length: 24 }, (_, index) => (
    `## Section ${index + 1}\n\n${`Paragraph ${index + 1} ${'content '.repeat(180)}\n\n`}`
  ));
  return `# Large Markdown\n\n${sections.join('')}LAST_SECTION_MARKER`;
}

describe('MarkdownPreview large document rendering', () => {
  it('小文档保持单文档 DOM，不引入分块包装', () => {
    const { container } = render(<MarkdownPreview content={'# Small\n\nhello'} />);
    expect(container.querySelector('[data-markdown-mode="single"]')).not.toBeNull();
    expect(container.querySelectorAll('.markdown-chunk')).toHaveLength(0);
    expect(screen.getByText('hello')).toBeInTheDocument();
  });

  it('大文档先渲染首个分块，空闲时渐进挂载其余分块且不丢内容', async () => {
    const content = createLargeMarkdown();
    const expectedChunks = splitMarkdownIntoChunks(content);
    expect(expectedChunks.length).toBeGreaterThan(2);

    const { container } = render(<MarkdownPreview content={content} filePath="large.md" />);
    expect(container.querySelector('[data-markdown-mode="chunked"]')).not.toBeNull();
    expect(container.querySelectorAll('.markdown-chunk')).toHaveLength(1);
    expect(screen.getByTestId('markdown-chunk-placeholder')).toBeInTheDocument();

    await waitFor(() => expect(container).toHaveTextContent('LAST_SECTION_MARKER'));
    expect(container.querySelectorAll('.markdown-chunk')).toHaveLength(expectedChunks.length);
    expect(screen.queryByTestId('markdown-chunk-placeholder')).not.toBeInTheDocument();
    expect(container).toHaveTextContent('Section 1');
    expect(container).toHaveTextContent('Section 24');
  });

  it('打开查找时立即挂载全部分块，保证全文查找不被惰性渲染截断', async () => {
    const content = createLargeMarkdown();
    const expectedChunks = splitMarkdownIntoChunks(content);
    const { container } = render(<MarkdownPreview content={content} filePath="search.md" />);
    expect(screen.getByTestId('markdown-chunk-placeholder')).toBeInTheDocument();

    fireEvent.keyDown(window, { key: 'f', ctrlKey: true });

    await waitFor(() => {
      expect(container.querySelectorAll('.markdown-chunk')).toHaveLength(expectedChunks.length);
    });
    expect(screen.queryByTestId('markdown-chunk-placeholder')).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText('查找文本... (Enter 下一个)')).toBeInTheDocument();
  });
});
