import { createHash } from 'node:crypto';
import { AppError } from '../../core/src/errors.mjs';
import { effectiveDocumentText } from '../../storage/src/ocr-corrections.mjs';
import { columnLetters, clean, normalized } from './table.mjs';

const nameHeader = /(?:^|[^\p{L}])(?:ф\s*и\s*о|фамилия|студент(?:а)?|обучающийся|курсант(?:а)?)(?:[^\p{L}]|$)/iu;
const footer = /^(?:итого|всего|подпись|преподаватель|экзаменатор|начальник|заведующий|средний балл|декан)(?:[^\p{L}]|$)/iu;
const grade = /^(?:[2-5]|н[\/.]?а|отл\.?|хор\.?|удовл\.?|неуд\.?)$/iu;

export function unreadableScan(page) {
  const where = page ? ` на странице ${page}` : '';
  throw new AppError('academic_scan_unreadable',
    `Не удаётся надёжно определить столбцы ведомости${where}. В распознанном тексте разделите заголовки и значения знаком |, оставив пропуски пустыми, или загрузите XLSX, ODS или CSV.`, 422);
}

function json(value) {
  try { return JSON.parse(value) || {}; } catch { return {}; }
}

function envelope(parts) {
  const x = Math.min(...parts.map(p => p.x));
  const y = Math.min(...parts.map(p => p.y));
  const width = Math.max(...parts.map(p => p.x + p.width)) - x;
  const height = Math.max(...parts.map(p => p.y + p.height)) - y;
  return { x, y, width, height };
}

function hasBox(w) {
  return [w?.x, w?.y, w?.width, w?.height].every(Number.isFinite) && w.width > 0 && w.height > 0;
}

function wordsOf(block) {
  const { metadata, geometry, original, text } = block;
  const words = metadata.words;
  if (!Array.isArray(words) || !words.length || !words.every(hasBox)) {
    // Older Poppler documents often have one independent block per cell.
    // A line containing multiple cells has no usable inner coordinates.
    return hasBox(geometry) ? [{ ...geometry, text, block }] : [];
  }
  const extracted = words.map(w => original.slice(w.start, w.end));
  if (clean(extracted.join(' ')) !== clean(original)) return [];
  const revised = original === text ? null : text.split(/\s+/u);
  if (revised && revised.length !== words.length) return [];
  return words.map((word, i) => ({ ...word, block,
    text: revised?.[i] ?? extracted[i] })).filter(w => w.text);
}

function cellFrom(parts, text = parts.map(p => p.text).join(' ')) {
  const first = parts[0].block;
  const geometry = parts.every(hasBox) ? { ...envelope(parts),
    pageWidth: first.geometry.pageWidth, pageHeight: first.geometry.pageHeight } : undefined;
  return { text: clean(text), ...geometry, locator: {
    ...first.locator, blockId: first.id, blockIds: [...new Set(parts.map(p => p.block.id))],
    geometry, startLine: first.metadata.textLineStart, origin: first.type,
    corrected: parts.some(p => p.block.original !== p.block.text)
  } };
}

// Only explicit separators preserve gaps in text-only scans. A short data
// row cannot safely be padded because the missing column may be in the middle.
function delimited(blocks) {
  const index = blocks.findIndex(b => nameHeader.test(normalized(b.text)) && /[|\t;]/u.test(b.text));
  if (index < 0) return null;
  const head = blocks[index].text;
  const delimiter = head.match(/[|\t;]/u)[0];
  const framed = delimiter === '|' && head.startsWith('|') && head.endsWith('|');
  const rows = [];
  let width;
  for (const [n, block] of blocks.entries()) {
    if (n >= index && footer.test(block.text)) break;
    if (/^[|\s─━+=-]+$/u.test(block.text)) continue;
    const framedLine = framed && block.text.startsWith('|') && block.text.endsWith('|');
    const values = (framedLine ? block.text.slice(1, -1) : block.text).split(delimiter);
    if (n === index) width = values.length;
    if (n >= index && (width < 2 || width !== values.length || framed && !framedLine)) unreadableScan(block.locator.page);
    let offset = framedLine ? 1 : 0;
    const cells = values.map(text => {
      const cell = cellFrom([{ block, ...block.geometry }], text);
      cell.locator.textRange = [offset, offset + text.length];
      offset += text.length + 1;
      return cell;
    });
    rows.push({ cells, header: n === index });
  }
  return rows;
}

function linesFromWords(blocks) {
  const words = [];
  for (const block of blocks) {
    const parts = wordsOf(block);
    if (!parts.length) return [];
    for (const p of parts) {
      if (!/^[|│]+$/u.test(p.text)) words.push({ ...p, mid: p.y + p.height / 2 });
    }
  }
  const lines = [];
  for (const word of words.sort((a, b) => a.mid - b.mid)) {
    const last = lines.at(-1);
    if (last && word.mid - last.mid <= 0.55 * Math.max(word.height, last.height)) last.parts.push(word);
    else lines.push({ mid: word.mid, height: word.height, parts: [word] });
  }
  return lines.map(line => line.parts.sort((a, b) => a.x - b.x));
}

function headerCells(parts) {
  const groups = [];
  for (const p of parts) {
    const previous = groups.at(-1)?.at(-1);
    const boundary = /^(?:тема|занятие|модуль|раздел|имя|отчество|фамилия|фио|№)$/iu.test(p.text);
    if (!previous || boundary || p.x - previous.x - previous.width > Math.max(p.height, previous.height)) {
      groups.push([p]);
    } else groups.at(-1).push(p);
  }
  return groups.map(g => cellFrom(g));
}

function grid(blocks) {
  const lines = linesFromWords(blocks);
  const index = lines.findIndex(parts => nameHeader.test(normalized(parts.map(w => w.text).join(' '))));
  if (index < 0) return null;
  const labels = headerCells(lines[index]);
  const name = labels.findIndex(label => nameHeader.test(normalized(label.text)));
  if (name < 0 || labels.length < name + 2) return null;
  let lastName = name;
  while (/^(?:имя|отчество|инициалы)$/iu.test(labels[lastName + 1]?.text)) lastName++;
  const start = lastName + 1;
  if (!labels[start]) return null;
  const centers = labels.map(c => c.x + c.width / 2);
  const rows = lines.slice(0, index).map(parts => ({ cells: [cellFrom(parts)] }));
  rows.push({ cells: labels, header: true });
  for (const parts of lines.slice(index + 1)) {
    if (footer.test(parts.map(w => w.text).join(' '))) break;
    const slots = labels.map(() => []);
    for (const p of parts) {
      const x = p.x + p.width / 2;
      let col;
      if (name && x < (centers[name - 1] + labels[name].x) / 2 && /^\d+\.?$/u.test(p.text)) {
        col = name - 1;
      } else if (x < labels[start].x - p.height * 0.5 && !grade.test(p.text)) {
        col = name;
        while (col < lastName && p.x > (labels[col].x + labels[col + 1].x) / 2) col++;
      } else {
        // Match to the header at the measured horizontal position. Reject
        // midpoints and collisions instead of filling the next free slot.
        col = start;
        while (col + 1 < centers.length && x > (centers[col] + centers[col + 1]) / 2) col++;
        const left = col > start ? centers[col] - centers[col - 1] : Infinity;
        const right = col + 1 < centers.length ? centers[col + 1] - centers[col] : Infinity;
        const radius = Math.min(0.44 * Math.min(left, right), labels[col].width / 2 + 1.5 * p.height);
        if (Math.abs(x - centers[col]) > radius || (slots[col].length && grade.test(p.text))) return null;
      }
      slots[col].push(p);
    }
    if (!slots[name].length || !slots[name].some(w => /\p{L}/u.test(w.text))) return null;
    rows.push({ cells: slots.map(parts => parts.length ? cellFrom(parts) : null) });
  }
  return rows;
}

export function readScanTables(database, source) {
  const records = database.all(`SELECT id, block_type, text, locator_json, geometry_json, metadata_json
    FROM document_blocks WHERE document_version_id = ? AND block_type IN ('ocr_line','pdf_line','line')
    ORDER BY sequence_no`, source.version_id);
  const raw = database.get('SELECT extracted_text FROM document_versions WHERE id = ?', source.version_id)?.extracted_text || '';
  const original = raw.split(/\r\n?|\n/u);
  const revised = effectiveDocumentText(database, source.workspace_id, source.version_id, raw).split(/\r\n?|\n/u);
  const pages = new Map();
  const digest = createHash('sha256');
  for (const record of records) {
    const metadata = json(record.metadata_json);
    const locator = json(record.locator_json);
    const page = locator.page || 1;
    const index = metadata.textLineStart - 1;
    const text = original[index]?.trim() === record.text ? revised[index].trim() : record.text;
    digest.update(JSON.stringify([record.id, text, record.geometry_json, record.metadata_json]));
    if (!text) continue;
    if (!pages.has(page)) pages.set(page, []);
    pages.get(page).push({ id: record.id, type: record.block_type, metadata, locator: { ...locator, page },
      geometry: json(record.geometry_json), original: record.text, text });
  }
  const revision = digest.digest('hex');
  const tables = [];
  for (const [page, blocks] of pages) {
    const lines = delimited(blocks) || grid(blocks);
    const header = lines?.findIndex(r => r.header);
    if (!lines || header < 0 || header + 1 >= lines.length) unreadableScan(page);
    const signature = JSON.stringify(lines.slice(0, header + 1).map(row => row.cells.map(c => c?.text)));
    let table = tables.at(-1);
    const continued = table?.signature === signature;
    if (!continued) {
      table = { name: `Страница ${page}`, rows: new Map(), signature, revision };
      tables.push(table);
    }
    for (const { cells } of lines.slice(continued ? header + 1 : 0)) {
      const row = table.rows.size + 1;
      const values = new Map();
      for (const [i, sourceCell] of cells.entries()) {
        if (!sourceCell?.text) continue;
        const column = i + 1;
        const cell = `${columnLetters(column)}${row}`;
        values.set(column, { text: sourceCell.text, sheetName: table.name, row, column, cell,
          locator: { ...sourceCell.locator, sheet: table.name, row, column, cell } });
      }
      table.rows.set(row, values);
    }
  }
  if (!tables.length) unreadableScan();
  return tables;
}
