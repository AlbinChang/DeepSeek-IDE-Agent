import { describe, expect, it } from 'vitest';
import { parseCsvContent } from './csvParser';

describe('parseCsvContent', () => {
  it('保留引号内 CRLF/LF、分隔符和双引号转义', () => {
    const result = parseCsvContent('name,note\r\nalpha,"first, line\r\nsecond ""quoted"" line\nlast"');

    expect(result).toEqual({
      delimiter: ',',
      headers: ['name', 'note'],
      rows: [['alpha', 'first, line\r\nsecond "quoted" line\nlast']],
    });
  });

  it.each([
    ['comma', 'a,b\n  left  , right \n', ',', [['  left  ', ' right ']]],
    ['semicolon', 'a;b\n1;2\n', ';', [['1', '2']]],
    ['pipe', 'a|b\n1|2\n', '|', [['1', '2']]],
    ['tab', 'a\tb\n1\t2\n', '\t', [['1', '2']]],
  ])('检测并解析 %s 分隔符，且不裁剪字段', (_name, content, delimiter, rows) => {
    expect(parseCsvContent(content)).toEqual({ headers: ['a', 'b'], rows, delimiter });
  });

  it('TSV 模式强制使用制表符并保留逗号', () => {
    expect(parseCsvContent('a\tb\n1,2\t3', true)?.rows).toEqual([['1,2', '3']]);
  });

  it('跳过真正的空行，补齐表头但保留稀疏数据行', () => {
    const result = parseCsvContent('a,b\n\n1\n  ,  \n2,3,4');

    expect(result).toEqual({
      delimiter: ',',
      headers: ['a', 'b', 'Column 3'],
      rows: [['1'], ['  ', '  '], ['2', '3', '4']],
    });
  });

  it('空输入返回 null', () => {
    expect(parseCsvContent('')).toBeNull();
    expect(parseCsvContent('\r\n\n')).toBeNull();
  });
});
