import { execFile } from 'node:child_process';
import { mkdtemp, readdir, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

function cleanText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function commandError(error) {
  if (error?.code === 'ENOENT') return 'command_not_found';
  if (error?.killed || error?.code === 'ETIMEDOUT') return 'Превышено время ожидания обработки страницы';
  return String(error?.stderr || error?.message || error || 'ocr_failed').trim();
}

function languageCandidates(languages) {
  const requested = String(languages || 'rus+eng').trim();
  const candidates = [requested];
  if (requested.includes('+')) candidates.push(requested.split('+')[0], 'eng');
  else if (requested !== 'eng') candidates.push('eng');
  return [...new Set(candidates.filter(Boolean))];
}

function pageList(value) {
  if (!Array.isArray(value)) return null;
  return [...new Set(value.map(Number).filter((page) => Number.isInteger(page) && page > 0))].sort((a, b) => a - b);
}

function coverageFor({ requestedPages = [], attemptedPages = [], recognizedPages = [], emptyPages = [], failedPages = [], skippedPages = [], totalPages = null, truncated = false }) {
  return {
    requestedPages,
    attemptedPages,
    recognizedPages,
    emptyPages,
    failedPages,
    skippedPages,
    totalPages: Number.isInteger(totalPages) && totalPages > 0 ? totalPages : null,
    truncated: Boolean(truncated),
    complete: failedPages.length === 0 && skippedPages.length === 0 && !truncated
  };
}

export function parseTesseractTsv(tsv, { page = 1 } = {}) {
  const rows = String(tsv || '').replaceAll('\r\n', '\n').split('\n');
  if (rows.length < 2) return { blocks: [], text: '', confidence: null };
  const headers = rows[0].split('\t');
  const index = Object.fromEntries(headers.map((value, position) => [value, position]));
  const groups = new Map();
  const pageBounds = new Map();
  const absolutePage = Number(page) || 1;

  for (const row of rows.slice(1)) {
    if (!row.trim()) continue;
    const columns = row.split('\t');
    if (Number(columns[index.level]) === 1) {
      pageBounds.set(absolutePage, { width: Number(columns[index.width]) || 1, height: Number(columns[index.height]) || 1 });
    }
    if (Number(columns[index.level]) !== 5) continue;
    const text = cleanText(columns[index.text]);
    if (!text) continue;
    const pageNumber = absolutePage;
    const key = [pageNumber, columns[index.block_num] || 0, columns[index.par_num] || 0, columns[index.line_num] || 0].join(':');
    const word = {
      text,
      left: Number(columns[index.left] || 0), top: Number(columns[index.top] || 0),
      width: Number(columns[index.width] || 0), height: Number(columns[index.height] || 0),
      confidence: Number(columns[index.conf] || -1)
    };
    if (!groups.has(key)) groups.set(key, { page: pageNumber, words: [] });
    groups.get(key).words.push(word);
  }

  const raw = [...groups.values()];
  for (const group of raw) {
    const current = pageBounds.get(group.page) || { width: 1, height: 1 };
    for (const word of group.words) {
      current.width = Math.max(current.width, word.left + word.width);
      current.height = Math.max(current.height, word.top + word.height);
    }
    pageBounds.set(group.page, current);
  }

  const pageLines = new Map();
  const blocks = raw.map((group) => {
    const left = Math.min(...group.words.map((word) => word.left));
    const top = Math.min(...group.words.map((word) => word.top));
    const right = Math.max(...group.words.map((word) => word.left + word.width));
    const bottom = Math.max(...group.words.map((word) => word.top + word.height));
    const confidences = group.words.map((word) => word.confidence).filter((value) => value >= 0);
    const bounds = pageBounds.get(group.page);
    const line = (pageLines.get(group.page) || 0) + 1;
    pageLines.set(group.page, line);
    let offset = 0;
    const words = group.words.map((word) => {
      const start = offset;
      offset += word.text.length + 1;
      return {
        start, end: offset - 1, confidence: word.confidence >= 0 ? word.confidence : null,
        x: word.left, y: word.top, width: word.width, height: word.height
      };
    });
    return {
      type: 'ocr_line', text: group.words.map((word) => word.text).join(' '),
      locator: { kind: 'ocr_bbox', page: group.page, line },
      geometry: { x: left, y: top, width: Math.max(1, right - left), height: Math.max(1, bottom - top), pageWidth: bounds.width, pageHeight: bounds.height },
      metadata: { ocr: true, words, confidence: confidences.length ? Number((confidences.reduce((sum, value) => sum + value, 0) / confidences.length).toFixed(2)) : null }
    };
  });
  const confidenceValues = blocks.map((block) => block.metadata.confidence).filter(Number.isFinite);
  return { blocks, text: blocks.map((block) => block.text).join('\n'), confidence: confidenceValues.length ? Number((confidenceValues.reduce((sum, value) => sum + value, 0) / confidenceValues.length).toFixed(2)) : null };
}

async function runManagedImage(path, options) {
  const backend = String(options.backend || process.env.KAFEDRA_OCR_BACKEND || 'auto').toLowerCase();
  if (backend === 'direct') return null;
  const pythonBin = String(options.pythonBin || process.env.KAFEDRA_RECOGNITION_PYTHON || '').trim();
  const pythonScript = String(options.pythonScript || process.env.KAFEDRA_RECOGNITION_SCRIPT || '').trim();
  if (!pythonBin || !pythonScript) return backend === 'python' ? {
    status: 'unavailable', engine: 'tesseract-python', languages: String(options.languages || ''), confidence: null, text: '', blocks: [], error: 'managed_python_not_configured'
  } : null;
  const args = [pythonScript, 'image', path, '--languages', String(options.languages || 'rus+eng'), '--dpi', String(options.dpi || 250)];
  try {
    const { stdout } = await execFileAsync(pythonBin, args, { encoding: 'utf8', timeout: 240_000, maxBuffer: 32 * 1024 * 1024 });
    const result = JSON.parse(stdout);
    if (!result || typeof result !== 'object' || !Array.isArray(result.blocks)) throw new Error('managed_ocr_invalid_json');
    return result;
  } catch (error) {
    // A local tessdata directory may contain language files but no configs/tsv.
    // The direct invocation uses the engine flag and needs no such profile.
    if (/TSV Tesseract/u.test(String(error.stderr || ''))) return null;
    if (backend === 'auto' && (error?.code === 'ENOENT' || /managed_ocr_invalid_json/u.test(String(error?.message)))) return null;
    return { status: error?.code === 'ENOENT' ? 'unavailable' : 'failed', engine: 'tesseract-python', languages: String(options.languages || ''), confidence: null, text: '', blocks: [], error: `python:${commandError(error)}` };
  }
}

async function runTesseract(path, { languages, dpi, page = 1, singleColumn = false }) {
  let lastError = null;
  for (const language of languageCandidates(languages)) {
    try {
      const layout = singleColumn ? ['--psm', '6'] : [];
      const { stdout } = await execFileAsync('tesseract', [path, 'stdout', '-l', language, '--dpi', String(dpi), ...layout, '-c', 'tessedit_create_tsv=1'],
        { encoding: 'utf8', timeout: 180_000, maxBuffer: 32 * 1024 * 1024 });
      const parsed = parseTesseractTsv(stdout, { page });
      return { status: parsed.blocks.length ? 'used' : 'empty', engine: 'tesseract', languages: language, confidence: parsed.confidence, text: parsed.text, blocks: parsed.blocks, error: parsed.blocks.length ? null : 'ocr_text_empty' };
    } catch (error) {
      lastError = error;
      if (!/failed loading language|error opening data file/iu.test(String(error.stderr || ''))) break;
    }
  }
  return { status: lastError?.code === 'ENOENT' ? 'unavailable' : 'failed', engine: 'tesseract', languages: String(languages || ''), confidence: null, text: '', blocks: [], error: commandError(lastError) };
}

function numericWords(blocks) {
  const values = [];
  for (const block of blocks) {
    for (const word of block.metadata?.words || []) {
      const value = block.text.slice(word.start, word.end);
      if (/\d/u.test(value)) values.push({ value, confidence: word.confidence });
    }
  }
  return values;
}

// A higher page average may hide a changed date, grade or document number.
// Compare whole tokens by position, including repeated marks and leading zeros.
function retainsNumbers(first, next) {
  const original = numericWords(first.blocks);
  if (!original.some(word => word.confidence >= 85)) return true;
  const retry = numericWords(next.blocks);
  return original.length === retry.length && original.every((word, index) =>
    word.confidence < 85 || word.value === retry[index].value);
}

async function recognizeRaster(path, options) {
  const request = { languages: options.languages || 'rus+eng', dpi: options.dpi || 250, page: options.page || 1 };
  const first = await runManagedImage(path, options) || await runTesseract(path, request);
  // The managed adapter sees a standalone image. Preserve the source page for
  // every line, including when the first page that needs OCR is far into a PDF.
  for (const block of first.blocks) block.locator = { ...block.locator, page: request.page };
  if (first.status === 'empty' || (first.status === 'used' && first.confidence != null && first.confidence < 65)) {
    // Single-column segmentation can recover faint paragraphs. A high score
    // on just the page number must not replace a whole paragraph.
    const next = await runTesseract(path, { ...request, singleColumn: true });
    const letters = text => String(text || '').replace(/[^\p{L}\p{N}]/gu, '').length;
    if (next.status === 'used' && next.confidence >= Math.max(50, Number(first.confidence) + 5)
        && letters(next.text) >= Math.max(1, letters(first.text) * 0.85)
        && retainsNumbers(first, next)) return next;
  }
  return first;
}

// Tesseract can exit successfully with just one of the requested dictionaries.
// Probe once per document, even when each page is handled by managed Python.
async function verifyLanguages(result, languages) {
  if (!['used', 'partial'].includes(result.status) || !result.blocks.length) return result;
  const requested = String(languages || 'rus+eng').split('+').filter(Boolean);
  try {
    const { stdout, stderr } = await execFileAsync('tesseract', ['--list-langs'], {
      encoding: 'utf8', timeout: 10_000, env: { ...process.env, LC_ALL: 'C' }
    });
    const list = stdout + '\n' + stderr;
    if (!/^List of available languages\b/mu.test(list)) return result;
    const available = new Set(list.split(/\r?\n/u).map(line => line.trim()));
    const missingLanguages = requested.filter(language => !available.has(language));
    if (!missingLanguages.length) return result;
    const used = String(result.languages || '').split('+').filter(language => available.has(language));
    return {
      ...result, status: 'partial', languages: used.join('+') || null,
      coverage: { ...result.coverage, complete: false, missingLanguages },
      error: [result.error, 'missing_languages:' + missingLanguages.join(',')].filter(Boolean).join('; ')
    };
  } catch {
    // A failed diagnostic does not invalidate already recognized text.
    return result;
  }
}

export async function ocrImage(path, options = {}) {
  if (options.enabled === false) return { status: 'disabled', engine: null, languages: String(options.languages || ''), confidence: null, text: '', blocks: [], error: null };
  return verifyLanguages(await recognizeRaster(path, options), options.languages);
}

async function pdfPageCount(path) {
  try {
    const { stdout } = await execFileAsync('pdfinfo', [path], {
      encoding: 'utf8', timeout: 30_000, env: { ...process.env, LC_ALL: 'C' }
    });
    const count = Number(/^Pages:\s+(\d+)/mu.exec(stdout)?.[1]);
    return Number.isSafeInteger(count) && count > 0 ? count : null;
  } catch {
    return null;
  }
}

async function renderPage(path, directory, page, dpi) {
  // Rendering the whole file up front exhausts temporary storage, includes
  // pages that have native text and ties all pages to one process timeout.
  await execFileAsync('pdftoppm',
    ['-png', '-r', String(dpi), '-f', String(page), '-l', String(page), path, join(directory, 'page')],
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } });
  const name = (await readdir(directory)).find(file => Number(/^page-(\d+)\.png$/iu.exec(file)?.[1]) === page);
  return name ? join(directory, name) : null;
}

export async function ocrPdf(path, options = {}) {
  if (options.enabled === false) return { status: 'disabled', engine: null, languages: String(options.languages || ''), confidence: null, text: '', blocks: [], error: null };
  const maxPages = Math.max(1, Math.trunc(Number(options.maxPages) || 50));
  const requested = pageList(options.pages);
  const totalPages = Number.isSafeInteger(options.pageCount) && options.pageCount > 0
    ? options.pageCount : await pdfPageCount(path);
  const discover = !requested && !totalPages;
  const limit = options.processAllPages ? (totalPages || requested?.at(-1) || maxPages) : maxPages;
  const count = Math.min(limit, totalPages ?? limit);
  const requestedPages = requested || Array.from({ length: discover ? 0 : count }, (_, index) => index + 1);
  const toRun = discover ? [1] : requestedPages.filter(page => page <= count);
  const skippedPages = requestedPages.filter(page => page > count);
  let truncated = !requested && totalPages > limit;
  const attemptedPages = [];
  const recognizedPages = [];
  const emptyPages = [];
  const failedPages = [];
  const blocks = [];
  const confidences = [];
  let engine;
  let languages;
  let discoveredCount = totalPages;
  let consecutiveRenderErrors = 0;
  const directory = await mkdtemp(join(options.tempDir || tmpdir(), 'ocr-pdf-'));
  try {
    for (const page of toRun) {
      let result;
      try {
        const image = await renderPage(path, directory, page, options.dpi || 250);
        if (!image && discover && page > 1) {
          discoveredCount = page - 1;
          break;
        }
        // Probe one extra page to distinguish an exact fit from a capped scan.
        if (discover && page > count && !options.processAllPages) {
          truncated = true;
          break;
        }
        if (!image) throw new Error('missing_page_image');
        consecutiveRenderErrors = 0;
        result = await recognizeRaster(image, { ...options, page });
      } catch (error) {
        if (discover && page > 1 && /wrong page range given/i.test(String(error.stderr))) {
          discoveredCount = page - 1;
          break;
        }
        consecutiveRenderErrors++;
        result = { status: error.code === 'ENOENT' ? 'unavailable' : 'failed', error: `page_render:${commandError(error)}` };
      } finally {
        for (const file of await readdir(directory)) await rm(join(directory, file), { force: true });
      }
      if (discover) requestedPages.push(page);
      attemptedPages.push(page);
      if (result.status === 'used') {
        recognizedPages.push(page);
        for (const block of result.blocks) blocks.push(block);
        if (Number.isFinite(result.confidence)) confidences.push(result.confidence);
      } else if (result.status === 'empty') {
        emptyPages.push(page);
      } else {
        failedPages.push({ page, status: result.status, error: result.error?.slice(0, 500) || null });
      }
      engine ||= result.engine;
      languages ||= result.languages;
      options.onProgress?.({
        page, totalPages, processed: attemptedPages.length,
        total: discover ? null : toRun.length, failed: failedPages.length
      });
      const invalidSource = discover && /incorrect password|couldn't read xref|couldn't find trailer|couldn't open file/iu.test(result.error);
      if (result.status === 'unavailable' || invalidSource) {
        for (const number of toRun.slice(attemptedPages.length)) if (number <= count) skippedPages.push(number);
        break;
      }
      // When both sources of page count are missing, keep going after an
      // isolated render error but don't loop forever on a broken renderer.
      if (discover && consecutiveRenderErrors < 2 && (options.processAllPages || page <= count)) {
        toRun.push(page + 1);
      }
    }
  } finally {
    await rm(directory, { recursive: true, force: true });
  }

  const coverage = coverageFor({
    requestedPages, attemptedPages, recognizedPages, emptyPages, failedPages, skippedPages,
    totalPages: discoveredCount, truncated
  });
  const used = blocks.length > 0;
  const status = coverage.complete
    ? (used ? 'used' : 'empty')
    : (used || emptyPages.length ? 'partial' : failedPages[0]?.status || 'partial');
  const errors = [
    ...failedPages.slice(0, 5).map(item => `page ${item.page}: ${item.error || item.status}`),
    ...(skippedPages.length ? [`pages skipped: ${skippedPages.length}`] : []),
    ...(truncated ? [`document has pages after OCR limit ${limit}`] : [])
  ];
  return verifyLanguages({
    status, engine: engine || 'tesseract', languages: languages || String(options.languages || ''),
    confidence: confidences.length ? Number((confidences.reduce((sum, value) => sum + value, 0) / confidences.length).toFixed(2)) : null,
    text: blocks.map(block => block.text).join('\n'), blocks, coverage,
    error: coverage.complete ? (used ? null : 'ocr_text_empty') : errors.join('; ') || 'ocr_partial'
  }, options.languages);
}
