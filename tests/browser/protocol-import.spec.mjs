import { test, expect } from '@playwright/test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

function navigationButton(page) {
  const mobile = Number(page.viewportSize()?.width || 0) <= 720;
  return mobile
    ? page.locator('.mobile-tab[data-view="meetings"]')
    : page.locator('.nav-item[data-view="meetings"]');
}

function protocolText(year, number, withResponsible = false) {
  return `ПРОТОКОЛ ЗАСЕДАНИЯ КАФЕДРЫ${number ? ` № ${number}` : ''}
от ${withResponsible ? '6' : '5'} сентября ${year} года

ПОВЕСТКА ДНЯ
1. ${withResponsible ? 'О подготовке годового отчёта' : 'Об итогах учебного года'}.
СЛУШАЛИ: Доклад заведующего кафедрой.
РЕШИЛИ: ${withResponsible
    ? `Подготовить отчёт до 20 октября ${year} года. Ответственный: Сидоров П.П.`
    : 'Принять информацию к сведению.'}`;
}

async function annualSummary(page, year) {
  const response = await page.request.get(`/api/protocol-imports?year=${year}`);
  if (!response.ok()) return null;
  return (await response.json()).summary;
}

test('Протоколы за год: пакетная загрузка → повтор сохранённого источника → исключения → исправление → готово', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const year = testInfo.project.name === 'mobile' ? 2032 : 2031;
  const dir = await mkdtemp(join(tmpdir(), `kafedra-protocol-import-${testInfo.project.name}-`));
  const readyPath = join(dir, `Протокол ${year} готов.txt`);
  const reviewPath = join(dir, `Протокол ${year} проверить.txt`);
  try {
    await writeFile(readyPath, protocolText(year, '1'));
    await writeFile(reviewPath, protocolText(year, null, true));

    await page.goto('/');
    await page.waitForFunction(() => document.querySelector('[data-view="meetings"]'), null, { timeout: 12_000 });
    await navigationButton(page).click();
    await expect(page.locator('[data-view-panel="meetings"]')).toBeVisible();

    const yearInput = page.locator('#meeting-year-filter');
    await yearInput.fill(String(year));
    await yearInput.blur();
    await expect(page.locator('#protocol-import-summary')).toContainText(`${year} год`);

    const upload = page.locator('#protocol-import-input');
    await upload.setInputFiles([readyPath, reviewPath]);
    await expect(page.locator('[data-protocol-import-item]')).toHaveCount(2, { timeout: 20_000 });
    await expect.poll(() => annualSummary(page, year), {
      timeout: 75_000,
      intervals: [500, 1000, 2000]
    }).toMatchObject({ total: 2, ready: 1, needs_review: 1, failed: 0 });
    await expect(page.locator('#protocol-import-summary')).toContainText('1 готово', { timeout: 5_000 });
    await expect(page.locator('#protocol-import-summary')).toContainText('1 проверить', { timeout: 5_000 });

    const readyRow = page.locator('[data-protocol-import-item]').filter({ hasText: `Протокол ${year} готов.txt` });
    await expect(readyRow.getByRole('button', { name: 'Повторить распознавание' })).toHaveCount(0);
    let reviewRow = page.locator('[data-protocol-import-item]').filter({ hasText: `Протокол ${year} проверить.txt` });
    await expect(reviewRow).toContainText('Не найден номер протокола');
    await expect(reviewRow).toContainText('Нужно сопоставить ответственного');
    const retry = reviewRow.getByRole('button', { name: 'Повторить распознавание' });
    await expect(retry).toBeVisible();
    const [retryResponse] = await Promise.all([
      page.waitForResponse((response) => response.request().method() === 'POST' && /\/api\/documents\/[^/]+\/reprocess$/u.test(new URL(response.url()).pathname)),
      retry.click()
    ]);
    expect([200, 202]).toContain(retryResponse.status());
    await expect.poll(() => annualSummary(page, year), {
      timeout: 30_000,
      intervals: [500, 1000]
    }).toMatchObject({ total: 2, ready: 1, needs_review: 1, failed: 0 });

    reviewRow = page.locator('[data-protocol-import-item]').filter({ hasText: `Протокол ${year} проверить.txt` });
    await reviewRow.getByRole('button', { name: 'Исправить' }).click();
    await expect(page.locator('#meeting-detail')).toContainText('Нужно проверить 2');
    await page.locator('[data-edit-meeting]').click();
    const meetingForm = page.locator('#meeting-edit-form');
    await meetingForm.locator('[name="protocolNumber"]').fill('2');
    await meetingForm.locator('button[type="submit"]').click();
    await expect(page.locator('#meeting-modal')).toBeHidden();
    await expect(page.locator('#meeting-detail')).toContainText('Нужно проверить 1');

    const agenda = page.locator('[data-agenda-item]').filter({ hasText: 'О подготовке годового отчёта' });
    await agenda.getByRole('button', { name: 'Исправить' }).click();
    const agendaForm = page.locator('#agenda-item-form');
    await expect(agendaForm).toContainText('Нужно сопоставить ответственного');
    await agendaForm.locator('[name="responsibleRaw"]').fill('Сидоров Пётр Петрович');
    await agendaForm.locator('[name="dueDate"]').fill(`${year}-10-25`);
    await agendaForm.locator('button[type="submit"]').click();
    await expect(page.locator('#meeting-modal')).toBeHidden();
    await expect(page.locator('#meeting-detail')).not.toContainText('Нужно проверить');
    await expect(page.locator('#meeting-detail')).toContainText('Сидоров Пётр Петрович');
    await expect(page.locator('#meeting-detail')).toContainText('25 октября');
    await expect.poll(() => annualSummary(page, year), {
      timeout: 20_000,
      intervals: [500, 1000]
    }).toMatchObject({ total: 2, ready: 2, needs_review: 0, failed: 0 });
    await expect(page.locator('#protocol-import-summary')).toContainText('2 готово', { timeout: 5_000 });
    await expect(page.locator('#protocol-import-summary')).toContainText('0 проверить');

    await page.reload();
    await page.waitForFunction(() => document.querySelector('[data-view="meetings"]'), null, { timeout: 12_000 });
    await navigationButton(page).click();
    await expect(page.locator('#meeting-year-filter')).toHaveValue(String(year));
    await expect(page.locator('#protocol-import-summary')).toContainText('2 готово', { timeout: 12_000 });
    const uploadAfterReload = page.locator('#protocol-import-input');
    await uploadAfterReload.setInputFiles([readyPath, reviewPath]);
    await expect(page.locator('[data-protocol-import-item]')).toHaveCount(2, { timeout: 15_000 });
    const api = await page.request.get(`/api/protocol-imports?year=${year}`);
    expect(api.ok()).toBeTruthy();
    const result = await api.json();
    expect(result.summary).toMatchObject({ total: 2, ready: 2, needs_review: 0, failed: 0 });
    expect(result.items.find((item) => item.protocol_number === '2')?.meeting_date).toBe(`${year}-09-06`);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('Протоколы: убрать неотправленный файл, архивировать и восстановить без потери исправлений и дублей', async ({ page }, testInfo) => {
  test.setTimeout(120_000);
  const year = testInfo.project.name === 'mobile' ? 2056 : 2055;
  const original = Buffer.from(protocolText(year, '91'));
  const savedFile = { name: `Архив ${year}.txt`, mimeType: 'text/plain', buffer: original };
  const failedName = `Неотправленный ${year}.txt`;
  const uploadFailure = async (route) => {
    const request = route.request();
    if (request.method() === 'POST' && decodeURIComponent(request.headers()['x-file-name'] || '') === failedName) {
      await route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: { message: 'Ошибка передачи файла' } }) });
    } else await route.continue();
  };
  await page.route('**/api/documents', uploadFailure);
  await page.goto('/');
  await expect(navigationButton(page)).toBeVisible();
  await navigationButton(page).click();
  await page.locator('#meeting-year-filter').fill(String(year));
  await page.locator('#meeting-year-filter').blur();
  await page.locator('#protocol-import-input').setInputFiles([
    savedFile,
    { name: failedName, mimeType: 'text/plain', buffer: Buffer.from(protocolText(year, '92')) }
  ]);
  const failed = page.locator('[data-protocol-import-item]').filter({ hasText: failedName });
  await expect(failed).toContainText('Ошибка передачи файла');
  await expect.poll(() => annualSummary(page, year), { timeout: 60_000 }).toMatchObject({ total: 1, ready: 1 });
  await page.unroute('**/api/documents', uploadFailure);
  await failed.getByRole('button', { name: 'Убрать из списка', exact: true }).click();
  await expect(page.locator('[data-protocol-import-item]')).toHaveCount(1);
  const record = (await (await page.request.get(`/api/protocol-imports?year=${year}`)).json()).items[0];
  const correction = await page.request.patch(`/api/meetings/${record.meeting_id}`, { data: { protocolNumber: '190' } });
  expect(correction.ok()).toBeTruthy();
  const saved = page.locator('[data-protocol-import-item]').filter({ hasText: savedFile.name });
  page.once('dialog', (dialog) => dialog.dismiss());
  await saved.getByRole('button', { name: 'В архив', exact: true }).click();
  await expect(saved).toBeVisible();
  page.once('dialog', (dialog) => dialog.accept());
  await saved.getByRole('button', { name: 'В архив', exact: true }).click();
  await expect(page.locator('[data-protocol-import-item]')).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Архив (1)', exact: true })).toBeVisible();
  await page.locator('#protocol-import-input').setInputFiles(savedFile);
  await expect(page.locator('#protocol-import-summary')).toContainText('Файл уже сохранён в архиве');
  await expect(page.locator('[data-protocol-import-item]')).toHaveCount(0);
  await page.getByRole('button', { name: 'Архив (1)', exact: true }).click();
  await expect(saved).toContainText('В архиве');
  await expect(saved.getByRole('button', { name: 'Повторить распознавание' })).toHaveCount(0);
  await expect(page.getByRole('button', { name: 'Повторить выбранные' })).toHaveCount(0);
  const archivedList = await (await page.request.get(`/api/protocol-imports?year=${year}`)).json();
  expect(archivedList.items).toHaveLength(1);
  expect(archivedList.items[0]).toMatchObject({ document_id: record.document_id, version_id: record.version_id, sha256: record.sha256, lifecycle_status: 'archived' });
  await expect(saved.locator('[data-open-import-meeting]')).toHaveCount(0);
  await expect(page.locator(`[data-meeting-id="${record.meeting_id}"]`)).toHaveCount(0);
  const active = async () => (await (await page.request.get(`/api/meetings?year=${year}`)).json()).items;
  expect((await active()).some(m => m.id === record.meeting_id)).toBe(false);
  expect((await page.request.get(`/api/meetings/${record.meeting_id}`)).status()).toBe(409);
  const bytes = await (await page.request.get(record.original_url)).body();
  expect(bytes.equals(original)).toBeTruthy();
  await saved.getByRole('button', { name: 'Восстановить', exact: true }).click();
  await expect(page.locator('[data-protocol-import-item]')).toHaveCount(0);
  await page.getByRole('button', { name: 'К загрузкам', exact: true }).click();
  await expect(saved).toBeVisible();
  const restored = await (await page.request.get(`/api/meetings/${record.meeting_id}`)).json();
  expect(restored.protocol_number).toBe('190');
  expect((await active()).some(m => m.id === record.meeting_id)).toBe(true);
  expect(restored.agenda).toHaveLength(1);
  expect(restored.agenda[0].decision_text).toContain('Принять информацию к сведению');
  await expect.poll(() => page.locator('#protocol-import-summary').evaluate((element) => element.scrollWidth <= element.clientWidth + 1)).toBeTruthy();
});

test('Пропуск решения открывает нужный вопрос, подстановка и сохранение раздельны', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const year = mobile ? 2044 : 2043;
  const name = 'Обсуждение-' + year + '.txt';
  const text = [
    'ПРОТОКОЛ заседания кафедры № 395 от 15.09.' + year, 'Время заседания 14:30', 'ПОВЕСТКА ДНЯ',
    '1. О проведении практики', 'Слушали: Доклад по итогам практики.',
    'Обсудили: Иванов предложил провести инструктаж перед практикой.',
    '2. О публикациях', 'Слушали: Доклад автора.', 'Решили: Рекомендовать статью к публикации.'
  ].join('\n');
  await page.goto('/');
  await navigationButton(page).click();
  const input = page.locator('#meeting-year-filter');
  await input.fill(String(year));
  await input.blur();
  await expect(page.locator('#protocol-import-summary')).toContainText(year + ' год');
  await page.locator('#protocol-import-input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
  await expect.poll(() => annualSummary(page, year), { timeout: 25_000 }).toMatchObject({ needs_review: 1 });
  const nav = mobile ? '.mobile-tab' : '#navigation .nav-item';
  await page.locator(nav + '[data-view="review"]').click();
  const card = page.locator('.review-card').filter({ hasText: name });
  await expect(card.locator('input[type=date]')).toHaveCount(0);
  await card.getByRole('button', { name: 'Подобрать решение' }).click();
  const form = page.locator('#agenda-item-form');
  const slot = form.locator('[data-agenda-hint=decisionText]');
  const decision = form.locator('[name=decisionText]');
  await expect(form.locator('[name=title]')).toHaveValue('О проведении практики');
  await expect(slot).toContainText('Проект по обсуждению');
  await expect(slot).not.toContainText(/14:30|публикации/u);
  await expect(decision).toHaveValue('');
  await slot.locator('summary').click();
  await expect(slot.locator('blockquote')).toContainText('Иванов предложил');
  await expect.poll(() => form.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await slot.locator('[data-insert-hint]').press('Enter');
  await expect(decision).toHaveValue('Провести инструктаж перед практикой.');
  await expect(page.locator('#meeting-detail [data-review-hint]')).toHaveCount(1);
  await decision.fill('Провести вводный инструктаж перед практикой.');
  await form.locator('[type=submit]').click();
  await expect(page.locator('#meeting-modal')).toBeHidden();
  await expect(page.locator('#meeting-detail')).toContainText('Провести вводный инструктаж');
  await expect(page.locator('#meeting-detail')).toContainText('Рекомендовать статью к публикации.');
  await expect.poll(() => annualSummary(page, year)).toMatchObject({ ready: 1, needs_review: 0 });
});

test('Протоколы: из замечания к сроку и ФИО, без автоматического утверждения решения', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const year = mobile ? 2062 : 2061;
  const surname = mobile ? 'Озёрная' : 'Ледяная';
  const fullName = surname + ' Анна Павловна';
  const rawName = surname + ' А.П.';
  expect((await page.request.post('/api/people', { data: { displayName: fullName } })).ok()).toBeTruthy();
  const decision = 'Изучить приказ от 10.09.' + year + ' и подготовить отчёт до 20 октября ' + year + ' года.';
  const text = [
    'ПРОТОКОЛ заседания кафедры № 406 от 15.09.' + year,
    'ПОВЕСТКА ДНЯ', '1. О практике', 'Слушали: Доклад.', 'Решили: Одобрить программу практики.',
    '2. Об отчёте', 'Слушали: О выполнении приказа.', 'Решили: ' + decision, 'Ответственная: ' + rawName,
    '3. О плане', 'Слушали: Доклад.', 'Решили: Уточнить план.', 'Ответственный: Учебный отдел'
  ].join('\n');
  await page.goto('/');
  await navigationButton(page).click();
  await page.locator('#meeting-year-filter').fill(String(year));
  await page.locator('#meeting-year-filter').blur();
  await expect(page.locator('#protocol-import-summary')).toContainText(year + ' год');
  await page.locator('#protocol-import-input').setInputFiles({
    name: 'Срок-' + year + '.txt', mimeType: 'text/plain', buffer: Buffer.from(text)
  });
  await expect.poll(() => annualSummary(page, year), { timeout: 25_000 }).toMatchObject({ needs_review: 1 });
  await page.locator('[data-open-import-meeting]').click();
  const summary = page.locator('.meeting-review-summary');
  await expect(summary).toContainText('Нужно проверить 3');
  const firstQuestion = page.locator('[data-extract-item]').first();
  await firstQuestion.check();
  await summary.getByRole('button', { name: 'Уточнить срок · №2' }).click();
  const form = page.locator('#agenda-item-form');
  const due = form.locator('[name=dueDate]');
  const owner = form.locator('[name=responsibleRaw]');
  await expect(due).toBeFocused();
  await expect(due).toHaveValue('');
  await expect(owner).toHaveValue(rawName);
  await expect(form.locator('[name=title]')).toHaveValue('Об отчёте');
  await expect.poll(() => form.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.screenshot({ path: info.outputPath('decision-hints.png') });
  await form.getByRole('button', { name: /Вставить срок из решения · до 20 октября/ }).press('Enter');
  await expect(due).toHaveValue(year + '-10-20');
  await form.getByRole('button', { name: 'Отмена' }).click();
  await expect(firstQuestion).toBeChecked();
  await summary.getByRole('button', { name: 'Уточнить ответственного · №2' }).click();
  await expect(owner).toBeFocused();
  await expect(due).toHaveValue('');
  await form.getByRole('button', { name: 'Из справочника · ' + fullName }).click();
  await expect(owner).toHaveValue(fullName);
  await form.getByRole('button', { name: /Вставить срок из решения/ }).click();
  await expect(summary).toContainText('Нужно проверить 3');
  const [response] = await Promise.all([
    page.waitForResponse(r => r.request().method() === 'PATCH' && r.url().includes('/agenda/')),
    form.locator('[type=submit]').click()
  ]);
  expect(response.ok()).toBeTruthy();
  const saved = await response.json();
  expect(saved.agenda[1].decision).toMatchObject({
    responsible_raw: fullName, due_date: year + '-10-20', status: 'proposed'
  });
  expect(saved.agenda[0].decision.due_date).toBeNull();
  expect(saved.agenda[1].decision.text).toContain(rawName);
  await expect(summary).toContainText('Нужно проверить 1');
  await summary.getByRole('button', { name: 'Уточнить ответственного · №3' }).click();
  await expect(owner).toHaveValue('Учебный отдел');
  await expect(form.getByRole('button', { name: /Из справочника/ })).toHaveCount(0);
  await form.getByRole('button', { name: 'Оставить как в протоколе' }).click();
  await expect(summary).toContainText('Нужно проверить 1');
  await form.locator('[type=submit]').click();
  await expect(summary).toHaveCount(0);
  await expect.poll(() => annualSummary(page, year)).toMatchObject({ ready: 1, needs_review: 0 });
  await expect(firstQuestion).toBeChecked();
});
