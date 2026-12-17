import { cellsFromRow, clean, columnLetters, normalized, rowsAfter } from './table.mjs';

const fullName = /(?:^|[^\p{L}])(?:ф\s*и\s*о|фамилия (?:имя|и инициалы)|студент(?:а|ы)?|обучающ(?:ийся|егося)|слушател[ья]|курсант(?:а)?|student(?: name)?)(?:[^\p{L}]|$)/iu;
const topic = /^(?:тем[аы]|т|заняти[ея]|раздел|модуль|практическ\p{L}*|лабораторн\p{L}*|контрольн\p{L}*|пз|лр|кр|рубеж|урок|работа|лекция|семинар|оценк[аи]|балл[ы]?|контроль)(?:\s|№|\d|$)/iu;
const note = /^(?:no|n|номер|№|#|п\s*[\/ ]\s*п|(?:no|№) ?п\s*[\/ ]\s*п|(?:код |учебная )?групп[аы]|(?:номер |no |№ )?зачетн\p{L}*|табельн\p{L}*|student id|id|средн\p{L}*|ср балл|итого|сумма|всего|задолженность|примечание|подпись|дата|курс|семестр|учебный год|звани[ея]|подразделение|шифр|рейтинг|пропуски|посещаемость)(?:\s|$)/iu;
const footer = /^(?:итого|всего|средн\p{L}* (?:балл|оценка)|преподаватель|экзаменатор|подпись|заведующий|начальник|декан|куратор|староста|аттестовано|процент)(?:[^\p{L}]|$)/iu;

export function looksLikeAcademicPerformance(text, blocks = []) {
  const strings = [String(text || '').slice(0, 16000), ...blocks.slice(0, 240).map(b => b.text?.slice(0, 150) || '')];
  const value = normalized(strings.join(' '));
  const person = fullName.test(value) || /фамилия.*имя/iu.test(value);
  const title = /ведомост[ьи]|журнал (?:учета |занятий|оценок)|успеваемост/iu.test(value);
  const grades = /(?:^|[\s;,\t|])[2-5](?=[\s;,\t|]|$)/u.test(value);
  const subject = /дисциплин|тема\s*(?:№|no|\d)|оценк[аи]|аттестац|семестр/iu.test(value);
  const matrix = /[;,\t|]\s*[2-5]\s*[;,\t|]\s*[2-5](?:\s|[,;|]|$)/u.test(strings[0]) ||
    blocks.slice(0, 240).filter(b => /cell/u.test(b.type || b.blockType || '') && /^[2-5]$/u.test(b.text)).length >= 3;
  return person && (matrix || ((title || subject) && (grades || (title && subject))));
}

function studentParts(headers) {
  const surname = headers.find(h => /^фамилия(?:$|\s+(?:студента|курсанта|обучающегося)$)|^surname$/.test(normalized(h.text)));
  if (surname) {
    const columns = [surname.column];
    for (const label of [/^(?:имя|name|инициалы)$/u, /^(?:отчество|patronymic)$/u]) {
      const found = headers.find(h => label.test(normalized(h.text)));
      if (found) columns.push(found.column);
    }
    return columns;
  }
  const explicit = headers.find(h => fullName.test(normalized(h.text)) || normalized(h.text) === 'name');
  return explicit ? [explicit.column] : [];
}

function likelyName(value) {
  return /^\p{L}[\p{L}'’-]{1,60}(?:[,. ]+\p{L}[\p{L}.'’-]*){1,4}\.?$/u.test(clean(value))
    && !footer.test(value) && !fullName.test(normalized(value));
}

export function studentName(row, columns) {
  return columns.map(column => row.get(column)?.text).filter(Boolean).join(' ');
}

export function nonStudentRow(row, profile) {
  const name = studentName(row, profile.studentColumns || [profile.studentColumn]);
  return footer.test(name) || fullName.test(normalized(name)) || /^фамилия(?:\s+имя)?(?:\s+отчество)?$/iu.test(name);
}

function subjectFromCell(cell, next) {
  const match = cell?.text.match(/(?:дисциплин[аеуы]|предмет[ау]?|название курса)\s*[:—-]?\s*(.*)$/iu);
  if (!match) return null;
  const source = match[1] ? cell : next;
  const title = clean(match[1] || next?.text).split(/[,;]?\s+(?:учебн\p{L}* год|семестр|групп[аы])(?:[ :]|$)/iu)[0]
    .replace(/^[«“"']+|[»”"']+$/gu, '').trim();
  if (title && title.length <= 300 && /\p{L}/u.test(title) && !note.test(normalized(title))) {
    return { name: title, cell: source.cell };
  }
  return null;
}

function findDiscipline(table, endRow) {
  for (const [n, row] of table.rows) {
    if (n >= endRow) continue;
    const cells = cellsFromRow(row);
    for (let i = 0; i < cells.length; i++) {
      const subject = subjectFromCell(cells[i], cells[i + 1]);
      if (subject) return subject;
    }
  }
  return null;
}

export function labelTopics(items) {
  const labels = new Set();
  return items.map(item => {
    let name = item.name;
    for (let i = 2; labels.has(normalized(name)); i++) name = `${item.name} (${i})`;
    labels.add(normalized(name));
    return { ...item, name };
  });
}

// The selected columns and labels always come from the workbook. Each header cell
// keeps its own coordinate even if a merged parent spans multiple columns.
function candidate(table, entries, index, isGrade, suggestion) {
  const [headerRow, row] = entries[index];
  const cells = cellsFromRow(row);
  const sample = entries.slice(index + 1, index + 22);
  if (!cells.length || !sample.length) return null;
  const stats = new Map();
  for (const [, values] of sample) {
    for (const c of values.values()) {
      if (!stats.has(c.column)) stats.set(c.column, { grades: 0, names: 0, populated: 0 });
      const s = stats.get(c.column);
      if (isGrade(c.text)) s.grades++;
      if (likelyName(c.text)) s.names++;
      if (c.text) s.populated++;
    }
  }
  const explicit = studentParts(cells);
  let studentColumns = suggestion?.studentColumns || explicit;
  if (!studentColumns.length) {
    const inferred = cells.filter(c => !note.test(normalized(c.text)) && stats.get(c.column)?.names
      && !isGrade(c.text) && !likelyName(c.text))
      .sort((a, b) => stats.get(b.column).names - stats.get(a.column).names)[0];
    if (!inferred) return null;
    studentColumns = [inferred.column];
  }
  if (!studentColumns.every(col => row.has(col) && stats.get(col)?.populated)) return null;
  const studentColumn = studentColumns[0];
  let lower = null;
  for (const [, values] of sample.slice(0, 3)) {
    if (studentName(values, studentColumns)) break;
    const headers = cellsFromRow(values).filter(c => !studentColumns.includes(c.column));
    if (!headers.length || headers.some(c => isGrade(c.text)) && !headers.every((c, i) => Number(c.text) === i + 1)) break;
    if (headers.some(c => topic.test(normalized(c.text))) ||
      headers.length > 1 && headers.every(c => /\p{L}/u.test(c.text) || /^\d+$/u.test(c.text))) {
      lower = values;
    } else break;
  }
  const firstDataRow = lower ? cellsFromRow(lower)[0].row + 1 : headerRow + 1;
  const columns = new Set([...row.keys(), ...(lower?.keys() || []),
    ...[...stats].filter(([, stat]) => stat.grades).map(([col]) => col)]);
  const headers = [];
  const choices = [];
  for (const column of [...columns].sort((a, b) => a - b)) {
    const source = lower?.get(column) || row.get(column);
    const label = source?.text || `Столбец ${columnLetters(column)}`;
    const cell = source?.cell || `${columnLetters(column)}${headerRow}`;
    headers.push({ column, label, cell });
    if (studentColumns.includes(column) || note.test(normalized(label))) continue;
    const statsForColumn = stats.get(column);
    if (!source && column < studentColumn) continue;
    if (!statsForColumn?.grades && !topic.test(normalized(label)) &&
        (column < studentColumn || !explicit.length || statsForColumn?.names || !source)) continue;
    choices.push({ column, name: label, cell, recognizedSamples: statsForColumn?.grades || 0,
      populatedSamples: statsForColumn?.populated || 0 });
  }
  if (!choices.length || (!explicit.length && !choices.some(c => c.recognizedSamples))) return null;
  if (suggestion) {
    if (explicit.length && !explicit.every(c => studentColumns.includes(c))) return null;
    if (!suggestion.gradeColumns.every(col => choices.some(c => c.column === col))) return null;
    if (choices.some(c => c.recognizedSamples && !suggestion.gradeColumns.includes(c.column))) return null;
  }
  const mapped = suggestion ? choices.filter(c => suggestion.gradeColumns.includes(c.column)) : choices;
  let subject = findDiscipline(table, headerRow);
  const above = index > 0 ? cellsFromRow(entries[index - 1][1]) : [];
  const parents = lower ? cells : explicit.length > 1 && studentParts(above).length ? above : [];
  const parent = parents.filter(c => !studentColumns.includes(c.column) && !note.test(normalized(c.text)));
  if (!subject && parent.length === 1 && !topic.test(normalized(parent[0].text))
      && !/^(?:темы|дисциплины|разделы|наименование тем|виды контроля|успеваемость)$/iu.test(parent[0].text)) {
    subject = { name: parent[0].text, cell: parent[0].cell };
  }
  if (!subject && suggestion?.disciplineCell) {
    for (const [n, r] of entries) {
      if (n >= headerRow) break;
      const cell = cellsFromRow(r).find(item => item.cell === suggestion.disciplineCell);
      if (cell && /\p{L}/u.test(cell.text) && cell.text.length <= 300 && !note.test(normalized(cell.text))
          && !footer.test(normalized(cell.text)) && !fullName.test(normalized(cell.text))
          && !/ведомост|семестр|групп|фамилия|фио/iu.test(cell.text)) {
        subject = { name: cell.text, cell: cell.cell };
      }
    }
    if (!subject) return null;
  }
  const mode = subject || mapped.some(c => topic.test(normalized(c.name))) || suggestion?.mode === 'topics'
    ? 'topics' : 'disciplines';
  const disciplines = mode === 'topics' ? labelTopics(mapped) : mapped;
  return {
    score: (explicit.length ? 1000 + explicit.length * 100 : 0) + choices.reduce((s, c) => s + c.recognizedSamples, 0),
    name: table.name, ready: true, headerRow, firstDataRow, studentColumns, studentColumn,
    studentHeader: studentName(row, studentColumns), headers, disciplines, mode,
    disciplineName: subject?.name || null, disciplineCell: subject?.cell || null,
    preview: rowsAfter(table, firstDataRow - 1).slice(0, 12).map(([n, values]) => ({
      row: n, student: studentName(values, studentColumns),
      grades: disciplines.map(d => ({ column: d.column, name: d.name, value: values.get(d.column)?.text || '',
        cell: `${columnLetters(d.column)}${n}` }))
    }))
  };
}

export function analyzeSheet(table, isGrade, suggestion = null) {
  const entries = [...table.rows].sort(([a], [b]) => a - b);
  let best;
  const withNames = entries.slice(0, 60).filter(([, row]) => studentParts(cellsFromRow(row)).length);
  for (let i = 0; i < Math.min(entries.length, 60); i++) {
    if (suggestion && entries[i][0] !== suggestion.headerRow) continue;
    if (withNames.length && !studentParts(cellsFromRow(entries[i][1])).length) continue;
    const current = candidate(table, entries, i, isGrade, suggestion);
    if (current && (!best || current.score > best.score)) best = current;
  }
  if (best) return best;
  const row = entries.slice(0, 60).sort((a, b) => b[1].size - a[1].size)[0];
  return { name: table.name, ready: false, headerRow: row?.[0], studentColumns: [], disciplines: [], preview: [],
    headers: cellsFromRow(row?.[1]).map(c => ({ column: c.column, label: c.text, cell: c.cell })) };
}
