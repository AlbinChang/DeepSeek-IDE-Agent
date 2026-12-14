import { describe, expect, it } from 'vitest';
import {
  estimateMarkdownChunkHeight,
  splitMarkdownIntoChunks,
} from './markdownChunks';

describe('splitMarkdownIntoChunks', () => {
  it('小文档保持原文单块输出', () => {
    const content = '# Title\n\nhello';
    expect(splitMarkdownIntoChunks(content)).toEqual([content]);
    expect(splitMarkdownIntoChunks('')).toEqual(['']);
  });

  it('按标题/空行安全切分大文档且拼接后与原文完全一致', () => {
    const sections = Array.from({ length: 30 }, (_, index) => {
      return `## Section ${index + 1}\n\n${`Paragraph ${index + 1} ${'content '.repeat(90)}\n\n`}`;
    });
    const content = `# Large Document\n\n${sections.join('')}`;
    const chunks = splitMarkdownIntoChunks(content, {
      threshold: 2_000,
      targetChars: 1_500,
      minChars: 300,
      maxChars: 4_000,
    });

    expect(chunks.length).toBeGreaterThan(3);
    expect(chunks.join('')).toBe(content);
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(4_000);
      expect(chunk.length).toBeGreaterThan(0);
    }
  });

  it('不会在围栏代码块内部切分', () => {
    const fenceBody = `${'const value = 1;\n'.repeat(200)}`;
    const content = [
      '# Before',
      '',
      '```ts',
      fenceBody.trimEnd(),
      '```',
      '',
      '# After',
      '',
      'tail '.repeat(100),
    ].join('\n');
    const chunks = splitMarkdownIntoChunks(content, {
      threshold: 500,
      targetChars: 600,
      minChars: 100,
      maxChars: 800,
    });

    expect(chunks.length).toBeGreaterThan(1);
    expect(chunks.join('')).toBe(content);
    for (const chunk of chunks) {
      expect((chunk.match(/```/g) || []).length % 2).toBe(0);
    }
  });

  it('包含引用式链接定义时保守退回单块，避免跨块解析失效', () => {
    const content = `# Links\n\n${'text '.repeat(2_000)}\n\n[guide]: ./guide.md\n`;
    const chunks = splitMarkdownIntoChunks(content, { threshold: 2_000 });
    expect(chunks).toEqual([content]);
  });

  it('极端长单行也会被切分且不丢字符', () => {
    const content = `${'x'.repeat(10_000)} ${'y'.repeat(10_000)}`;
    const chunks = splitMarkdownIntoChunks(content, {
      threshold: 1_000,
      targetChars: 2_000,
      minChars: 500,
      maxChars: 3_000,
    });
    expect(chunks.length).toBeGreaterThan(2);
    expect(chunks.join('')).toBe(content);
    expect(chunks.every(chunk => chunk.length <= 3_000)).toBe(true);
  });

  it('占位高度随行数与字符数增长且有上下界', () => {
    const shortHeight = estimateMarkdownChunkHeight('one line');
    const longHeight = estimateMarkdownChunkHeight(`${'line\n'.repeat(50)}${'x'.repeat(4_000)}`);
    expect(shortHeight).toBeGreaterThanOrEqual(120);
    expect(longHeight).toBeGreaterThan(shortHeight);
    expect(longHeight).toBeLessThanOrEqual(24_000);
    expect(estimateMarkdownChunkHeight('x'.repeat(5_000_000))).toBe(24_000);
  });
});
