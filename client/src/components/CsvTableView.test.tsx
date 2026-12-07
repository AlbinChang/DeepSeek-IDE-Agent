import { cleanup, render, screen, waitFor, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CsvTableView } from './CsvTableView';
import { parseCsvContent } from '@/utils/csvParser';
import { sliceCsvPage } from '@/utils/csvParserProtocol';
import type { CsvData } from '@/utils/csvParser';
import type { CsvPage } from '@/utils/csvParserClient';

const smallCsv: CsvData = {
  delimiter: ',',
  headers: ['name', 'value'],
  rows: [
    ['short', 'prefix-middle-SUFFIX'],
    ['multiline', 'first line\r\nsecond, "quoted" line\nLAST LINE'],
  ],
};

const initialPage = (data: CsvData, sessionId = 1): CsvPage => sliceCsvPage(data, sessionId, 0, 0);
const unusedPageLoader = () => vi.fn<(rowOffset: number, columnOffset: number) => Promise<CsvPage>>();

afterEach(cleanup);

describe('CsvTableView', () => {
  it('通过点击和 Enter/Space 打开完整值，支持复制、Escape 与焦点恢复', async () => {
    const user = userEvent.setup();
    const writeText = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });

    render(<CsvTableView csvData={initialPage(smallCsv)} fileName="sample.csv" onLoadPage={unusedPageLoader()} />);

    const firstCell = screen.getByRole('button', { name: '查看第 1 行第 2 列的完整值' });
    await user.click(firstCell);
    expect(screen.getByRole('dialog')).toHaveTextContent('prefix-middle-SUFFIX');

    await user.click(screen.getByRole('button', { name: '复制完整值' }));
    expect(writeText).toHaveBeenCalledWith('prefix-middle-SUFFIX');
    expect(await screen.findByRole('status')).toHaveTextContent('已复制');

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    await waitFor(() => expect(firstCell).toHaveFocus());

    await user.keyboard('{Enter}');
    expect(screen.getByRole('dialog')).toBeInTheDocument();
    await user.keyboard('{Escape}');
    await waitFor(() => expect(firstCell).toHaveFocus());

    const secondCell = screen.getByRole('button', { name: '查看第 2 行第 2 列的完整值' });
    secondCell.focus();
    await user.keyboard(' ');
    expect(screen.getByRole('dialog').querySelector('pre')).toHaveProperty(
      'textContent',
      'first line\r\nsecond, "quoted" line\nLAST LINE',
    );
    await user.keyboard('{Escape}');
    await waitFor(() => expect(secondCell).toHaveFocus());
  });

  it('按当前列页显示稀疏行，缺失字段使用空字符串', async () => {
    const user = userEvent.setup();
    const view = render(<CsvTableView
      csvData={initialPage({ headers: ['a', 'b', 'Column 3'], rows: [['only-a']], delimiter: ',' })}
      fileName="sparse.csv"
      onLoadPage={unusedPageLoader()}
    />);

    const table = within(view.container);
    expect(table.getByRole('button', { name: '查看第 1 行第 2 列的完整值' })).toHaveTextContent('');
    await user.click(table.getByRole('button', { name: '查看第 1 行第 3 列的完整值' }));
    expect(table.getByRole('dialog').querySelector('pre')).toHaveProperty('textContent', '');
  });

  it('大解析结果仅将有界首页交给虚拟表格，DOM 不随总行列增长', () => {
    const sourceRows = ['id,value,note'];
    for (let i = 0; i < 50_000; i++) {
      sourceRows.push(`${i},"value, ${i}","line one\nline two ${i}"`);
    }
    const parsed = parseCsvContent(sourceRows.join('\r\n'))!;

    const { container } = render(<CsvTableView
      csvData={initialPage(parsed)}
      fileName="large.csv"
      onLoadPage={unusedPageLoader()}
    />);
    expect(container.querySelectorAll('tbody tr').length).toBeGreaterThan(0);
    expect(container.querySelectorAll('tbody tr').length).toBeLessThan(150);
    expect(container.querySelectorAll('thead th')).toHaveLength(4);
    expect(screen.getByText(/large.csv — 50000 行 × 3 列/)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '查看第 50000 行第 1 列的完整值' })).not.toBeInTheDocument();
  });

  it('宽表通过 Worker 页数据翻列，DOM 有界且弹窗保留真实列索引与值', async () => {
    const user = userEvent.setup();
    const headers = Array.from({ length: 120 }, (_, index) => `column-${index + 1}`);
    const wideRow = headers.map((_, index) => `value-${index + 1}`);
    const data: CsvData = { headers, rows: [wideRow, ['short-row']], delimiter: ',' };
    const loadPage = vi.fn(async (rowOffset: number, columnOffset: number) =>
      sliceCsvPage(data, 1, rowOffset, columnOffset));
    const { container } = render(<CsvTableView
      csvData={initialPage(data)}
      fileName="wide.csv"
      onLoadPage={loadPage}
    />);

    expect(container.querySelectorAll('thead th')).toHaveLength(51);
    for (const row of container.querySelectorAll('tbody tr')) {
      expect(row.querySelectorAll('td').length).toBeLessThanOrEqual(51);
    }
    expect(screen.queryByRole('button', { name: '查看第 1 行第 51 列的完整值' })).not.toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: '下一页列' }));
    expect(loadPage).toHaveBeenLastCalledWith(0, 50);
    expect(screen.getByRole('button', { name: '查看第 1 行第 51 列的完整值' })).toHaveTextContent('value-51');

    await user.click(screen.getByRole('button', { name: '下一页列' }));
    expect(screen.getByRole('button', { name: '下一页列' })).toBeDisabled();
    expect(container.querySelectorAll('thead th')).toHaveLength(21);
    await user.click(screen.getByRole('button', { name: '查看第 1 行第 120 列的完整值' }));
    const dialog = within(container).getByRole('dialog');
    expect(dialog).toHaveTextContent('第 1 行，第 120 列');
    expect(dialog.querySelector('pre')).toHaveProperty('textContent', 'value-120');

    await user.keyboard('{Escape}');
    await user.click(screen.getByRole('button', { name: '上一页列' }));
    expect(loadPage).toHaveBeenLastCalledWith(0, 50);
    expect(screen.getByRole('button', { name: '查看第 1 行第 51 列的完整值' })).toBeInTheDocument();
  });

  it('行列可组合前后翻页，最后一页使用全局行号、列号和真实值', async () => {
    const user = userEvent.setup();
    const data: CsvData = {
      delimiter: ',',
      headers: Array.from({ length: 51 }, (_, column) => `column-${column + 1}`),
      rows: Array.from({ length: 501 }, (_, row) =>
        Array.from({ length: 51 }, (_, column) => `r${row + 1}c${column + 1}`)),
    };
    const loadPage = vi.fn(async (rowOffset: number, columnOffset: number) =>
      sliceCsvPage(data, 9, rowOffset, columnOffset));
    render(<CsvTableView csvData={initialPage(data, 9)} fileName="paged.csv" onLoadPage={loadPage} />);

    await user.click(screen.getByRole('button', { name: '下一页行' }));
    expect(loadPage).toHaveBeenLastCalledWith(500, 0);
    await user.click(screen.getByRole('button', { name: '下一页列' }));
    expect(loadPage).toHaveBeenLastCalledWith(500, 50);
    expect(screen.getByRole('button', { name: '下一页行' })).toBeDisabled();
    expect(screen.getByRole('button', { name: '下一页列' })).toBeDisabled();

    await user.click(screen.getByRole('button', { name: '查看第 501 行第 51 列的完整值' }));
    expect(screen.getByRole('dialog')).toHaveTextContent('第 501 行，第 51 列');
    expect(screen.getByRole('dialog').querySelector('pre')).toHaveProperty('textContent', 'r501c51');
    await user.keyboard('{Escape}');

    await user.click(screen.getByRole('button', { name: '上一页行' }));
    expect(loadPage).toHaveBeenLastCalledWith(0, 50);
    await user.click(screen.getByRole('button', { name: '上一页列' }));
    expect(loadPage).toHaveBeenLastCalledWith(0, 0);
    expect(screen.getByRole('button', { name: '查看第 1 行第 1 列的完整值' })).toHaveTextContent('r1c1');
  });

  it('新首页到达时使进行中的旧页失效，迟到结果不能覆盖新内容', async () => {
    const user = userEvent.setup();
    const oldData: CsvData = {
      delimiter: ',', headers: ['old'], rows: Array.from({ length: 501 }, (_, row) => [`old-${row + 1}`]),
    };
    let resolveOldPage!: (page: CsvPage) => void;
    const oldPagePromise = new Promise<CsvPage>((resolve) => { resolveOldPage = resolve; });
    const loadPage = vi.fn(() => oldPagePromise);
    const view = render(<CsvTableView csvData={initialPage(oldData)} fileName="old.csv" onLoadPage={loadPage} />);
    await user.click(screen.getByRole('button', { name: '下一页行' }));

    const newData: CsvData = { delimiter: ',', headers: ['new'], rows: [['new-value']] };
    view.rerender(<CsvTableView csvData={initialPage(newData, 2)} fileName="new.csv" onLoadPage={loadPage} />);
    resolveOldPage(sliceCsvPage(oldData, 1, 500, 0));

    await waitFor(() => expect(screen.getByRole('button', { name: '查看第 1 行第 1 列的完整值' })).toHaveTextContent('new-value'));
    expect(screen.queryByText('old-501')).not.toBeInTheDocument();
    expect(screen.queryByRole('status')).not.toBeInTheDocument();
  });

  it('空页显示全局零行零列，不生成虚假单元格', () => {
    const { container } = render(<CsvTableView
      csvData={{ sessionId: 1, delimiter: ',', totalRows: 0, totalColumns: 0, rowOffset: 0, columnOffset: 0, headers: [], rows: [] }}
      fileName="empty.csv"
      onLoadPage={unusedPageLoader()}
    />);
    expect(screen.getByText(/empty.csv — 0 行 × 0 列/)).toBeInTheDocument();
    expect(container.querySelectorAll('tbody tr')).toHaveLength(0);
    expect(container.querySelectorAll('thead th')).toHaveLength(1);
  });
});
