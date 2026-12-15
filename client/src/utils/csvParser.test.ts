import { describe, expect, it } from 'vitest';
import { createIndexedCsvDataset, parseCsvContent, sliceIndexedCsvPage } from './csvParser';
import { sliceCsvPage } from './csvParserProtocol';
describe('parseCsvContent', () => { it('保留引号内 CRLF/LF、分隔符和双引号转义', () => {
        const result = parseCsvContent('name,note\r\nalpha,"first, line\r\nsecond ""quoted"" line\nlast"');
        expect(result).toEqual({ delimiter: ',', headers: ['name', 'note'],
            rows: [['alpha', 'first, line\r\nsecond "quoted" line\nlast']], });
    });
    it.each([['comma', 'a,b\n  left  , right \n', ',', [['  left  ', ' right ']]],
        ['semicolon', 'a;b\n1;2\n', ';', [['1', '2']]], ['pipe', 'a|b\n1|2\n', '|', [['1', '2']]],
        ['tab', 'a\tb\n1\t2\n', '\t', [['1', '2']]],])('检测并解析 %s 分隔符，且不裁剪字段', (_name, content, delimiter, rows) => {
        expect(parseCsvContent(content)).toEqual({ headers: ['a', 'b'], rows, delimiter });
    });
    it('TSV 模式强制使用制表符并保留逗号', () => { expect(parseCsvContent('a\tb\n1,2\t3', true)?.rows).toEqual([['1,2', '3']]);
    });
    it('跳过真正的空行，补齐表头但保留稀疏数据行', () => { const result = parseCsvContent('a,b\n\n1\n  ,  \n2,3,4');
        expect(result).toEqual({ delimiter: ',', headers: ['a', 'b', 'Column 3'],
            rows: [['1'], ['  ', '  '], ['2', '3', '4']], });
    });
    it('空输入返回 null', () => { expect(parseCsvContent('')).toBeNull();
        expect(parseCsvContent('\r\n\n')).toBeNull();
    });
});
describe('索引化 CSV 数据集', () => { it('与完整解析在引号、空行、混合换行和稀疏列场景下逐页一致', () => { const samples = [
            'name,note\r\nalpha,"first, line\r\nsecond ""quoted"" line\nlast"\n\ndelta,',
            'a,b,c\n1,2\n3,4,5\n\n,,\n  ,  ', 'a"b"c,d"e\nx,"unclosed quote\nstill,field', 'only-header',
            'a;b\r\n1;2\r\n', 'a|b\n1|2', 'a\tb\n"x\ty"\t2', ];
        for (const content of samples) { const expected = parseCsvContent(content);
            const dataset = createIndexedCsvDataset(content);
            expect(dataset === null).toBe(expected === null);
            if (!expected || !dataset)
                continue;
            expect(dataset.delimiter).toBe(expected.delimiter);
            expect(dataset.recordCount).toBe(expected.rows.length + 1);
            expect(dataset.maxColumns).toBe(expected.headers.length);
            for (const [rowOffset, columnOffset] of [[0, 0], [1, 0], [0, 1], [2, 2], [999, 999], [-5, -5],
                [Number.NaN, 0],] as Array<[ number, number
            ]>) {
                expect(sliceIndexedCsvPage(dataset, 7, rowOffset, columnOffset, 500, 50), `${JSON.stringify(content)} @ ${rowOffset},${columnOffset}`).toEqual(sliceCsvPage(expected, 7, rowOffset, columnOffset));
            }
        }
    });
    it('分页窗口只解析所需字段且保持真实总行列数', () => { const rows = ['id,value,extra'];
        for (let index = 0; index < 1000; index += 1) {
            rows.push(`${index},"quoted,${index}",tail-${index}`);
        }
        const content = rows.join('\n');
        const dataset = createIndexedCsvDataset(content)!;
        expect(dataset.recordCount).toBe(1001);
        expect(dataset.maxColumns).toBe(3);
        const middle = sliceIndexedCsvPage(dataset, 3, 500, 1, 500, 50);
        expect(middle.totalRows).toBe(1000);
        expect(middle.totalColumns).toBe(3);
        expect(middle.rowOffset).toBe(500);
        expect(middle.columnOffset).toBe(1);
        expect(middle.headers).toEqual(['value', 'extra']);
        expect(middle.rows[0]).toEqual(['quoted,500', 'tail-500']);
        expect(middle.rows).toHaveLength(500);
    });
});
