import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeZipArchive } from './archive.mjs';

const INVALID_XML_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F]/gu;
const INVALID_SHEET_CHARS = /[\\/?*[\]:]+/gu;

function stripInvalidXml(value) {
  return String(value ?? '').replace(INVALID_XML_CONTROL_CHARS, '');
}

function escapeXml(value) {
  return stripInvalidXml(value)
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function safeSheetName(name) {
  const cleaned = stripInvalidXml(name)
    .replace(INVALID_SHEET_CHARS, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  const truncated = (cleaned || 'Лист1').slice(0, 31).trim();
  return truncated || 'Лист1';
}

function columnLetters(index) {
  let num = index + 1;
  let letters = '';
  while (num > 0) {
    const rem = (num - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    num = Math.floor((num - 1) / 26);
  }
  return letters;
}

function normalizeColumns(columns, rows) {
  if (Array.isArray(columns) && columns.length) {
    return columns.map((col, idx) => (typeof col === 'string'
      ? { key: col, label: col }
      : {
          key: String(col.key ?? idx),
          label: String(col.label ?? col.key ?? `Колонка ${idx + 1}`),
          width: Number.isFinite(Number(col.width)) ? Number(col.width) : null
        }));
  }
  const firstRow = Array.isArray(rows) && rows.length ? rows[0] : null;
  if (firstRow && !Array.isArray(firstRow) && typeof firstRow === 'object') {
    return Object.keys(firstRow).map((key) => ({ key, label: key, width: null }));
  }
  if (Array.isArray(firstRow)) {
    return firstRow.map((_, idx) => ({ key: String(idx), label: `Колонка ${idx + 1}`, width: null }));
  }
  return [{ key: 'value', label: 'Значение', width: null }];
}

function cellValue(row, col, colIndex) {
  if (Array.isArray(row)) return row[colIndex] ?? '';
  if (row && typeof row === 'object') return row[col.key] ?? '';
  return '';
}

function computeColumnWidths(columns, rows) {
  return columns.map((col, colIndex) => {
    if (col.width) return Math.min(60, Math.max(12, col.width));
    let maxLen = col.label.length;
    for (const row of rows) {
      const text = stripInvalidXml(cellValue(row, col, colIndex));
      for (const line of text.split(/\r?\n/u)) {
        if (line.length > maxLen) maxLen = line.length;
        if (maxLen >= 57) break;
      }
      if (maxLen >= 57) break;
    }
    return Math.min(60, Math.max(12, maxLen + 3));
  });
}

function inlineCell(ref, text, styleIndex) {
  const cleaned = stripInvalidXml(text);
  const preserve = /^\s|\s$|\n/u.test(cleaned) ? ' xml:space="preserve"' : '';
  return `<c r="${ref}" t="inlineStr" s="${styleIndex}"><is><t${preserve}>${escapeXml(cleaned)}</t></is></c>`;
}

function buildContentTypesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
</Types>`;
}

function buildRootRelsXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;
}

function buildWorkbookRelsXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
</Relationships>`;
}

function buildWorkbookXml(sheetName) {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(sheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;
}

function buildStylesXml() {
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="4">
    <font><sz val="11"/><color rgb="FF1D1D1F"/><name val="Liberation Sans"/></font>
    <font><b/><sz val="14"/><color rgb="FF1D1D1F"/><name val="Liberation Sans"/></font>
    <font><sz val="10"/><color rgb="FF55555A"/><name val="Liberation Sans"/></font>
    <font><b/><sz val="11"/><color rgb="FF1D1D1F"/><name val="Liberation Sans"/></font>
  </fonts>
  <fills count="3">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEAF1FB"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="2">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFD0D7DE"/></left>
      <right style="thin"><color rgb="FFD0D7DE"/></right>
      <top style="thin"><color rgb="FFD0D7DE"/></top>
      <bottom style="thin"><color rgb="FFD0D7DE"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="5">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"><alignment vertical="top" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="1" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="2" fillId="0" borderId="0" xfId="0" applyFont="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="3" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="center" wrapText="1"/></xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyBorder="1" applyAlignment="1"><alignment horizontal="left" vertical="top" wrapText="1"/></xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;
}

function buildWorksheetXml({ title, subtitle, columns, rows }) {
  const widths = computeColumnWidths(columns, rows);
  const lastCol = columnLetters(columns.length - 1);
  const sheetRows = [];
  const merges = [];
  let rowNum = 1;

  const cleanTitle = stripInvalidXml(title).trim();
  const cleanSubtitle = stripInvalidXml(subtitle).trim();

  if (cleanTitle) {
    sheetRows.push(`<row r="${rowNum}" ht="24" customHeight="1">${inlineCell(`A${rowNum}`, cleanTitle, 1)}</row>`);
    if (columns.length > 1) merges.push(`<mergeCell ref="A${rowNum}:${lastCol}${rowNum}"/>`);
    rowNum += 1;
  }

  if (cleanSubtitle) {
    sheetRows.push(`<row r="${rowNum}" ht="18" customHeight="1">${inlineCell(`A${rowNum}`, cleanSubtitle, 2)}</row>`);
    if (columns.length > 1) merges.push(`<mergeCell ref="A${rowNum}:${lastCol}${rowNum}"/>`);
    rowNum += 1;
  }

  const headerRowNum = rowNum;
  const headerCells = columns.map((col, idx) => inlineCell(`${columnLetters(idx)}${headerRowNum}`, col.label, 3)).join('');
  sheetRows.push(`<row r="${headerRowNum}" ht="26" customHeight="1">${headerCells}</row>`);
  rowNum += 1;

  for (const row of rows) {
    const cells = columns.map((col, idx) => inlineCell(`${columnLetters(idx)}${rowNum}`, cellValue(row, col, idx), 4)).join('');
    sheetRows.push(`<row r="${rowNum}">${cells}</row>`);
    rowNum += 1;
  }

  const lastRowNum = Math.max(headerRowNum, rowNum - 1);
  const colsXml = columns.map((_, idx) => `<col min="${idx + 1}" max="${idx + 1}" width="${widths[idx]}" customWidth="1"/>`).join('');
  const mergeXml = merges.length ? `<mergeCells count="${merges.length}">${merges.join('')}</mergeCells>` : '';
  const autoFilterXml = rows.length ? `<autoFilter ref="A${headerRowNum}:${lastCol}${lastRowNum}"/>` : '';

  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <dimension ref="A1:${lastCol}${lastRowNum}"/>
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">
      <pane ySplit="${headerRowNum}" topLeftCell="A${headerRowNum + 1}" activePane="bottomLeft" state="frozen"/>
    </sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="18"/>
  <cols>${colsXml}</cols>
  <sheetData>${sheetRows.join('')}</sheetData>
  ${autoFilterXml}
  ${mergeXml}
</worksheet>`;
}

/**
 * Generate a standard OOXML .xlsx buffer with zero external dependencies.
 */
export async function createXlsxBuffer({
  sheetName = 'Вопросы заседаний',
  title = '',
  subtitle = '',
  columns = [],
  rows = []
} = {}) {
  const safeRows = Array.isArray(rows) ? rows : [];
  const normalizedColumns = normalizeColumns(columns, safeRows);
  const normalizedSheetName = safeSheetName(sheetName);
  const workDir = await mkdtemp(join(tmpdir(), 'kafedra-xlsx-'));
  const outputPath = join(workDir, 'export.xlsx');

  try {
    await writeZipArchive(outputPath, {
      '[Content_Types].xml': buildContentTypesXml(),
      '_rels/.rels': buildRootRelsXml(),
      'xl/workbook.xml': buildWorkbookXml(normalizedSheetName),
      'xl/_rels/workbook.xml.rels': buildWorkbookRelsXml(),
      'xl/styles.xml': buildStylesXml(),
      'xl/worksheets/sheet1.xml': buildWorksheetXml({
        title,
        subtitle,
        columns: normalizedColumns,
        rows: safeRows
      })
    });
    return await readFile(outputPath);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}
