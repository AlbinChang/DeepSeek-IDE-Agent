export interface CsvData {
  headers: string[];
  rows: string[][];
  delimiter: string;
}

const DELIMITER_CANDIDATES = [',', '\t', ';', '|'];

/**
 * 以流式状态机解析 CSV/TSV，换行只有在引号外才会结束记录。
 * 字段内容不会 trim，因此首尾空白与引号内的 CRLF/LF 都会原样保留。
 */
export function parseCsvContent(content: string, isTsv = false): CsvData | null {
  if (!content) return null;

  const delimiter = isTsv ? '\t' : detectDelimiter(content);
  const records: string[][] = [];
  let record: string[] = [];
  let field = '';
  let inQuotes = false;
  let recordTouched = false;

  const finishRecord = () => {
    record.push(field);
    if (recordTouched || record.length > 1 || field.length > 0) {
      records.push(record);
    }
    record = [];
    field = '';
    recordTouched = false;
  };

  for (let i = 0; i < content.length; i++) {
    const char = content[i];

    if (inQuotes) {
      recordTouched = true;
      if (char === '"') {
        if (content[i + 1] === '"') {
          field += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        field += char;
      }
      continue;
    }

    if (char === '\r' || char === '\n') {
      if (char === '\r' && content[i + 1] === '\n') i++;
      finishRecord();
      continue;
    }

    recordTouched = true;
    if (char === '"') {
      inQuotes = true;
    } else if (char === delimiter) {
      record.push(field);
      field = '';
    } else {
      field += char;
    }
  }

  if (recordTouched || record.length > 0 || field.length > 0) {
    finishRecord();
  }
  if (records.length === 0) return null;

  const headers = [...records[0]];
  const rows = records.slice(1);
  let maxColumns = headers.length;
  for (const row of rows) {
    if (row.length > maxColumns) maxColumns = row.length;
  }

  while (headers.length < maxColumns) {
    headers.push(`Column ${headers.length + 1}`);
  }

  // Keep rows sparse: the display layer supplies missing cells as empty strings.
  // Avoiding a rows × columns rectangular copy saves substantial work on wide CSVs.
  return { headers, rows, delimiter };
}

/** 只采样前 10 条逻辑记录，避免为大文件创建整份行数组。 */
function delimiterSample(content: string): string {
  let inQuotes = false;
  let recordCount = 0;
  let end = content.length;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (char === '"') {
      if (inQuotes && content[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (!inQuotes && (char === '\r' || char === '\n')) {
      if (char === '\r' && content[i + 1] === '\n') i++;
      recordCount++;
      if (recordCount === 10) {
        end = i + 1;
        break;
      }
    }
  }

  return content.slice(0, end);
}

function detectDelimiter(content: string): string {
  const sample = delimiterSample(content);
  let bestDelimiter = ',';
  let bestCount = 0;

  for (const delimiter of DELIMITER_CANDIDATES) {
    const count = countDelimiterOutsideQuotes(sample, delimiter);
    if (count > bestCount) {
      bestCount = count;
      bestDelimiter = delimiter;
    }
  }

  return bestDelimiter;
}

function countDelimiterOutsideQuotes(content: string, delimiter: string): number {
  let count = 0;
  let inQuotes = false;

  for (let i = 0; i < content.length; i++) {
    const char = content[i];
    if (char === '"') {
      if (inQuotes && content[i + 1] === '"') {
        i++;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (char === delimiter && !inQuotes) {
      count++;
    }
  }

  return count;
}
