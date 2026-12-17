import { describe, expect, it } from 'vitest';
import {
  buildCsvExport,
  buildExport,
  buildHtmlExport,
  buildJsonExport,
  exportFilename,
  selectExportRows,
  type ExportDocument,
} from '../../src/client/collection-export.js';

const doc: ExportDocument = {
  title: '用例 <测试>',
  subtitle: '导出样例',
  generatedAt: 1700000000000,
  tables: [
    {
      title: '用例',
      columns: [
        { key: 'name', label: '名称' },
        { key: 'steps', label: '步骤' },
        { key: 'note', label: '备注' },
      ],
      rows: [
        { name: '=HYPERLINK("x")', steps: 3, note: 'a,"b"\n第二行' },
        { name: '<script>alert(1)</script>', steps: 0, note: null },
      ],
    },
  ],
};
describe('workbench collection export', () => {
  it('exports structured JSON without losing raw values', () => {
    const parsed = JSON.parse(buildJsonExport(doc)) as {
      generator: string;
      tables: Array<{ rows: unknown[] }>;
    };
    expect(parsed.generator).toBe('dsh-autotest');
    expect(parsed.tables[0]?.rows).toHaveLength(2);
    expect(JSON.parse(buildJsonExport(doc))).toMatchObject({ schema_version: 1, title: doc.title });
  });
  it('produces RFC4180 CSV with BOM, escaped cells and formula neutralization', () => {
    const csv = buildCsvExport(doc.tables[0]!);
    expect(csv.startsWith('\ufeff名称,步骤,备注\r\n')).toBe(true);
    expect(csv).toContain('"\'=HYPERLINK(""x"")",3,"a,""b""\n第二行"');
  });
  it('produces Excel SpreadsheetML with typed cells and escaped worksheet names', () => {
    const excel = buildExport(doc, 'excel');
    expect(excel.extension).toBe('xls');
    expect(excel.mime).toBe('application/vnd.ms-excel');
    expect(excel.text).toContain('<?mso-application progid="Excel.Sheet"?>');
    expect(excel.text).toContain('<Data ss:Type="Number">3</Data>');
    expect(excel.text).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(excel.text).toContain('<Worksheet ss:Name="用例">');
  });
  it('produces self-contained escaped HTML suitable for export and share', () => {
    const html = buildHtmlExport(doc);
    expect(html).toContain('<!doctype html>');
    expect(html).toContain('&lt;测试&gt;');
    expect(html).toContain('&lt;script&gt;alert(1)&lt;/script&gt;');
    expect(html).not.toContain('<script>alert(1)</script>');
    expect(html).not.toMatch(/<script|https?:\/\//i);
    expect(html).toContain('redacted export');
    expect(html).toContain('table-layout:fixed');
    expect(html).toContain('<colgroup>');
  });
  it('renders long code columns in a fixed-width readable code area', () => {
    const html = buildHtmlExport({
      ...doc,
      tables: [
        {
          title: '用例',
          columns: [
            { key: 'name', label: 'name' },
            { key: 'dsl', label: 'dsl', format: 'code' },
          ],
          rows: [{ name: '快速巡检', dsl: { dsl_version: 1, steps: [{ action: 'wait_stable' }] } }],
        },
      ],
    });
    expect(html).not.toContain('<th scope="col">dsl</th>');
    expect(html).toContain('<details class="code-block" open><summary>dsl · 快速巡检</summary><pre>');
    expect(html).toContain('&quot;action&quot;: &quot;wait_stable&quot;');
    expect(html).toContain('.code-block pre{');
  });
  it('selects all by default or explicit ids and creates scoped filenames', () => {
    const items = [{ id: 'a' }, { id: 'b' }];
    expect(selectExportRows(items, new Set(), (item) => item.id)).toEqual(items);
    expect(selectExportRows(items, new Set(['b']), (item) => item.id)).toEqual([{ id: 'b' }]);
    for (const format of ['json', 'csv', 'excel', 'html', 'share'] as const) {
      expect(exportFilename('reports', format, 2, 1700000000000)).toContain('dsh-autotest-reports-batch-2-');
    }
    expect(exportFilename('cases', 'excel', 1, 1700000000000)).toMatch(/item-.*\.xls$/);
    expect(exportFilename('cases', 'share', 1, 1700000000000)).toMatch(/\.html$/);
    expect(exportFilename('reports', 'json', 2, 1700000000000, 'simple')).toContain(
      'dsh-autotest-reports-batch-2-simple-',
    );
  });
});
