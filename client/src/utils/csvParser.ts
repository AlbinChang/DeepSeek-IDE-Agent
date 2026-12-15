export interface CsvData {
    headers: string[];
    rows: string[][];
    delimiter: string;
}
/**
 * 索引化的 CSV 数据集：只在 worker 中扫描一次记录边界，
 * 翻页时仅解析当前页需要的 500×50 个字段，避免为大文件一次性物化全部行列字符串。
 */
export interface IndexedCsvDataset {
    content: string;
    delimiter: string;
    /** 每条非空逻辑记录的 [start, end) 字符区间（不含行终止符），扁平存储。 */
    recordBounds: Int32Array;
    recordCount: number;
    headerColumns: number;
    maxColumns: number;
}
const DELIMITER_CANDIDATES = [',', '\t', ';', '|'];
function parseRecordColumnWindow(dataset: IndexedCsvDataset, recordIndex: number, columnOffset: number, columnLimit: number): string[] {
    const bounds = dataset.recordBounds;
    let index = bounds[recordIndex * 2];
    const end = bounds[recordIndex * 2 + 1];
    const content = dataset.content;
    const delimiterCode = dataset.delimiter.charCodeAt(0);
    const windowEnd = columnOffset + columnLimit;
    const values: string[] = [];
    let columnIndex = 0;
    while (index <= end && columnIndex < windowEnd) { let fieldEnd = index;
        let hasQuote = false;
        while (fieldEnd < end) { const code = content.charCodeAt(fieldEnd);
            if (code === delimiterCode)
                break;
            if (code === 34) { hasQuote = true;
                break;
            }
            fieldEnd += 1;
        }
        let value: string;
        let nextIndex: number;
        if (!hasQuote) { value = fieldEnd > index ? content.slice(index, fieldEnd) : '';
            nextIndex = fieldEnd < end ? fieldEnd + 1 : end + 1;
        } else { const parts: string[] = [];
            let segmentStart = index;
            let scan = index;
            let inQuotes = false;
            while (scan < end) { const code = content.charCodeAt(scan);
                if (inQuotes) { if (code === 34) { if (content.charCodeAt(scan + 1) === 34) {
                            parts.push(content.slice(segmentStart, scan), '"');
                            scan += 2;
                            segmentStart = scan;
                            continue;
                        }
                        inQuotes = false;
                        parts.push(content.slice(segmentStart, scan));
                        scan += 1;
                        segmentStart = scan;
                        continue;
                    }
                    scan += 1;
                    continue;
                }
                if (code === 34) { parts.push(content.slice(segmentStart, scan));
                    inQuotes = true;
                    scan += 1;
                    segmentStart = scan;
                    continue;
                }
                if (code === delimiterCode)
                    break;
                scan += 1;
            }
            if (scan < end) { parts.push(content.slice(segmentStart, scan));
                value = parts.join('');
                nextIndex = scan + 1;
            } else { parts.push(content.slice(segmentStart, end));
                value = parts.join('');
                nextIndex = end + 1;
            }
        }
        if (columnIndex >= columnOffset && columnIndex < windowEnd)
            values.push(value);
        columnIndex += 1;
        if (nextIndex > end)
            break;
        index = nextIndex;
    }
    return values;
}
/**
 * 单次扫描建立记录区间索引：只记录每条逻辑记录的起止位置与列数，
 * 不在解析阶段生成任何单元格字符串。
 */
export function createIndexedCsvDataset(content: string, isTsv = false): IndexedCsvDataset | null { if (!content)
        return null;
    const delimiter = isTsv ? '\t' : detectDelimiter(content);
    const delimiterCode = delimiter.charCodeAt(0);
    let bounds = new Int32Array(256);
    let recordCount = 0;
    let recordStart = 0;
    let recordHasChars = false;
    let fieldCount = 0;
    let inQuotes = false;
    let headerColumns = 0;
    let maxColumns = 0;
    const finishRecord = (end: number) => { if (recordHasChars) { const required = (recordCount + 1) * 2;
            if (required > bounds.length) { const next = new Int32Array(Math.max(bounds.length * 2, required));
                next.set(bounds);
                bounds = next;
            }
            bounds[recordCount * 2] = recordStart;
            bounds[recordCount * 2 + 1] = end;
            const columns = fieldCount + 1;
            if (recordCount === 0)
                headerColumns = columns;
            if (columns > maxColumns)
                maxColumns = columns;
            recordCount += 1;
        }
        recordHasChars = false;
        fieldCount = 0;
    };
    for (let index = 0; index < content.length; index += 1) { const code = content.charCodeAt(index);
        if (inQuotes) { if (code === 34) { if (content.charCodeAt(index + 1) === 34) { index += 1;
                } else { inQuotes = false;
                }
            }
            continue;
        }
        if (code === 34) { inQuotes = true;
            recordHasChars = true;
            continue;
        }
        if (code === 13 || code === 10) { const lineEnd = index;
            if (code === 13 && content.charCodeAt(index + 1) === 10)
                index += 1;
            finishRecord(lineEnd);
            recordStart = index + 1;
            continue;
        }
        recordHasChars = true;
        if (code === delimiterCode)
            fieldCount += 1;
    }
    if (recordHasChars)
        finishRecord(content.length);
    if (recordCount === 0)
        return null;
    return { content, delimiter, recordBounds: bounds.slice(0, recordCount * 2), recordCount, headerColumns, maxColumns,
    };
}
/** 从索引数据集按窗口读取二维页，只解析窗口内字段，保留稀疏行语义。 */
export function sliceIndexedCsvPage(dataset: IndexedCsvDataset, sessionId: number, rowOffset: number, columnOffset: number, rowPageSize: number, columnPageSize: number): {
    sessionId: number;
    delimiter: string;
    totalRows: number;
    totalColumns: number;
    rowOffset: number;
    columnOffset: number;
    headers: string[];
    rows: string[][];
} { const totalRows = Math.max(0, dataset.recordCount - 1);
    const totalColumns = dataset.maxColumns;
    const safeRowOffset = Math.min(totalRows, Math.max(0, Math.trunc(rowOffset)));
    const safeColumnOffset = Math.min(totalColumns, Math.max(0, Math.trunc(columnOffset)));
    const windowColumns = Math.min(columnPageSize, Math.max(0, totalColumns - safeColumnOffset));
    const headers: string[] = [];
    if (windowColumns > 0) { const headerValues = parseRecordColumnWindow(dataset, 0, safeColumnOffset, windowColumns);
        for (let index = 0; index < windowColumns; index += 1) { const column = safeColumnOffset + index;
            headers.push(column < dataset.headerColumns
                ? (headerValues[index] ?? '')
                : `Column ${column + 1}`);
        }
    }
    const rowCount = Math.min(rowPageSize, Math.max(0, totalRows - safeRowOffset));
    const rows: string[][] = [];
    for (let rowIndex = 0; rowIndex < rowCount; rowIndex += 1) {
        rows.push(parseRecordColumnWindow(dataset, safeRowOffset + rowIndex + 1, safeColumnOffset, windowColumns));
    }
    return { sessionId, delimiter: dataset.delimiter, totalRows, totalColumns, rowOffset: safeRowOffset,
        columnOffset: safeColumnOffset, headers, rows, };
}
/**
 * 兼容完整物化 API（测试与少量调用方）：基于索引解析结果生成稀疏行。
 * 字段扫描与索引共享同一状态机，避免两套 CSV 语义分叉。
 */
export function parseCsvContent(content: string, isTsv = false): CsvData | null {
    const dataset = createIndexedCsvDataset(content, isTsv);
    if (!dataset)
        return null;
    const headers = parseRecordColumnWindow(dataset, 0, 0, dataset.maxColumns);
    const rows: string[][] = [];
    for (let recordIndex = 1; recordIndex < dataset.recordCount; recordIndex += 1) {
        rows.push(parseRecordColumnWindow(dataset, recordIndex, 0, dataset.maxColumns));
    }
    while (headers.length < dataset.maxColumns) {
        headers.push(`Column ${headers.length + 1}`);
    }
    return { headers, rows, delimiter: dataset.delimiter };
}
/** 只采样前 10 条逻辑记录，避免为大文件创建整份行数组。 */
function delimiterSample(content: string): string { let inQuotes = false;
    let recordCount = 0;
    let end = content.length;
    for (let i = 0; i < content.length; i++) { const char = content[i];
        if (char === '"') { if (inQuotes && content[i + 1] === '"') { i++;
            } else { inQuotes = !inQuotes;
            }
        } else if (!inQuotes && (char === '\r' || char === '\n')) { if (char === '\r' && content[i + 1] === '\n')
                i++;
            recordCount++;
            if (recordCount === 10) { end = i + 1;
                break;
            }
        }
    }
    return content.slice(0, end);
}
function detectDelimiter(content: string): string { const sample = delimiterSample(content);
    let bestDelimiter = ',';
    let bestCount = 0;
    for (const delimiter of DELIMITER_CANDIDATES) { const count = countDelimiterOutsideQuotes(sample, delimiter);
        if (count > bestCount) { bestCount = count;
            bestDelimiter = delimiter;
        }
    }
    return bestDelimiter;
}
function countDelimiterOutsideQuotes(content: string, delimiter: string): number { let count = 0;
    let inQuotes = false;
    for (let i = 0; i < content.length; i++) { const char = content[i];
        if (char === '"') { if (inQuotes && content[i + 1] === '"') { i++;
            } else { inQuotes = !inQuotes;
            }
        } else if (char === delimiter && !inQuotes) { count++;
        }
    }
    return count;
}
