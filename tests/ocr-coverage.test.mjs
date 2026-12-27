import test from 'node:test';
import assert from 'node:assert/strict';
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ocrPdf } from '../packages/document-intake/src/ocr.mjs';
import { extractText } from '../packages/document-intake/src/extract-text.mjs';

async function fakeOcrTools(run) {
  const dir = await mkdtemp(join(tmpdir(), 'kafedra-ocr-tools-'));
  const bin = join(dir, 'bin');
  await import('node:fs/promises').then(({ mkdir }) => mkdir(bin));
  const pdftoppm = `#!/bin/sh
limit=50
prev=''
last=''
for arg in "$@"; do
  if [ "$prev" = '-l' ]; then limit="$arg"; fi
  prev="$arg"
  last="$arg"
done
prefix="$last"
pages="${'${FAKE_PDF_PAGES:-3}'}"
i=1
while [ "$i" -le "$limit" ] && [ "$i" -le "$pages" ]; do
  : > "${'${prefix}'}-${'${i}'}.png"
  i=$((i+1))
done
`;
  const tesseract = `#!/bin/sh
input="$1"
page=$(basename "$input" | sed -n 's/^page-\\([0-9][0-9]*\\)\\.png$/\\1/p')
if [ -n "$FAIL_PAGE" ] && [ "$page" = "$FAIL_PAGE" ]; then
  echo "simulated OCR failure" >&2
  exit 2
fi
cat <<EOF
level	page_num	block_num	par_num	line_num	word_num	left	top	width	height	conf	text
5	1	1	1	1	1	10	20	40	12	95.0	OCR-${'${page}'}
EOF
`;
  const pdftotext = `#!/bin/sh
case " $* " in
  *' -bbox-layout '*)
    cat <<'EOF'
<doc>
  <page width="600" height="800">
    <flow><block><line xMin="10" yMin="20" xMax="300" yMax="40"><word>Текстовая</word><word>обложка</word><word>содержит</word><word>достаточно</word><word>полезного</word><word>текста</word></line></block></flow>
  </page>
  <page width="600" height="800"></page>
</doc>
EOF
    ;;
  *) printf '%s\n' 'Текстовая обложка содержит достаточно полезного текста' ;;
esac
`;
  await Promise.all([
    writeFile(join(bin, 'pdftoppm'), pdftoppm),
    writeFile(join(bin, 'tesseract'), tesseract),
    writeFile(join(bin, 'pdftotext'), pdftotext)
  ]);
  await Promise.all([
    chmod(join(bin, 'pdftoppm'), 0o755),
    chmod(join(bin, 'tesseract'), 0o755),
    chmod(join(bin, 'pdftotext'), 0o755)
  ]);
  const previous = {
    PATH: process.env.PATH,
    backend: process.env.KAFEDRA_OCR_BACKEND,
    pages: process.env.FAKE_PDF_PAGES,
    fail: process.env.FAIL_PAGE
  };
  process.env.PATH = `${bin}:${previous.PATH || ''}`;
  process.env.KAFEDRA_OCR_BACKEND = 'direct';
  try {
    await run(dir);
  } finally {
    if (previous.PATH === undefined) delete process.env.PATH; else process.env.PATH = previous.PATH;
    if (previous.backend === undefined) delete process.env.KAFEDRA_OCR_BACKEND; else process.env.KAFEDRA_OCR_BACKEND = previous.backend;
    if (previous.pages === undefined) delete process.env.FAKE_PDF_PAGES; else process.env.FAKE_PDF_PAGES = previous.pages;
    if (previous.fail === undefined) delete process.env.FAIL_PAGE; else process.env.FAIL_PAGE = previous.fail;
    await rm(dir, { recursive: true, force: true });
  }
}

test('постраничный OCR сохраняет абсолютные locators 1/2/3', () => fakeOcrTools(async (dir) => {
  process.env.FAKE_PDF_PAGES = '3';
  const result = await ocrPdf(join(dir, 'scan.pdf'), {
    backend: 'direct', enabled: true, languages: 'eng', dpi: 100, maxPages: 3, tempDir: dir
  });
  assert.equal(result.status, 'used');
  assert.deepEqual(result.blocks.map((block) => block.locator.page), [1, 2, 3]);
  assert.equal(result.coverage.complete, true);
  assert.equal(result.coverage.truncated, false);
}));

test('сбой одной страницы сохраняет хорошие страницы и даёт partial coverage', () => fakeOcrTools(async (dir) => {
  process.env.FAKE_PDF_PAGES = '3';
  process.env.FAIL_PAGE = '2';
  const result = await ocrPdf(join(dir, 'scan.pdf'), {
    backend: 'direct', enabled: true, languages: 'eng', dpi: 100, maxPages: 3, tempDir: dir
  });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.blocks.map((block) => block.locator.page), [1, 3]);
  assert.deepEqual(result.coverage.failedPages.map((item) => item.page), [2]);
  assert.equal(result.coverage.complete, false);
}));

test('лимит страниц не выдаётся за полный OCR', () => fakeOcrTools(async (dir) => {
  process.env.FAKE_PDF_PAGES = '3';
  const result = await ocrPdf(join(dir, 'long.pdf'), {
    backend: 'direct', enabled: true, languages: 'eng', dpi: 100, maxPages: 2, tempDir: dir
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.coverage.truncated, true);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(result.blocks.map((block) => block.locator.page), [1, 2]);
}));

test('текстовая обложка не выключает OCR сканированной следующей страницы', () => fakeOcrTools(async (dir) => {
  process.env.FAKE_PDF_PAGES = '2';
  const source = join(dir, 'mixed.pdf');
  await writeFile(source, 'fake pdf input');
  const result = await extractText({
    path: source,
    format: 'pdf',
    tempDir: dir,
    ocr: { enabled: true, languages: 'eng', dpi: 100, maxPages: 10, minCharacters: 20 }
  });
  assert.equal(result.extractor, 'pdf-native-ocr-hybrid');
  assert.ok(result.blocks.some((block) => block.locator?.page === 1 && block.text.includes('Текстовая')));
  assert.ok(result.blocks.some((block) => block.locator?.page === 2 && block.text === 'OCR-2'));
  assert.equal(result.diagnostics.ocr.coverage.complete, true);
}));

test('в длинном распоряжении каждый нужный лист рендерится отдельно, ошибка рендера не теряет соседние листы', () => fakeOcrTools(async dir => {
  const progress = [];
  await writeFile(join(dir, 'bin/pdftoppm'), `#!/bin/sh
first=0
prev=''
for arg in "$@"; do
  if [ "$prev" = '-f' ]; then first="$arg"; fi
  if [ "$prev" = '-l' ]; then last="$arg"; fi
  prev="$arg"
done
[ "$first" -eq "$last" ] || exit 1
[ ! -e "$prev-2.png" ] || exit 2
: > "$prev-$first.png"
if [ "$first" -eq 52 ]; then echo "page damaged" >&2; exit 3; fi
exit 0
`);
  const result = await ocrPdf(join(dir, 'orders.pdf'), {
    backend: 'direct', languages: 'eng', maxPages: 50, processAllPages: true,
    pageCount: 109, pages: [2, 52, 103], tempDir: dir, onProgress: p => progress.push(p)
  });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.coverage.attemptedPages, [2, 52, 103]);
  assert.deepEqual(result.coverage.recognizedPages, [2, 103]);
  assert.deepEqual(result.blocks.map(block => block.locator.page), [2, 103]);
  assert.match(result.coverage.failedPages[0].error, /page damaged/);
  assert.deepEqual(result.coverage.skippedPages, []);
  assert.equal(result.coverage.complete, false);
  assert.deepEqual(progress.at(-1), { page: 103, totalPages: 109, processed: 3, total: 3, failed: 1 });
}));

test('пустая страница не скрывает успешный текст и допускает восстановление другой сегментацией', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/tesseract'), `#!/bin/sh
printf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
case " $* " in
  *-1.png*' --psm 6 '*) printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t91\\tУказание\\n' ;;
  *-2.png*' --psm 6 '*) printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t98\\t2\\n' ;;
  *-2.png*) printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t53\\tПроверить отчёт\\n' ;;
esac
`);
  const result = await ocrPdf(join(dir, 'orders.pdf'), {
    backend: 'direct', languages: 'rus', pageCount: 3, tempDir: dir
  });
  assert.equal(result.status, 'used');
  assert.deepEqual(result.coverage.recognizedPages, [1, 2]);
  assert.deepEqual(result.coverage.emptyPages, [3]);
  assert.equal(result.text, 'Указание\nПроверить отчёт');
}));

test('Повторная сегментация сохраняет уверенные даты, номера и повторные оценки', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/tesseract'), `#!/bin/sh
printf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
case " $* " in
  *' --psm 6 '*) label=Проверено; quality=98 ;;
  *) label=Пров□рено; quality=10 ;;
esac
case " $* " in
  *-1.png*' --psm 6 '*) values='05.04.2031 У-007 5 5' ;;
  *-2.png*' --psm 6 '*) values='06.04.2031 У-07 5 5' ;;
  *-3.png*' --psm 6 '*) values='06.04.2031 У-007 5 4' ;;
  *-4.png*' --psm 6 '*) values='06.04.2031 У-007 5' ;;
  *) values='06.04.2031 У-007 5 5' ;;
esac
for word in "$label" по журналу; do
  printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t%s\\t%s\\n' "$quality" "$word"
done
for word in $values; do
  printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t85\\t%s\\n' "$word"
done
`);
  process.env.FAKE_PDF_PAGES = '5';
  const result = await ocrPdf(join(dir, 'grades.pdf'), {
    backend: 'direct', languages: 'rus', pageCount: 5, tempDir: dir
  });
  const original = 'Пров□рено по журналу 06.04.2031 У-007 5 5';
  assert.deepEqual(result.blocks.map(block => block.text), [
    original, original, original, original, 'Проверено по журналу 06.04.2031 У-007 5 5'
  ]);
  assert.deepEqual(result.blocks.map(block => block.locator.page), [1, 2, 3, 4, 5]);
}));

test('при ошибке bbox сохраняются страницы текстового слоя, рендерятся только пустые листы', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/pdftotext'), `#!/bin/sh
case "$1" in
  -bbox-layout) exit 2 ;;
  *) printf 'Срок до 15 августа\\nСрок до 15 августа\\f\\fРуководитель подразделения\\f' ;;
esac
`);
  const result = await extractText({
    path: join(dir, 'mixed.pdf'), format: 'pdf', tempDir: dir, ocr: { enabled: true, minCharacters: 10 }
  });
  assert.deepEqual(result.diagnostics.ocr.coverage.attemptedPages, [2]);
  assert.deepEqual(result.blocks.map(block => block.locator.page), [1, 1, 2, 3]);
  assert.equal(result.text, 'Срок до 15 августа\nСрок до 15 августа\nOCR-2\nРуководитель подразделения');
}));

test('штатный Python-адаптер распознаёт отдельные растры с абсолютными номерами страниц за пределами 50', () => fakeOcrTools(async dir => {
  process.env.FAKE_PDF_PAGES = '52';
  const result = await ocrPdf(join(dir, 'scans.pdf'), {
    backend: 'python', pythonBin: 'python3', pythonScript: 'scripts/recognition/ocr.py', languages: 'rus',
    pageCount: 52, maxPages: 50, processAllPages: true, pages: [51, 52], tempDir: dir
  });
  assert.equal(result.status, 'used');
  assert.equal(result.engine, 'tesseract-python');
  assert.deepEqual(result.blocks.map(block => block.locator.page), [51, 52]);
  assert.deepEqual(result.coverage.recognizedPages, [51, 52]);
  assert.equal(result.coverage.complete, true);
}));

test('при отсутствии словаря rus успешный выход Tesseract с eng не скрывает неполный результат', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/tesseract'), `#!/bin/sh
if [ "$1" = '--list-langs' ]; then
  printf 'List of available languages (1):\\neng\\n'
  exit 0
fi
printf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t88\\tPartial\\n'
`);
  const result = await ocrPdf(join(dir, 'mixed-languages.pdf'), {
    backend: 'direct', languages: 'rus+eng', pageCount: 1, tempDir: dir
  });
  assert.equal(result.status, 'partial');
  assert.equal(result.text, 'Partial');
  assert.equal(result.languages, 'eng');
  assert.deepEqual(result.coverage.missingLanguages, ['rus']);
  assert.equal(result.coverage.complete, false);
}));

test('если метаданные недоступны, явно запрошенный полный проход обнаруживает конец документа', () => fakeOcrTools(async dir => {
  process.env.FAKE_PDF_PAGES = '4';
  const result = await ocrPdf(join(dir, 'unlisted.pdf'), {
    backend: 'direct', languages: 'eng', maxPages: 2, processAllPages: true, tempDir: dir
  });
  assert.equal(result.status, 'used');
  assert.deepEqual(result.coverage.requestedPages, [1, 2, 3, 4]);
  assert.equal(result.coverage.totalPages, 4);
  assert.equal(result.coverage.complete, true);
}));

test('повреждённая страница за пределами обычного лимита не завершает поиск без счётчика страниц', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/pdftoppm'), `#!/bin/sh
prev=''
for arg in "$@"; do
  if [ "$prev" = '-f' ]; then page="$arg"; fi
  prev="$arg"
done
if [ "$page" -eq 3 ]; then echo 'damaged' >&2; exit 3; fi
if [ "$page" -gt 4 ]; then echo 'Wrong page range given' >&2; exit 1; fi
: > "$prev-$page.png"
`);
  const result = await ocrPdf(join(dir, 'unknown.pdf'), {
    backend: 'direct', languages: 'eng', maxPages: 2, processAllPages: true, tempDir: dir
  });
  assert.equal(result.status, 'partial');
  assert.deepEqual(result.coverage.requestedPages, [1, 2, 3, 4]);
  assert.deepEqual(result.coverage.recognizedPages, [1, 2, 4]);
  assert.equal(result.coverage.totalPages, 4);
  assert.equal(result.coverage.failedPages[0].page, 3);
}));

test('штатный адаптер без профиля TSV использует локальный Tesseract с явным форматом вывода', () => fakeOcrTools(async dir => {
  await writeFile(join(dir, 'bin/tesseract'), `#!/bin/sh
case " $* " in
  *' -c tessedit_create_tsv=1 '*)
    printf 'level\\tpage_num\\tblock_num\\tpar_num\\tline_num\\tword_num\\tleft\\ttop\\twidth\\theight\\tconf\\ttext\\n'
    printf '5\\t1\\t1\\t1\\t1\\t1\\t10\\t20\\t40\\t12\\t92\\tПриказ\\n' ;;
  *) printf 'Приказ\\n' ;;
esac
`);
  const result = await ocrPdf(join(dir, 'scan.pdf'), {
    backend: 'python', pythonBin: 'python3', pythonScript: 'scripts/recognition/ocr.py',
    languages: 'rus', pageCount: 2, pages: [2], tempDir: dir
  });
  assert.equal(result.status, 'used');
  assert.equal(result.engine, 'tesseract');
  assert.equal(result.text, 'Приказ');
  assert.equal(result.blocks[0].locator.page, 2);
  assert.equal(result.blocks[0].metadata.words[0].confidence, 92);
}));

test('недоступный обязательный обработчик останавливает рендер и указывает пропущенные страницы', () => fakeOcrTools(async dir => {
  const result = await ocrPdf(join(dir, 'scan.pdf'), {
    backend: 'python', pythonBin: join(dir, 'missing'), pythonScript: 'scripts/recognition/ocr.py',
    languages: 'rus', pageCount: 3, tempDir: dir
  });
  assert.equal(result.status, 'unavailable');
  assert.deepEqual(result.coverage.attemptedPages, [1]);
  assert.deepEqual(result.coverage.skippedPages, [2, 3]);
  assert.equal(result.coverage.complete, false);
}));
