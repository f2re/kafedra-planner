import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AppError } from '../../core/src/errors.mjs';
import { createXlsxBuffer } from '../../plan-docx/src/xlsx-writer.mjs';
import { readZipEntry, rewriteZipArchive, writeZipArchive } from '../../plan-docx/src/archive.mjs';
import {
  DOCUMENT_XML,
  bodyChildren,
  escapeXmlText,
  replaceBodyChild,
  replaceTableRows,
  replaceVisibleText,
  tableRows,
  wordVisibleText
} from '../../plan-docx/src/ooxml-shared.mjs';
import { assertDocxTemplate, clean, writeAudit } from './meeting-common.mjs';
import { listMeetingQuestions } from './meeting-questions.mjs';
import { renderMeetingDocumentXml } from './meeting-docx.mjs';
import { latestMeetingTemplateProfile } from './meeting-template-profile.mjs';

const INVALID_XML_CONTROL_CHARS = /[\x00-\x08\x0B\x0C\x0E-\x1F]/gu;
const MEDIA_TYPES = Object.freeze({
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  csv: 'text/csv; charset=utf-8',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
});

export const QUESTION_EXPORT_COLUMNS = Object.freeze([
  { key: 'meeting_date', label: 'Дата заседания', width: 14 },
  { key: 'protocol_number', label: 'Протокол №', width: 14 },
  { key: 'meeting_title', label: 'Заседание', width: 28 },
  { key: 'item_no', label: '№ вопроса', width: 12 },
  { key: 'title', label: 'Вопрос повестки', width: 42 },
  { key: 'heard_text', label: 'Слушали', width: 42 },
  { key: 'discussed_text', label: 'Обсудили', width: 42 },
  { key: 'decision_text', label: 'Решили', width: 44 },
  { key: 'responsible_raw', label: 'Ответственный', width: 24 },
  { key: 'due_date', label: 'Срок', width: 14 },
  { key: 'source_label', label: 'Источник', width: 26 }
]);

export const DEFAULT_QUESTION_EXPORT_COLUMN_KEYS = Object.freeze([
  'meeting_date',
  'protocol_number',
  'item_no',
  'title',
  'heard_text',
  'discussed_text',
  'decision_text',
  'responsible_raw',
  'due_date',
  'source_label'
]);

const COLUMN_MAP = new Map(QUESTION_EXPORT_COLUMNS.map((col) => [col.key, col]));

function safeText(value) {
  return String(value ?? '').replace(INVALID_XML_CONTROL_CHARS, '');
}

function xmlEscape(value) {
  return escapeXmlText(safeText(value))
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;');
}

function tabularDate(value) {
  const text = clean(value);
  if (!text) return '';
  const match = text.match(/^(20\d{2})-(\d{2})-(\d{2})$/u);
  if (!match) return text;
  return `${match[3]}.${match[2]}.${match[1]}`;
}

function russianDateLong(value) {
  const text = clean(value);
  if (!text) return 'Дата не указана';
  if (!/^\d{4}-\d{2}-\d{2}$/u.test(text)) return text;
  const date = new Date(`${text}T12:00:00Z`);
  if (Number.isNaN(date.getTime())) return text;
  return new Intl.DateTimeFormat('ru-RU', {
    day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC'
  }).format(date);
}

function resolveColumns(columns) {
  const requested = Array.isArray(columns) && columns.length
    ? columns
    : DEFAULT_QUESTION_EXPORT_COLUMN_KEYS;
  const resolved = [];
  const seen = new Set();
  for (const item of requested) {
    const key = typeof item === 'string' ? item : item?.key;
    const def = COLUMN_MAP.get(key);
    if (def && !seen.has(def.key)) {
      seen.add(def.key);
      resolved.push(def);
    }
  }
  return resolved.length ? resolved : DEFAULT_QUESTION_EXPORT_COLUMN_KEYS.map((key) => COLUMN_MAP.get(key));
}

function questionCellText(question, key) {
  switch (key) {
    case 'meeting_date':
      return tabularDate(question.meeting_date);
    case 'protocol_number':
      return question.protocol_number ? String(question.protocol_number) : '';
    case 'meeting_title':
      return question.meeting_title || '';
    case 'item_no':
      return Number.isFinite(question.item_no) ? String(question.item_no) : '';
    case 'title':
      return question.title || '';
    case 'heard_text':
      return question.heard_text || '';
    case 'discussed_text':
      return question.discussed_text || '';
    case 'decision_text':
      return question.decision_text || '';
    case 'responsible_raw':
      return question.responsible_raw || '';
    case 'due_date':
      return tabularDate(question.due_date);
    case 'source_label':
      return question.source_label || '';
    default:
      return '';
  }
}

function buildSubtitle(filters = {}, count = 0) {
  const parts = [`Вопросов: ${count}`];
  if (filters.year && String(filters.year).toLowerCase() !== 'all') {
    parts.push(`Год: ${filters.year}`);
  } else {
    parts.push('Период: все годы');
  }
  if (clean(filters.from) || clean(filters.to)) {
    parts.push(`Диапазон: ${tabularDate(filters.from) || '…'} – ${tabularDate(filters.to) || '…'}`);
  }
  if (clean(filters.q ?? filters.query)) {
    parts.push(`Поиск: «${clean(filters.q ?? filters.query)}»`);
  }
  const stateLabels = {
    decided: 'с решением',
    undecided: 'без решения',
    with_due_date: 'со сроком контроля',
    needs_review: 'требуют проверки'
  };
  if (filters.decisionState && stateLabels[filters.decisionState]) {
    parts.push(`Фильтр: ${stateLabels[filters.decisionState]}`);
  }
  parts.push(`Сформировано: ${tabularDate(new Date().toISOString().slice(0, 10))}`);
  return parts.join(' · ');
}

function neutralizeCsvFormula(value) {
  const text = String(value ?? '');
  return /^[=+\-@\t\r]/u.test(text) ? `'${text}` : text;
}

function formatCsvCell(value) {
  const safe = neutralizeCsvFormula(safeText(value)).replace(/\r\n?/gu, '\n');
  if (/[;"\n\r']/u.test(safe)) {
    return `"${safe.replaceAll('"', '""')}"`;
  }
  return safe;
}

function buildCsvBuffer(columns, questions) {
  const headerLine = columns.map((col) => formatCsvCell(col.label)).join(';');
  const dataLines = questions.map((question) =>
    columns.map((col) => formatCsvCell(questionCellText(question, col.key))).join(';')
  );
  const content = '\uFEFF' + [headerLine, ...dataLines].join('\r\n');
  return Buffer.from(content, 'utf8');
}

function wordParagraph(text, {
  bold = false,
  italic = false,
  sizeHalfPt = 20,
  color = null,
  spaceBefore = 0,
  spaceAfter = 100,
  keepNext = false,
  align = null
} = {}) {
  const pPrParts = [];
  if (keepNext) pPrParts.push('<w:keepNext/>');
  if (spaceBefore || spaceAfter) pPrParts.push(`<w:spacing w:before="${spaceBefore}" w:after="${spaceAfter}"/>`);
  if (align) pPrParts.push(`<w:jc w:val="${align}"/>`);
  const pPr = pPrParts.length ? `<w:pPr>${pPrParts.join('')}</w:pPr>` : '';

  const rPrParts = ['<w:rFonts w:ascii="Liberation Sans" w:hAnsi="Liberation Sans" w:cs="Liberation Sans"/>'];
  if (bold) rPrParts.push('<w:b/>');
  if (italic) rPrParts.push('<w:i/>');
  if (color) rPrParts.push(`<w:color w:val="${color}"/>`);
  rPrParts.push(`<w:sz w:val="${sizeHalfPt}"/><w:szCs w:val="${sizeHalfPt}"/>`);
  const rPr = `<w:rPr>${rPrParts.join('')}</w:rPr>`;

  const lines = safeText(text).split(/\r?\n/u);
  const runs = lines.map((line, index) => {
    const br = index > 0 ? '<w:br/>' : '';
    return `<w:r>${rPr}${br}<w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r>`;
  }).join('');
  return `<w:p>${pPr}${runs}</w:p>`;
}

function wordLabeledParagraph(label, value, { sizeHalfPt = 20, spaceAfter = 70 } = {}) {
  const rFonts = '<w:rFonts w:ascii="Liberation Sans" w:hAnsi="Liberation Sans" w:cs="Liberation Sans"/>';
  const sz = `<w:sz w:val="${sizeHalfPt}"/><w:szCs w:val="${sizeHalfPt}"/>`;
  const lines = safeText(value).split(/\r?\n/u);
  const valueRuns = lines.map((line, index) => {
    const br = index > 0 ? '<w:br/>' : '';
    return `<w:r><w:rPr>${rFonts}${sz}</w:rPr>${br}<w:t xml:space="preserve">${xmlEscape(line)}</w:t></w:r>`;
  }).join('');
  return `<w:p><w:pPr><w:spacing w:before="0" w:after="${spaceAfter}"/></w:pPr><w:r><w:rPr>${rFonts}<w:b/>${sz}</w:rPr><w:t xml:space="preserve">${xmlEscape(label)} </w:t></w:r>${valueRuns}</w:p>`;
}

function tableColumnWidthsTwips(columns, totalWidthTwips) {
  const weightSum = columns.reduce((sum, col) => sum + (col.width || 20), 0) || 1;
  const widths = columns.map((col) => Math.max(850, Math.round(((col.width || 20) / weightSum) * totalWidthTwips)));
  const diff = totalWidthTwips - widths.reduce((sum, w) => sum + w, 0);
  if (widths.length) widths[widths.length - 1] += diff;
  return widths;
}

function wordTableXml(columns, questions, totalWidthTwips = 14800) {
  const widths = tableColumnWidthsTwips(columns, totalWidthTwips);
  const gridCols = widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('');

  const headerCells = columns.map((col, idx) => `
    <w:tc>
      <w:tcPr>
        <w:tcW w:w="${widths[idx]}" w:type="dxa"/>
        <w:shd w:val="clear" w:color="auto" w:fill="EAF1FB"/>
        <w:tcMar>
          <w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/>
          <w:left w:w="110" w:type="dxa"/><w:right w:w="110" w:type="dxa"/>
        </w:tcMar>
      </w:tcPr>
      ${wordParagraph(col.label, { bold: true, sizeHalfPt: 18, spaceAfter: 0 })}
    </w:tc>`).join('');

  const headerRow = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${headerCells}</w:tr>`;

  const dataRows = questions.map((question) => {
    const cells = columns.map((col, idx) => `
      <w:tc>
        <w:tcPr>
          <w:tcW w:w="${widths[idx]}" w:type="dxa"/>
          <w:tcMar>
            <w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/>
            <w:left w:w="110" w:type="dxa"/><w:right w:w="110" w:type="dxa"/>
          </w:tcMar>
        </w:tcPr>
        ${wordParagraph(questionCellText(question, col.key) || '—', { sizeHalfPt: 18, spaceAfter: 0 })}
      </w:tc>`).join('');
    return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells}</w:tr>`;
  }).join('');

  return `<w:tbl>
    <w:tblPr>
      <w:tblW w:w="${totalWidthTwips}" w:type="dxa"/>
      <w:tblBorders>
        <w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        <w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        <w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        <w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        <w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        <w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
      </w:tblBorders>
      <w:tblLayout w:type="fixed"/>
    </w:tblPr>
    <w:tblGrid>${gridCols}</w:tblGrid>
    ${headerRow}
    ${dataRows}
  </w:tbl>`;
}

function wrapWordDocument(bodyXml, { landscape = false } = {}) {
  const sectPr = landscape
    ? '<w:sectPr><w:pgSz w:w="16838" w:h="11906" w:orient="landscape"/><w:pgMar w:top="850" w:right="850" w:bottom="850" w:left="850"/></w:sectPr>'
    : '<w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1134" w:right="850" w:bottom="1134" w:left="1417"/></w:sectPr>';
  return `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    ${bodyXml}
    ${sectPr}
  </w:body>
</w:document>`;
}

function buildBuiltinDocxXml({ templateId, title, subtitle, columns, questions }) {
  const headerBlock = [
    wordParagraph(title, { bold: true, sizeHalfPt: 28, spaceAfter: 80, keepNext: true }),
    wordParagraph(subtitle, { sizeHalfPt: 18, color: '55555A', spaceAfter: 200 })
  ];

  if (!questions.length) {
    return wrapWordDocument([
      ...headerBlock,
      wordParagraph('Вопросы по выбранным условиям не найдены.', { italic: true, sizeHalfPt: 20 })
    ].join(''), { landscape: templateId === 'table_summary' });
  }

  if (templateId === 'table_summary') {
    return wrapWordDocument([
      ...headerBlock,
      wordTableXml(columns, questions, 15100)
    ].join(''), { landscape: true });
  }

  if (templateId === 'decisions_register') {
    const blocks = [...headerBlock];
    const regColumns = [
      { key: 'protocol', label: 'Протокол и дата', width: 18 },
      { key: 'question', label: 'Вопрос повестки', width: 28 },
      { key: 'decision', label: 'Решение', width: 32 },
      { key: 'responsible', label: 'Ответственный', width: 16 },
      { key: 'due', label: 'Срок', width: 12 }
    ];
    const widths = tableColumnWidthsTwips(regColumns, 9639);
    const gridCols = widths.map((w) => `<w:gridCol w:w="${w}"/>`).join('');
    const headerRow = `<w:tr><w:trPr><w:tblHeader/><w:cantSplit/></w:trPr>${regColumns.map((col, idx) => `
      <w:tc>
        <w:tcPr><w:tcW w:w="${widths[idx]}" w:type="dxa"/><w:shd w:val="clear" w:color="auto" w:fill="EAF1FB"/>
          <w:tcMar><w:top w:w="90" w:type="dxa"/><w:bottom w:w="90" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar>
        </w:tcPr>
        ${wordParagraph(col.label, { bold: true, sizeHalfPt: 18, spaceAfter: 0 })}
      </w:tc>`).join('')}</w:tr>`;
    const rowsXml = questions.map((q) => {
      const cells = [
        `Протокол №${q.protocol_number || '—'}\n${tabularDate(q.meeting_date) || 'Без даты'}`,
        `${q.item_no}. ${q.title || ''}`,
        q.decision_text || 'Решение не заполнено',
        q.responsible_raw || '—',
        tabularDate(q.due_date) || '—'
      ];
      return `<w:tr><w:trPr><w:cantSplit/></w:trPr>${cells.map((val, idx) => `
        <w:tc>
          <w:tcPr><w:tcW w:w="${widths[idx]}" w:type="dxa"/>
            <w:tcMar><w:top w:w="80" w:type="dxa"/><w:bottom w:w="80" w:type="dxa"/><w:left w:w="100" w:type="dxa"/><w:right w:w="100" w:type="dxa"/></w:tcMar>
          </w:tcPr>
          ${wordParagraph(val, { sizeHalfPt: 18, spaceAfter: 0 })}
        </w:tc>`).join('')}</w:tr>`;
    }).join('');
    blocks.push(`<w:tbl>
      <w:tblPr>
        <w:tblW w:w="9639" w:type="dxa"/>
        <w:tblBorders>
          <w:top w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
          <w:left w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
          <w:bottom w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
          <w:right w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
          <w:insideH w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
          <w:insideV w:val="single" w:sz="4" w:space="0" w:color="D0D7DE"/>
        </w:tblBorders>
        <w:tblLayout w:type="fixed"/>
      </w:tblPr>
      <w:tblGrid>${gridCols}</w:tblGrid>
      ${headerRow}${rowsXml}
    </w:tbl>`);
    return wrapWordDocument(blocks.join(''), { landscape: false });
  }

  // protocol_digest
  const grouped = new Map();
  for (const q of questions) {
    if (!grouped.has(q.meeting_id)) grouped.set(q.meeting_id, []);
    grouped.get(q.meeting_id).push(q);
  }
  const blocks = [...headerBlock];
  for (const [, items] of grouped) {
    const first = items[0];
    const heading = `Протокол №${first.protocol_number || '—'} от ${russianDateLong(first.meeting_date)} — ${first.meeting_title || 'Заседание кафедры'}`;
    blocks.push(wordParagraph(heading, { bold: true, sizeHalfPt: 24, spaceBefore: 180, spaceAfter: 90, keepNext: true }));
    for (const item of items) {
      blocks.push(wordParagraph(`${item.item_no}. ${item.title}`, { bold: true, sizeHalfPt: 21, spaceBefore: 80, spaceAfter: 60, keepNext: true }));
      if (item.heard_text) blocks.push(wordLabeledParagraph('Слушали:', item.heard_text, { sizeHalfPt: 20, spaceAfter: 50 }));
      if (item.discussed_text) blocks.push(wordLabeledParagraph('Обсудили:', item.discussed_text, { sizeHalfPt: 20, spaceAfter: 50 }));
      if (item.decision_text) blocks.push(wordLabeledParagraph('Решили:', item.decision_text, { sizeHalfPt: 20, spaceAfter: 50 }));
      if (item.responsible_raw) blocks.push(wordLabeledParagraph('Ответственный:', item.responsible_raw, { sizeHalfPt: 19, spaceAfter: 40 }));
      if (item.due_date) blocks.push(wordLabeledParagraph('Срок:', russianDateLong(item.due_date), { sizeHalfPt: 19, spaceAfter: 60 }));
    }
  }
  return wrapWordDocument(blocks.join(''), { landscape: false });
}

async function buildBuiltinDocxBuffer(options) {
  const workDir = await mkdtemp(join(tmpdir(), 'kafedra-qdocx-'));
  const outputPath = join(workDir, 'export.docx');
  try {
    await writeZipArchive(outputPath, {
      '[Content_Types].xml': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/>
</Types>`,
      '_rels/.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/>
</Relationships>`,
      'word/_rels/document.xml.rels': `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"/>`,
      'word/document.xml': buildBuiltinDocxXml(options)
    });
    return await readFile(outputPath);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function replaceAllVisible(xml, markerRegex, replacement) {
  let result = String(xml || '');
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const next = replaceVisibleText(result, markerRegex, safeText(replacement));
    result = next.xml;
    if (!next.changed) return result;
  }
  return result;
}

const ITEM_PLACEHOLDERS = [
  ['item_no', (q) => String(q.item_no ?? '')],
  ['title', (q) => q.title || ''],
  ['agenda_title', (q) => q.title || ''],
  ['heard', (q) => q.heard_text || ''],
  ['heard_text', (q) => q.heard_text || ''],
  ['discussed', (q) => q.discussed_text || ''],
  ['discussed_text', (q) => q.discussed_text || ''],
  ['decision', (q) => q.decision_text || ''],
  ['decision_text', (q) => q.decision_text || ''],
  ['responsible', (q) => q.responsible_raw || ''],
  ['responsible_raw', (q) => q.responsible_raw || ''],
  ['due_date', (q) => tabularDate(q.due_date)],
  ['protocol_number', (q) => q.protocol_number || ''],
  ['meeting_date', (q) => tabularDate(q.meeting_date)],
  ['meeting_title', (q) => q.meeting_title || ''],
  ['source_label', (q) => q.source_label || '']
];

const ITEM_PLACEHOLDER_DETECT = /\{\{\s*(?:item_no|title|agenda_title|heard|heard_text|discussed|discussed_text|decision|decision_text|responsible|responsible_raw|due_date|protocol_number|meeting_date|meeting_title|source_label)\s*\}\}/iu;

function applyQuestionPlaceholders(xml, question) {
  let result = xml;
  for (const [key, getter] of ITEM_PLACEHOLDERS) {
    result = replaceAllVisible(result, new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'iu'), getter(question));
  }
  return result;
}

function applyGlobalPlaceholders(xml, { title, subtitle, questions }) {
  const first = questions[0] || {};
  const globals = [
    ['EXPORT_TITLE', title],
    ['TITLE', title],
    ['SUBTITLE', subtitle],
    ['TOTAL_QUESTIONS', String(questions.length)],
    ['TOTAL', String(questions.length)],
    ['EXPORT_DATE', tabularDate(new Date().toISOString().slice(0, 10))],
    ['DOCUMENT_KIND', title],
    ['MEETING_TITLE', title],
    ['MEETING_DATE', first.meeting_date ? tabularDate(first.meeting_date) : 'Все даты'],
    ['PROTOCOL_NUMBER', first.protocol_number || '—'],
    ['CHAIRPERSON', ''],
    ['SECRETARY', ''],
    ['QUORUM', '']
  ];
  let result = xml;
  for (const [key, val] of globals) {
    result = replaceAllVisible(result, new RegExp(`\\{\\{\\s*${key}\\s*\\}\\}`, 'iu'), val);
  }
  return result;
}

function renderCustomTemplateXml(templateXml, { database, workspaceId, templateVersionId, title, subtitle, columns, questions }) {
  let xml = String(templateXml || '');
  const children = bodyChildren(xml);
  const questionsTablePara = children.find(
    (child) => child.tag === 'p' && /\{\{\s*QUESTIONS_TABLE\s*\}\}/iu.test(wordVisibleText(child.xml))
  );
  if (questionsTablePara) {
    const tableXml = questions.length
      ? wordTableXml(columns, questions, 9639)
      : wordParagraph('Вопросы по выбранным условиям не найдены.', { italic: true });
    xml = replaceBodyChild(xml, questionsTablePara, tableXml);
    return applyGlobalPlaceholders(xml, { title, subtitle, questions });
  }

  const agendaPara = children.find(
    (child) => child.tag === 'p' && wordVisibleText(child.xml).trim() === '{{AGENDA}}'
  );
  if (agendaPara) {
    const first = questions[0] || {};
    const multiMeeting = new Set(questions.map((q) => q.meeting_id)).size > 1;
    const model = {
      documentKind: title,
      protocolNumber: multiMeeting ? 'Сводка' : (first.protocol_number || '—'),
      meetingDate: multiMeeting ? subtitle : russianDateLong(first.meeting_date),
      meetingTitle: title,
      chairperson: '',
      secretary: '',
      quorum: '',
      items: (questions.length ? questions : [{
        item_no: 1,
        title: 'Вопросы по выбранным условиям не найдены.',
        heard_text: '',
        discussed_text: '',
        decision_text: ''
      }]).map((q, idx) => ({
        id: q.agenda_item_id || String(idx + 1),
        item_no: Number(q.item_no || idx + 1),
        title: multiMeeting && q.protocol_number
          ? `[Пр. №${q.protocol_number} · ${tabularDate(q.meeting_date)}] ${q.title}`
          : q.title,
        heard_text: safeText(q.heard_text),
        discussed_text: safeText(q.discussed_text),
        decision_text: safeText([
          q.decision_text,
          q.responsible_raw ? `Ответственный: ${q.responsible_raw}` : '',
          q.due_date ? `Срок: ${russianDateLong(q.due_date)}` : ''
        ].filter(Boolean).join('\n'))
      }))
    };
    return renderMeetingDocumentXml(xml, model, null);
  }

  // Visual profile support if configured on the template
  const profile = latestMeetingTemplateProfile(database, workspaceId, templateVersionId, 'protocol', true)
    || latestMeetingTemplateProfile(database, workspaceId, templateVersionId, 'extract', true);
  if (profile && !ITEM_PLACEHOLDER_DETECT.test(wordVisibleText(xml))) {
    const first = questions[0] || {};
    const model = {
      documentKind: title,
      protocolNumber: first.protocol_number || 'Сводка',
      meetingDate: tabularDate(first.meeting_date) || subtitle,
      meetingTitle: title,
      chairperson: '',
      secretary: '',
      quorum: '',
      items: (questions.length ? questions : [{
        item_no: 1,
        title: 'Вопросы по выбранным условиям не найдены.',
        heard_text: '',
        discussed_text: '',
        decision_text: ''
      }]).map((q, idx) => ({
        id: q.agenda_item_id || String(idx + 1),
        item_no: Number(q.item_no || idx + 1),
        title: safeText(q.title),
        heard_text: safeText(q.heard_text),
        discussed_text: safeText(q.discussed_text),
        decision_text: safeText(q.decision_text)
      }))
    };
    return renderMeetingDocumentXml(xml, model, profile);
  }

  // Placeholder row in a table
  for (const child of children) {
    if (child.tag !== 'tbl') continue;
    const rows = tableRows(child.xml);
    const placeholderIdx = rows.findIndex((row) => ITEM_PLACEHOLDER_DETECT.test(row.text));
    if (placeholderIdx >= 0) {
      const protoRow = rows[placeholderIdx].xml;
      const renderedRows = questions.length
        ? questions.map((q) => applyQuestionPlaceholders(protoRow, q))
        : [applyQuestionPlaceholders(protoRow, { title: 'Вопросы по выбранным условиям не найдены.' })];
      const updatedTable = replaceTableRows(child.xml, placeholderIdx + 1, placeholderIdx + 1, renderedRows);
      xml = replaceBodyChild(xml, child, updatedTable);
      return applyGlobalPlaceholders(xml, { title, subtitle, questions });
    }
  }

  // Placeholder paragraph block in body
  const placeholderIndices = [];
  children.forEach((child, idx) => {
    if (child.tag === 'p' && ITEM_PLACEHOLDER_DETECT.test(wordVisibleText(child.xml))) {
      placeholderIndices.push(idx);
    }
  });
  if (placeholderIndices.length) {
    const firstChild = children[placeholderIndices[0]];
    const lastChild = children[placeholderIndices[placeholderIndices.length - 1]];
    const slice = children.slice(placeholderIndices[0], placeholderIndices[placeholderIndices.length - 1] + 1);
    const renderedBlock = (questions.length ? questions : [{ title: 'Вопросы по выбранным условиям не найдены.' }])
      .map((q) => slice.map((c) => applyQuestionPlaceholders(c.xml, q)).join(''))
      .join('');
    xml = xml.slice(0, firstChild.start) + renderedBlock + xml.slice(lastChild.end);
    return applyGlobalPlaceholders(xml, { title, subtitle, questions });
  }

  // Clean fallback: append formatted table before </w:sectPr> or </w:body>
  const tableXml = questions.length
    ? wordTableXml(columns, questions, 9639)
    : wordParagraph('Вопросы по выбранным условиям не найдены.', { italic: true });
  const sectIdx = xml.lastIndexOf('<w:sectPr');
  if (sectIdx >= 0) {
    xml = xml.slice(0, sectIdx) + tableXml + xml.slice(sectIdx);
  } else {
    xml = xml.replace('</w:body>', `${tableXml}</w:body>`);
  }
  return applyGlobalPlaceholders(xml, { title, subtitle, questions });
}

async function buildCustomDocxBuffer({ database, workspaceId, templateVersionId, title, subtitle, columns, questions }) {
  const template = assertDocxTemplate(database, workspaceId, templateVersionId);
  let templateXml;
  try {
    templateXml = (await readZipEntry(template.storage_path, DOCUMENT_XML)).toString('utf8');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new AppError('meeting_template_file_missing', 'Файл шаблона DOCX не найден на диске.', 404);
    }
    throw new AppError('meeting_template_must_be_docx', 'Не удалось прочитать файл шаблона DOCX.', 400);
  }

  const renderedXml = renderCustomTemplateXml(templateXml, {
    database,
    workspaceId,
    templateVersionId: template.version_id,
    title,
    subtitle,
    columns,
    questions
  });

  const workDir = await mkdtemp(join(tmpdir(), 'kafedra-custom-qdocx-'));
  const outputPath = join(workDir, 'export.docx');
  try {
    await rewriteZipArchive(template.storage_path, outputPath, { [DOCUMENT_XML]: renderedXml });
    return await readFile(outputPath);
  } finally {
    await rm(workDir, { recursive: true, force: true });
  }
}

function filterAccessibleQuestions(questions, accessibleQuestionIds) {
  if (!accessibleQuestionIds) return questions;
  if (accessibleQuestionIds instanceof Set) {
    return questions.filter((q) => accessibleQuestionIds.has(q.agenda_item_id));
  }
  if (Array.isArray(accessibleQuestionIds)) {
    const allowed = new Set(accessibleQuestionIds);
    return questions.filter((q) => allowed.has(q.agenda_item_id));
  }
  if (typeof accessibleQuestionIds === 'function') {
    if (!questions.length) return [];
    const probe = accessibleQuestionIds(questions[0]);
    if (probe instanceof Set) {
      return questions.filter((q) => probe.has(q.agenda_item_id));
    }
    if (Array.isArray(probe)) {
      const allowed = new Set(probe);
      return questions.filter((q) => allowed.has(q.agenda_item_id));
    }
    const kept = [];
    if (probe) kept.push(questions[0]);
    for (let i = 1; i < questions.length; i += 1) {
      if (accessibleQuestionIds(questions[i])) kept.push(questions[i]);
    }
    return kept;
  }
  return questions;
}

/**
 * Export filtered or selected meeting questions into XLSX, CSV, or DOCX (built-in or custom template).
 */
export async function exportMeetingQuestions(database, workspaceId, options = {}) {
  const format = String(options.format || 'xlsx').trim().toLowerCase();
  if (!Object.hasOwn(MEDIA_TYPES, format)) {
    throw new AppError('export_format_invalid', 'Поддерживаются форматы XLSX, CSV и DOCX.', 400);
  }

  const rawTemplateId = clean(options.templateId) || 'table_summary';
  const explicitVersionId = clean(options.templateVersionId)
    || (rawTemplateId.startsWith('custom:') ? rawTemplateId.slice('custom:'.length) : null);
  const builtinTemplateId = ['table_summary', 'decisions_register', 'protocol_digest'].includes(rawTemplateId)
    ? rawTemplateId
    : 'table_summary';

  const columns = resolveColumns(options.columns);
  const filters = options.filters && typeof options.filters === 'object' ? options.filters : {};
  let questions = listMeetingQuestions(database, workspaceId, {
    ...filters,
    limit: 5000,
    canRead: typeof options.canRead === 'function' ? options.canRead : undefined
  });

  questions = filterAccessibleQuestions(questions, options.accessibleQuestionIds);

  if (Array.isArray(options.questionIds) && options.questionIds.length > 0) {
    const wanted = new Set(options.questionIds.map((id) => String(id)));
    questions = questions.filter((q) => wanted.has(q.agenda_item_id));
  }

  const exportTitle = clean(options.title) || (builtinTemplateId === 'decisions_register'
    ? 'Реестр решений и сроков контроля'
    : builtinTemplateId === 'protocol_digest'
      ? 'Сборник повесток заседаний кафедры'
      : 'Вопросы заседаний кафедры');
  const subtitle = buildSubtitle(filters, questions.length);
  const stamp = new Date().toISOString().slice(0, 10);

  let buffer;
  if (format === 'xlsx') {
    const rows = questions.map((question) => {
      const row = {};
      for (const col of columns) row[col.key] = questionCellText(question, col.key);
      return row;
    });
    buffer = await createXlsxBuffer({
      sheetName: 'Вопросы заседаний',
      title: exportTitle,
      subtitle,
      columns,
      rows
    });
  } else if (format === 'csv') {
    buffer = buildCsvBuffer(columns, questions);
  } else if (explicitVersionId) {
    buffer = await buildCustomDocxBuffer({
      database,
      workspaceId,
      templateVersionId: explicitVersionId,
      title: exportTitle,
      subtitle,
      columns,
      questions
    });
  } else {
    buffer = await buildBuiltinDocxBuffer({
      templateId: builtinTemplateId,
      title: exportTitle,
      subtitle,
      columns,
      questions
    });
  }

  writeAudit(
    database,
    workspaceId,
    options.actorPersonId || null,
    'meeting.questions.exported',
    'workspace',
    workspaceId,
    {
      format,
      templateId: explicitVersionId ? `custom:${explicitVersionId}` : builtinTemplateId,
      templateVersionId: explicitVersionId,
      count: questions.length,
      columns: columns.map((c) => c.key)
    },
    new Date().toISOString()
  );

  return {
    buffer,
    mediaType: MEDIA_TYPES[format],
    fileName: `voprosy-zasedaniy-${stamp}.${format}`,
    count: questions.length
  };
}
