import React, { useEffect, useState } from 'react';
import { TableVirtuoso } from 'react-virtuoso';
import { AlertTriangle, Table2 } from 'lucide-react';
import type { XlsxPreviewResult } from '@/utils/officePreview';

interface XlsxPreviewProps {
    /** 已解析的工作簿数据（解析在 Worker 完成，本组件只负责渲染）。 */
    result: XlsxPreviewResult;
}

const cellClass =
    'border-b border-r border-slate-200 px-2 py-1 text-[9pt] text-slate-700 whitespace-nowrap max-w-[300px] truncate';
const headClass =
    'border-b border-r border-slate-200 bg-slate-100 px-2 py-1 text-left text-[9pt] font-semibold text-slate-600';

/**
 * XLSX 只读预览：工作表切换 + 虚拟滚动表格。
 *
 * 大表（实测 5000 行）解析放在 Worker，渲染只用虚拟列表，DOM 行数恒定在可视区。
 */
export const XlsxPreview: React.FC<XlsxPreviewProps> = ({ result }) => {
    const [activeIndex, setActiveIndex] = useState(0);

    useEffect(() => {
        setActiveIndex(0);
    }, [result]);

    const sheets = result.sheets;
    if (sheets.length === 0) {
        return (
            <div className="flex h-full flex-col items-center justify-center gap-2 bg-white text-slate-500">
                <Table2 size={22} className="text-slate-400" />
                <div className="text-[9.5pt]">工作簿中没有可预览的工作表</div>
            </div>
        );
    }

    const active = Math.min(activeIndex, sheets.length - 1);
    const sheet = sheets[active];
    const rows = sheet.rows;

    return (
        <div className="flex h-full flex-col bg-white">
            {sheets.length > 1 && (
                <div className="flex shrink-0 items-center gap-1 overflow-x-auto border-b border-slate-200 bg-slate-50 px-2 py-1">
                    {sheets.map((item, index) => (
                        <button
                            key={item.name}
                            type="button"
                            onClick={() => setActiveIndex(index)}
                            className={`shrink-0 rounded px-2 py-0.5 text-[9pt] transition-colors ${
                                index === active
                                    ? 'bg-white font-semibold text-slate-800 shadow-sm ring-1 ring-slate-200'
                                    : 'text-slate-500 hover:bg-white/70 hover:text-slate-700'
                            }`}
                        >
                            {item.name}
                        </button>
                    ))}
                </div>
            )}

            <div className="flex shrink-0 items-center gap-3 border-b border-slate-200 px-2 py-1 text-[8.5pt] text-slate-500">
                <span className="font-medium text-slate-600">{sheet.name}</span>
                <span>{sheet.totalRows.toLocaleString('en-US')} 行 · {sheet.totalColumns} 列</span>
                {sheet.truncated && (
                    <span className="flex items-center gap-1 text-amber-600">
                        <AlertTriangle size={11} />
                        数据量超出预览上限，仅显示前一部分
                    </span>
                )}
                {result.skippedSheets > 0 && <span>跳过 {result.skippedSheets} 个空工作表</span>}
            </div>

            <div className="min-h-0 flex-1">
                {rows.length === 0 ? (
                    <div className="flex h-full items-center justify-center text-[9.5pt] text-slate-400">空工作表</div>
                ) : (
                    <TableVirtuoso
                        style={{ height: '100%' }}
                        data={rows}
                        fixedItemHeight={28}
                        defaultItemHeight={28}
                        increaseViewportBy={160}
                        fixedHeaderContent={() => (
                            <tr>
                                <th className={`${headClass} w-12 text-right`}>#</th>
                                {sheet.headers.map((header, index) => (
                                    <th key={index} className={headClass} title={header}>
                                        {header}
                                    </th>
                                ))}
                            </tr>
                        )}
                        itemContent={(rowIndex, row) => (
                            <>
                                <td className={`${cellClass} w-12 text-right text-slate-400`}>{rowIndex + 1}</td>
                                {sheet.headers.map((_, columnIndex) => (
                                    <td
                                        key={columnIndex}
                                        className={cellClass}
                                        title={row[columnIndex] ?? ''}
                                    >
                                        {row[columnIndex] ?? ''}
                                    </td>
                                ))}
                            </>
                        )}
                    />
                )}
            </div>
        </div>
    );
};

export default XlsxPreview;