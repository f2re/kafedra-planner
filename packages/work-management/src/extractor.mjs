import { firstRussianDate, findRussianDates } from '../../protocols/src/russian-date.mjs';

const ALLOWED_KINDS = new Set(['decree', 'directive', 'order']);
const KIND_PATTERNS = [
  ['decree', /(?:^|[^\p{L}])указ(?:$|[^\p{L}])/iu],
  ['directive', /(?:^|[^\p{L}])распоряжени[ея](?:$|[^\p{L}])/iu],
  ['order', /(?:^|[^\p{L}])приказ(?:$|[^\p{L}])/iu]
];
const COMMAND_MARKER = /^(?:приказываю|распоряжаюсь|поручаю|обязываю|постановляю)\s*:?[\s]*(.*)$/iu;
const NUMBERED_ITEM = /^\s*(\d+(?:\.\d+)*)[.)]\s+(.+)$/u;
const WORD_TAIL = '[\\p{L}\\p{M}-]*';
const CIRCULATION_ACTION = /(?<![\p{L}])(?<!не\s+)(?:довести|ознакомить)(?![\p{L}])/iu;
const ACTION_PATTERN = /(?:поручить|обязать|обеспечить|подготовить|представить|направить|организовать|разработать|сформировать|утвердить|разместить|назначить|провести|выполнить|предоставить|доложить|осуществить|установить|принять|создать)[\p{L}\p{M}-]*/iu;
const FOOTER_PATTERN = /^(?:с\s+(?:приказом|распоряжением|указом)\s+ознакомлен|основание\s*:)/iu;
const SIGNATURE_ROLE_PATTERN = /^(?:(?:врио|и\.?\s*о\.?)\s+)?(?:ректор|проректор|директор|заместитель\s+директора|начальник|заместитель\s+начальника|руководитель|заведующ(?:ий|ая)|председатель|министр|заместитель\s+министра|командир)(?:\s|$)/iu;
const SIGNATURE_NAME_PATTERN = /(?:(?:[А-ЯЁ]\.){1,2}\s*[А-ЯЁ][а-яё-]+|[А-ЯЁ][а-яё-]+\s+(?:[А-ЯЁ]\.){1,2}|[А-ЯЁ][а-яё-]+\s+[А-ЯЁ][а-яё-]+\s+[А-ЯЁ][а-яё-]+)/u;

function normalize(value) {
  return String(value || '').replaceAll('\r\n', '\n').replaceAll('\r', '\n').trim();
}

function normalized(value) {
  return normalize(value).toLocaleLowerCase('ru-RU').replace(/\s+/g, ' ');
}

function normalizePersonName(value) {
  return String(value || '')
    .toLocaleLowerCase('ru-RU')
    .replaceAll('ё', 'е')
    .replace(/[^а-яa-z0-9\s-]/giu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function cleanPersonRaw(value) {
  return String(value || '')
    .trim()
    .replace(/^[–—-]+|[;,]+$/gu, '')
    .replace(/(?<=[а-яё])\.$/iu, '')
    .trim();
}

function linesOf(text) {
  return normalize(text).split('\n').map((text, index) => ({ number: index + 1, text: text.trim() }));
}

function lineEvidence(line, raw = line?.text || null) {
  if (!line) return null;
  return { raw, locator: { startLine: line.number, endLine: line.number } };
}

function directiveKind(lines, requestedType = null) {
  const requested = ALLOWED_KINDS.has(requestedType) ? requestedType : null;
  for (const line of lines.slice(0, 25)) {
    const found = KIND_PATTERNS.find(([, pattern]) => pattern.test(line.text));
    if (found) return { value: requested || found[0], evidence: lineEvidence(line, line.text), detected: found[0] };
  }
  return requested ? { value: requested, evidence: { source: 'operator_request', requestedType: requested }, detected: null } : null;
}

function documentNumber(lines) {
  for (const line of lines.slice(0, 35)) {
    const match = /(?:№|N|No\.?|номер)\s*([А-ЯA-Z0-9][А-ЯA-Zа-яё0-9./_-]*)/iu.exec(line.text);
    if (match?.[1]) return { value: match[1], evidence: lineEvidence(line, match[0]) };
  }
  return null;
}

function issuedAt(lines) {
  for (const line of lines.slice(0, 40)) {
    const parsed = firstRussianDate(line.text);
    if (parsed) return { value: parsed.value, evidence: lineEvidence(line, parsed.raw) };
  }
  return null;
}

function issuer(lines) {
  const signatures = lines.filter((line) => SIGNATURE_ROLE_PATTERN.test(line.text) && SIGNATURE_NAME_PATTERN.test(line.text));
  const selectedSignature = signatures.at(-1);
  if (selectedSignature) {
    return {
      value: selectedSignature.text.slice(0, 300),
      evidence: lineEvidence(selectedSignature, selectedSignature.text.slice(0, 300))
    };
  }

  const explicit = lines.find((line) => /^(?:издатель|руководитель|подписал|подписант)\s*[:—-]\s*.+/iu.test(line.text));
  if (!explicit) return null;
  return { value: explicit.text.slice(0, 300), evidence: lineEvidence(explicit, explicit.text.slice(0, 300)) };
}

function titleOf(lines, markerIndex) {
  const header = lines.slice(0, markerIndex < 0 ? 45 : markerIndex);
  const explicit = header.find((line) => /^о\s+.{5,}$/iu.test(line.text));
  if (explicit) return { value: explicit.text, evidence: lineEvidence(explicit) };
  const excluded = /^(?:указ|приказ|распоряжение|№|от\s+\d|г\.|город|москва|санкт-петербург)/iu;
  const candidates = header
    .filter((line) => line.text.length >= 8 && !excluded.test(line.text) && !firstRussianDate(line.text));
  const selected = candidates.at(-1);
  return selected
    ? { value: selected.text, evidence: lineEvidence(selected) }
    : { value: 'Распорядительный документ', evidence: null };
}

function actionOf(text) {
  return CIRCULATION_ACTION.exec(text) || ACTION_PATTERN.exec(text);
}

function assignmentDeadline(instruction) {
  const dates = findRussianDates(instruction);
  const deadlines = dates.filter(({ index }) =>
    /(?:^|[^\p{L}])(?:до|к|не\s+позднее|срок(?:\s+(?:исполнения|ознакомления|доведения))?)\s*[:—–-]?\s*$/iu.test(instruction.slice(0, index)));
  if (deadlines.length) return new Set(deadlines.map(date => date.value)).size === 1 ? deadlines[0] : null;
  if (dates.length !== 1 || CIRCULATION_ACTION.test(instruction)) return null;
  return /(?:^|[^\p{L}])от\s*$/iu.test(instruction.slice(0, dates[0].index)) ? null : dates[0];
}

function isSignatureOrFooter(text) {
  if (FOOTER_PATTERN.test(text)) return true;
  return SIGNATURE_ROLE_PATTERN.test(text) && SIGNATURE_NAME_PATTERN.test(text) && !actionOf(text);
}

function sourceLines(lines, markerIndex) {
  if (markerIndex < 0) return lines;
  const marker = lines[markerIndex];
  const remainder = COMMAND_MARKER.exec(marker.text)?.[1]?.trim();
  const source = lines.slice(markerIndex + 1);
  return remainder ? [{ ...marker, text: remainder }, ...source] : source;
}

function splitAssignmentItems(lines, markerIndex) {
  const source = sourceLines(lines, markerIndex);
  const actions = [];
  const items = [];
  let current = null;
  for (const line of source) {
    if (!line.text) continue;
    if (isSignatureOrFooter(line.text)) {
      if (current) {
        items.push(current);
        current = null;
      }
      break;
    }
    const match = NUMBERED_ITEM.exec(line.text);
    const circulation = CIRCULATION_ACTION.exec(line.text);
    // Standalone circulation clauses can precede or follow a numbered list.
    if (current && circulation?.index === 0 && /[.;]$/u.test(current.parts.at(-1))) {
      items.push(current);
      current = null;
    }
    if (match) {
      if (current) items.push(current);
      current = {
        itemNo: match[1],
        startLine: line.number,
        endLine: line.number,
        parts: [match[2]]
      };
      continue;
    }
    if (!current && actions.length < 50) {
      if (circulation || (line.text.length >= 12 && ACTION_PATTERN.test(line.text))) {
        actions.push({ itemNo: circulation ? null : String(actions.length + 1),
          startLine: line.number, endLine: line.number, parts: [line.text] });
      } else if (actions.length && (/^(?:срок|до\s+\d|не\s+позднее|ответственн|исполнител)/iu.test(line.text) ||
          (actions.at(-1).itemNo === null && !/[.;]$/u.test(actions.at(-1).parts.at(-1))))) {
        actions.at(-1).parts.push(line.text);
        actions.at(-1).endLine = line.number;
      }
    }
    if (current) {
      current.parts.push(line.text);
      current.endLine = line.number;
    }
  }
  if (current) items.push(current);
  if (!items.length) return actions;
  return [...items, ...actions.filter(item => item.itemNo === null)].sort((a, b) => a.startLine - b.startLine);
}

function captureSegment(text, labelPattern) {
  const pattern = new RegExp(
    `(?:${labelPattern})\\s*[:—-]\\s*(.+?)(?=(?:\\.\\s+(?:контроль|срок|результат|ожидаем|соисполнител|ответственн|исполнител)${WORD_TAIL})|$)`,
    'iu'
  );
  const match = pattern.exec(text);
  return match?.[1]?.trim().replace(/[;,]+$/u, '') || null;
}

function splitPeople(value) {
  if (!value) return [];
  return [...new Set(String(value)
    .split(/\s*;\s*|\s*,\s*|\s+и\s+/iu)
    .map(cleanPersonRaw)
    .filter((item) => item.length >= 2))];
}

function responsibilitySet(text) {
  // «Соисполнитель» alone does not identify the primary executor.
  const primarySegment = captureSegment(text, 'ответственн(?:ый|ая|ые|ыми)|(?<!\\p{L})исполнител(?:ь|и)');
  const primaryList = splitPeople(primarySegment);
  const explicitCo = splitPeople(captureSegment(text, 'соисполнител(?:ь|и|я|ей)'));
  const joint = splitPeople(captureSegment(text, 'совместно\\s+с'));
  return {
    executorRaw: primaryList[0] || null,
    coexecutorRaws: [...new Set([...primaryList.slice(1), ...explicitCo, ...joint])]
      .filter((raw) => raw !== primaryList[0])
  };
}

function controllerRaw(text) {
  const labeled = captureSegment(text, 'контролирующ(?:ий|ее)\\s+лицо');
  if (labeled) return cleanPersonRaw(labeled);
  const match = /контроль(?:\s+за\s+исполнением)?[^.]*?возложить\s+на\s+(.+?)(?=\.\s|$)/iu.exec(text);
  return match?.[1] ? cleanPersonRaw(match[1]) : null;
}

function expectedResult(text) {
  const label = captureSegment(text, 'ожидаем(?:ый|ые)\\s+результат(?:ы)?|результат');
  if (label) return label.slice(0, 700);
  const clean = String(text || '').replace(/\s+/g, ' ').trim();
  const action = actionOf(clean);
  if (!action) return null;
  const tail = clean.slice(action.index);
  const boundary = /\.\s+(?:ответственн|исполнител|соисполнител|контроль|срок)[\p{L}\p{M}-]*/iu.exec(tail);
  return (boundary ? tail.slice(0, boundary.index) : tail).trim().slice(0, 700) || null;
}

export function classifyDirection(text) {
  const value = normalized(text);
  const rules = [
    ['science', /(?:научн|(?<!\p{L})(?:наук|нир)|публикац|стать|конференц|грант|патент|исследован)[\p{L}\p{M}-]*/u],
    ['education', /(?:учебн|образоват|дисциплин|практик|гиа|студент|методическ)[\p{L}\p{M}-]*/u],
    ['personnel', /(?:кадр|прием|увольнен|назначен|отпуск|штат|должност)[\p{L}\p{M}-]*/u],
    ['safety', /(?:безопасност|охран[аы]\s+труда|пожарн|антитеррор|инструктаж)[\p{L}\p{M}-]*/u],
    ['finance', /(?:финанс|бюджет|закупк|оплат|смет|договор)[\p{L}\p{M}-]*/u],
    ['digital', /(?:информационн|цифров|систем|сайт|программ|баз[аы]\s+данных)[\p{L}\p{M}-]*/u],
    ['everyday', /хозяйств|бытов|ремонт|инвентар/u]
  ];
  return rules.find(([, pattern]) => pattern.test(value))?.[0] || 'organizational';
}

export function assignmentTitle(text) {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length <= 140 ? clean : `${clean.slice(0, 137).trim()}…`;
}

function assignmentConfidence({ dueDate, executor, instruction }) {
  let score = 0.35;
  if (instruction.length >= 20) score += 0.2;
  if (dueDate) score += 0.2;
  if (executor) score += 0.2;
  if (actionOf(instruction)) score += 0.05;
  return Number(Math.min(1, score).toFixed(3));
}

export function looksLikeDirective(text) {
  const lines = linesOf(text);
  const kind = directiveKind(lines);
  if (!kind) return false;
  const marker = lines.findIndex((line) => COMMAND_MARKER.test(line.text));
  return marker >= 0 || lines.some(line => CIRCULATION_ACTION.test(line.text)) || /(?:поручить|контроль\s+за\s+исполнением|ответственн)[\p{L}\p{M}-]*/iu.test(normalize(text));
}

export function extractDirective(text, { requestedType = null } = {}) {
  const lines = linesOf(text);
  const kind = directiveKind(lines, requestedType) || { value: 'directive', evidence: null };
  const markerIndex = lines.findIndex((line) => COMMAND_MARKER.test(line.text));
  const headerEnd = markerIndex >= 0 ? markerIndex : lines.findIndex(line => NUMBERED_ITEM.test(line.text) || actionOf(line.text));
  const headerLines = lines.slice(0, headerEnd < 0 ? 40 : headerEnd);
  const issued = issuedAt(headerLines);
  const assignments = splitAssignmentItems(lines, markerIndex).map((item) => {
    const instruction = item.parts.join(' ').replace(/\s+/g, ' ').trim();
    const due = assignmentDeadline(instruction);
    const responsibility = responsibilitySet(instruction);
    const controller = controllerRaw(instruction);
    const locator = { startLine: item.startLine, endLine: item.endLine };
    const coexecutors = responsibility.coexecutorRaws.map((raw) => ({ raw, normalized: normalizePersonName(raw) }));
    return {
      itemNo: item.itemNo,
      title: assignmentTitle(instruction),
      instructionText: instruction,
      dueDate: due?.value || null,
      executorRaw: responsibility.executorRaw,
      coexecutorRaws: responsibility.coexecutorRaws,
      controllerRaw: controller,
      direction: classifyDirection(instruction),
      priority: /(?:срочно|незамедлительно|неотложно)/iu.test(instruction) ? 'high' : 'normal',
      expectedResult: expectedResult(instruction),
      reportRequired: /(?:отчет|отчёт|доклад|справк|акт|представить|направить)[\p{L}\p{M}-]*/iu.test(instruction),
      confidence: assignmentConfidence({ dueDate: due?.value, executor: responsibility.executorRaw, instruction }),
      evidence: {
        locator,
        raw: instruction,
        coexecutors,
        fields: {
          dueDate: due ? { raw: due.raw, locator } : null,
          executor: responsibility.executorRaw ? { raw: responsibility.executorRaw, locator } : null,
          coexecutors: coexecutors.map((entry) => ({ raw: entry.raw, locator })),
          controller: controller ? { raw: controller, locator } : null
        }
      }
    };
  });

  const title = titleOf(lines, headerEnd);
  const number = documentNumber(headerLines);
  const issuerResult = issuer(lines);
  let confidence = 0.35;
  if (kind.value) confidence += 0.15;
  if (number) confidence += 0.15;
  if (issued) confidence += 0.15;
  if (assignments.length) confidence += 0.2;

  return {
    kind: kind.value,
    documentNumber: number?.value || null,
    issuedAt: issued?.value || null,
    issuerRaw: issuerResult?.value || null,
    title: title.value,
    summary: title.value,
    direction: classifyDirection(`${title.value}\n${assignments.map((item) => item.instructionText).join('\n')}`),
    confidence: Number(Math.min(1, confidence).toFixed(3)),
    evidence: {
      kind: kind.evidence,
      number: number?.evidence || null,
      issuedAt: issued?.evidence || null,
      issuer: issuerResult?.evidence || null,
      title: title.evidence
    },
    assignments
  };
}
