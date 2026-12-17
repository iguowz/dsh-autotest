/** 工作台集合导出的纯函数：无 DOM/Node 依赖，浏览器下载与 Node 单测共用同一实现。 */
export type ExportFormat = 'json' | 'csv' | 'excel' | 'html';
export interface ExportColumn {
  key: string;
  label: string;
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
  const sections = doc.tables
    .map(
      (table) =>
        `<section><h2>${xml(table.title)}</h2><div class="table-wrap"><table><thead><tr>${table.columns.map((column) => `<th scope="col">${xml(column.label)}</th>`).join('')}</tr></thead><tbody>${
          table.rows.length === 0
            ? `<tr><td colspan="${table.columns.length}">No records</td></tr>`
            : table.rows
                .map(
                  (row) =>
                    `<tr>${table.columns.map((column) => `<td>${xml(row[column.key])}</td>`).join('')}</tr>`,
                )
                .join('')
        }</tbody></table></div></section>`,
    )
    .join('');
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${xml(doc.title)}</title><style>body{margin:0;background:#f8fafc;color:#0f172a;font:14px/1.6 system-ui,-apple-system,"Segoe UI",sans-serif}main{max-width:1280px;margin:0 auto;padding:32px 24px}h1{margin:0 0 6px;font-size:24px}.sub{color:#475569;margin:0 0 6px}.meta{color:#64748b;font-size:12px;margin-bottom:24px}section{background:#fff;border:1px solid #e2e8f0;border-radius:12px;padding:18px;margin:0 0 18px;box-shadow:0 1px 2px rgba(15,23,42,.04)}h2{margin:0 0 12px;font-size:16px}.table-wrap{overflow-x:auto}table{width:max-content;min-width:100%;border-collapse:collapse;table-layout:auto;font-size:12.5px}th,td{padding:8px 12px;border-bottom:1px solid #e2e8f0;text-align:left;vertical-align:top}td{min-width:64px;max-width:420px;white-space:pre-wrap;overflow-wrap:anywhere}th{background:#eff6ff;color:#1e3a8a;font-weight:650;white-space:nowrap;position:sticky;top:0}footer{color:#64748b;font-size:12px;text-align:center;margin-top:24px}@media print{body{background:#fff}main{padding:0}section{break-inside:avoid;box-shadow:none}th{position:static}table{min-width:0;width:100%}td{max-width:none}}</style></head><body><main><h1>${xml(doc.title)}</h1>${doc.subtitle ? `<p class="sub">${xml(doc.subtitle)}</p>` : ''}<p class="meta">dsh-autotest · ${xml(new Date(doc.generatedAt).toISOString())} · redacted export</p>${sections}<footer>Generated by dsh-autotest · self-contained offline HTML</footer></main></body></html>`;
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
): string {
  const stamp = new Date(now)
    .toISOString()
    .replace(/[-:]/g, '')
    .replace(/\.\d+Z$/, 'Z');
  const scope = count === 1 ? 'item' : `batch-${count}`;
  return `dsh-autotest-${kind}-${scope}-${stamp}.${format === 'excel' ? 'xls' : format === 'share' ? 'html' : format}`;
}
export function selectExportRows<T>(
  items: readonly T[],
  selectedIds: ReadonlySet<string>,
  idOf: (item: T) => string,
): T[] {
  return selectedIds.size === 0 ? [...items] : items.filter((item) => selectedIds.has(idOf(item)));
}
