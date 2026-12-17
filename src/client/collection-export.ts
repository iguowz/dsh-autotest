/** 工作台集合导出的纯函数：无 DOM/Node 依赖，浏览器下载与 Node 单测共用同一实现。 */
export type ExportFormat = 'json' | 'csv' | 'excel' | 'html';
export interface ExportColumn {
  key: string;
  label: string;
  /** 长代码块在 HTML 中使用独立等宽代码区，避免挤压其他列。 */
  format?: 'code';
}
export interface ExportTable {
  title: string;
  columns: readonly ExportColumn[];
  rows: readonly Record<string, unknown>[];
}
export interface ExportDocument {
  title: string;
  subtitle?: string;
  generatedAt: number;
  tables: readonly ExportTable[];
}

const FORMULA_PREFIX = /^[=+\-@\t\r]/;
function text(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  return JSON.stringify(value, null, 2);
}
function csvCell(value: unknown): string {
  let raw = text(value);
  // 导出到电子表格时中和公式注入；原始 JSON 导出不受影响。
  if (FORMULA_PREFIX.test(raw)) raw = `'${raw}`;
  return /[",\r\n]/.test(raw) ? `"${raw.replaceAll('"', '""')}"` : raw;
}
export function buildJsonExport(doc: ExportDocument): string {
  const tables = doc.tables.map((table) => ({
    title: table.title,
    columns: table.columns.map((column) => ({ key: column.key, label: column.label })),
    rows: table.rows,
  }));
  return JSON.stringify({ schema_version: 1, generator: 'dsh-autotest', ...doc, tables }, null, 2);
}
export function buildCsvExport(table: ExportTable): string {
  const lines = [table.columns.map((column) => csvCell(column.label)).join(',')];
  for (const row of table.rows) lines.push(table.columns.map((column) => csvCell(row[column.key])).join(','));
  return '\ufeff' + lines.join('\r\n') + '\r\n';
}
function xml(value: unknown): string {
  return text(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}
/** Excel 2003 SpreadsheetML（.xls，UTF-8），无需第三方压缩库即可被 Excel/WPS 打开。 */
export function buildExcelExport(doc: ExportDocument): string {
  const worksheet = doc.tables
    .map((table, index) => {
      const rows = [
        `<Row><Cell ss:StyleID="title"><Data ss:Type="String">${xml(table.title)}</Data></Cell></Row>`,
        `<Row>${table.columns.map((column) => `<Cell ss:StyleID="header"><Data ss:Type="String">${xml(column.label)}</Data></Cell>`).join('')}</Row>`,
        ...table.rows.map(
          (row) =>
            `<Row>${table.columns
              .map((column) => {
                const value = row[column.key];
                const numeric = typeof value === 'number' && Number.isFinite(value);
                return `<Cell><Data ss:Type="${numeric ? 'Number' : 'String'}">${xml(numeric ? value : text(value))}</Data></Cell>`;
              })
              .join('')}</Row>`,
        ),
      ].join('');
      return `<Worksheet ss:Name="${xml(table.title.slice(0, 31).replace(/[\\/?*[\]:]/g, '_'))}"><Table>${rows}</Table></Worksheet>`;
    })
    .join('');
  return `<?xml version="1.0" encoding="UTF-8"?><?mso-application progid="Excel.Sheet"?><Workbook xmlns="urn:schemas-microsoft-com:office:spreadsheet" xmlns:ss="urn:schemas-microsoft-com:office:spreadsheet"><Styles><Style ss:ID="title"><Font ss:Bold="1" ss:Size="14"/></Style><Style ss:ID="header"><Font ss:Bold="1"/><Interior ss:Color="#EFF6FF" ss:Pattern="Solid"/></Style></Styles>${worksheet}</Workbook>`;
}
export function buildHtmlExport(doc: ExportDocument): string {
  const visualLength = (value: string): number =>
    [...value].reduce((total, char) => total + (char.codePointAt(0)! > 0x2e80 ? 2 : 1), 0);
  const widthOf = (table: ExportTable, column: ExportColumn): number => {
    let longest = visualLength(column.label);
    for (const row of table.rows) {
      for (const line of text(row[column.key]).split(/\r?\n/).slice(0, 4)) {
        longest = Math.max(longest, visualLength(line));
      }
    }
    return Math.max(88, Math.min(420, longest * 7.5 + 28));
  };
  const sections = doc.tables
    .map((table) => {
      const regular = table.columns.filter((column) => column.format !== 'code');
      const codeColumns = table.columns.filter((column) => column.format === 'code');
      // 每列只根据单元格内容测量一次；宽表格/批量导出时避免重复扫描所有行。
      const regularWidths = regular.map((column) => widthOf(table, column));
      const width = regularWidths.reduce((sum, value) => sum + value, 0);
      const grid =
        regular.length === 0
          ? ''
          : `<div class="table-wrap"><table style="width:${width}px"><colgroup>${regular
              .map((_column, index) => `<col style="width:${regularWidths[index]}px">`)
              .join(
                '',
              )}</colgroup><thead><tr>${regular.map((column) => `<th scope="col">${xml(column.label)}</th>`).join('')}</tr></thead><tbody>${
              table.rows.length === 0
                ? `<tr><td colspan="${regular.length}">No records</td></tr>`
                : table.rows
                    .map(
                      (row) =>
                        `<tr>${regular.map((column) => `<td>${xml(text(row[column.key]))}</td>`).join('')}</tr>`,
                    )
                    .join('')
            }</tbody></table></div>`;
      // 长 DSL 等代码字段放在表格下方全宽展示，避免右侧列被横向滚动裁切或挤压。
      const codeBlocks = table.rows
        .flatMap((row) =>
          codeColumns.map((column) => {
            const nameColumn = regular.find((candidate) => candidate.key === 'name') ?? regular[0];
            const name = nameColumn !== undefined ? text(row[nameColumn.key]) : table.title;
            return `<details class="code-block" open><summary>${xml(column.label)} · ${xml(name)}</summary><pre>${xml(text(row[column.key]))}</pre></details>`;
          }),
        )
        .join('');
      return `<section><h2>${xml(table.title)}</h2>${grid}${codeBlocks}</section>`;
    })
    .join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${xml(doc.title)}</title><style>body{margin:0;background:#f8fafc;color:#0f172a;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:1280px;margin:0 auto;padding:32px 24px}h1{margin:0 0 6px;font-size:24px}.sub{color:#475569;margin:0 0 6px}.meta{color:#64748b;font-size:12px;margin-bottom:24px}section{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px;margin:0 0 18px;box-shadow:0 1px 2px rgba(15,23,42,.04)}h2{margin:0 0 12px;font-size:16px}.table-wrap{overflow-x:auto}table{border-collapse:collapse;table-layout:fixed;font-size:12.5px}th,td{padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:left;vertical-align:top}td{white-space:pre-wrap;overflow-wrap:anywhere}th{background:#eff6ff;color:#1e3a8a;font-weight:650;white-space:nowrap}.code-block{margin:12px 0 0;border:1px solid #e2e8f0;border-radius:8px;background:#f8fafc;overflow:hidden}.code-block summary{cursor:pointer;padding:8px 12px;color:#1d4ed8;font-size:12px;font-weight:600}.code-block pre{margin:0;padding:12px;border-top:1px solid #e2e8f0;background:#fff;overflow:auto;white-space:pre;font:12px/1.55 ui-monospace,monospace}footer{color:#64748b;font-size:12px;text-align:center;margin-top:24px}@media print{body{background:#fff}main{padding:0}section{break-inside:avoid;box-shadow:none}table{width:100%!important}.code-block pre{white-space:pre-wrap}}</style></head><body><main><h1>${xml(doc.title)}</h1>${doc.subtitle ? `<p class="sub">${xml(doc.subtitle)}</p>` : ''}<p class="meta">dsh-autotest · ${xml(new Date(doc.generatedAt).toISOString())} · redacted export</p>${sections}<footer>Generated by dsh-autotest · self-contained offline HTML</footer></main></body></html>`;
}
export function buildExport(
  doc: ExportDocument,
  format: ExportFormat,
): { text: string; mime: string; extension: string } {
  if (format === 'json') return { text: buildJsonExport(doc), mime: 'application/json', extension: 'json' };
  if (format === 'csv')
    return {
      text: doc.tables.map(buildCsvExport).join('\r\n'),
      mime: 'text/csv;charset=utf-8',
      extension: 'csv',
    };
  if (format === 'excel')
    return { text: buildExcelExport(doc), mime: 'application/vnd.ms-excel', extension: 'xls' };
  return { text: buildHtmlExport(doc), mime: 'text/html;charset=utf-8', extension: 'html' };
}
export function exportFilename(
  kind: 'cases' | 'reports' | 'memories',
  format: ExportFormat | 'share',
  count: number,
  now: number,
  variant = '',
): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const scope = count === 1 ? 'item' : `batch-${count}`;
  const suffix = variant === '' ? '' : `-${variant}`;
  return `dsh-autotest-${kind}-${scope}${suffix}-${stamp}.${format === 'excel' ? 'xls' : format === 'share' ? 'html' : format}`;
}

export function selectExportRows<T>(
  items: readonly T[],
  selectedIds: ReadonlySet<string>,
  idOf: (item: T) => string,
): T[] {
  return selectedIds.size === 0 ? [...items] : items.filter((item) => selectedIds.has(idOf(item)));
}
