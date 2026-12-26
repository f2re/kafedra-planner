import { test, expect } from '@playwright/test';
import { navigateCalendarToDate } from './calendar-fixture-navigation.mjs';

test('Архив распоряжений: загрузка, материал, поиск и календарь', async ({ page }, testInfo) => {
  const mobile = testInfo.project.name.includes('mobile');
  const suffix = mobile ? 'моб' : 'деск';
  const number = `DA-${suffix}-25`;
  const title = `Проверка архива распоряжений ${suffix}`;
  const materialTitle = `Итоговый отчёт архива ${suffix}`;

  await page.goto('/');
  const archiveTab = mobile
    ? page.locator('.mobile-tab[data-view="directive-archive"]')
    : page.locator('#navigation .nav-item[data-view="directive-archive"]');
  await expect(archiveTab).toBeVisible();
  await archiveTab.click();
  await expect(page.locator('[data-view-panel="directive-archive"]')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Распоряжения и отчётные материалы' })).toBeVisible();

  await page.getByRole('button', { name: 'Добавить распоряжение' }).click();
  const createForm = page.locator('#directive-create-form');
  await expect(createForm).toBeVisible();
  await createForm.locator('input[name="file"]').setInputFiles({
    name: `directive-${suffix}.txt`, mimeType: 'text/plain',
    buffer: Buffer.from(`Распоряжение № ${number}\n${title}\nПредставить итоговый отчёт.`, 'utf8')
  });
  await createForm.locator('[data-directive-manual] summary').click();
  await createForm.locator('input[name="number"]').fill(number);
  await createForm.locator('input[name="issuedAt"]').fill('2026-08-25');
  await createForm.locator('input[name="title"]').fill(title);
  await createForm.locator('select[name="direction"]').selectOption('organizational');
  await createForm.locator('textarea[name="summary"]').fill('Проверка полного вертикального сценария хранения распоряжения.');
  await page.getByRole('button', { name: 'Сохранить распоряжение' }).click();

  const row = page.locator('[data-directive-id]').filter({ hasText: number }).first();
  await expect(row).toBeVisible();
  await expect(row).toContainText(title);
  await expect(page.locator('#directive-detail')).toContainText(number);
  await expect(page.locator('#directive-detail')).toContainText('Отчётных материалов пока нет');

  await page.getByRole('button', { name: 'Добавить материал' }).click();
  const materialForm = page.locator('#directive-material-form');
  await expect(materialForm).toBeVisible();
  await materialForm.locator('input[name="file"]').setInputFiles({
    name: `report-${suffix}.txt`, mimeType: 'text/plain',
    buffer: Buffer.from(`Итоговый отчёт для ${number}. Результаты выполнены полностью.`, 'utf8')
  });
  await materialForm.locator('select[name="kind"]').selectOption('report');
  await materialForm.locator('input[name="materialDate"]').fill('2026-08-25');
  await materialForm.locator('input[name="title"]').fill(materialTitle);
  await materialForm.locator('textarea[name="note"]').fill('Подтверждающий отчётный материал.');
  await page.getByRole('button', { name: 'Прикрепить материал' }).click();

  await expect(page.locator('#directive-detail')).toContainText(materialTitle);
  await expect(page.locator('#directive-detail')).toContainText('Отчёт');
  await expect(row).toContainText('1 мат.');

  await page.locator('#directive-q').fill(materialTitle);
  await expect(row).toBeVisible();
  await page.locator('#directive-report').selectOption('with');
  await expect(row).toBeVisible();

  await page.locator('[data-directive-mode="calendar"]').click();
  await navigateCalendarToDate(page, '2026-08-25', {
    title: '.directive-calendar-head h3',
    previous: '[data-directive-month="prev"]',
    next: '[data-directive-month="next"]'
  });
  const calendarEntry = page.locator('.directive-calendar-entry').filter({ hasText: number }).first();
  await expect(calendarEntry).toBeVisible();
  await calendarEntry.click();
  await expect(page.locator('#directive-detail')).toContainText(materialTitle);

  const archive = await page.request.get(`/api/directive-archive?q=${encodeURIComponent(number)}&limit=10`);
  expect(archive.ok()).toBeTruthy();
  const archiveJson = await archive.json();
  const item = archiveJson.items.find((candidate) => candidate.document_number === number);
  expect(item).toBeTruthy();

  const detail = await page.request.get(`/api/directive-archive/${encodeURIComponent(item.id)}`);
  expect(detail.ok()).toBeTruthy();
  const detailJson = await detail.json();
  expect(detailJson.item.material_count).toBe(1);
  expect(detailJson.item.materials[0].title).toBe(materialTitle);

  const original = await page.request.get(detailJson.item.source_content_url);
  expect(original.ok()).toBeTruthy();

  const calendar = await page.request.get('/api/calendar?from=2026-08-25&to=2026-08-25&limit=1000');
  expect(calendar.ok()).toBeTruthy();
  const calendarJson = await calendar.json();
  expect(calendarJson.items.some((candidate) => candidate.source_kind === 'directive' && candidate.source_id === item.id)).toBe(true);
});

test('Распоряжение открывается один раз, каждый пункт получает подсказку, скрытие обратимо', async ({ page }, testInfo) => {
  const mobile = testInfo.project.name === 'mobile';
  const number = mobile ? '73-моб' : '72-комп';
  const text = `РАСПОРЯЖЕНИЕ № ${number}\nРАСПОРЯЖАЮСЬ:\n1. Подготовить отчёт по практике в течение 7 дней.\n2. Организовать ремонт общежития.`;
  const detail = page.locator('#directive-detail');
  const active = detail.locator('[data-active-points] [data-point-id]');
  const hidden = detail.locator('[data-hidden-points]');
  const first = active.filter({ hasText: 'по практике' });
  const second = active.filter({ hasText: 'ремонт общежития' });
  await page.goto('/');
  const nav = mobile ? '.mobile-tab' : '#navigation .nav-item';
  await page.locator(`${nav}[data-view="directive-archive"]`).click();
  async function upload(name, contents = text, documentNumber = number) {
    await page.locator('#directive-add').click();
    const form = page.locator('#directive-create-form');
    await form.locator('[name=file]').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(contents) });
    await form.locator('[data-directive-manual] summary').click();
    await form.locator('[name=number]').fill(documentNumber);
    await form.locator('[name=issuedAt]').fill('2027-02-01');
    await form.locator('[name=title]').fill('Рабочие вопросы ' + documentNumber);
    await page.locator('[form=directive-create-form]').click();
  }
  await upload('распоряжение.txt');
  await expect(detail.locator('h2')).toContainText(number);
  await expect(active).toHaveCount(2);
  const pointId = await first.getAttribute('data-point-id');
  const called = [];
  page.on('request', request => {
    if (request.url().endsWith('/suggest')) called.push(request.url().split('/').at(-2));
  });
  await detail.locator('[data-analyze-points]').click();
  await expect(detail.locator('[data-analysis-status]')).toContainText('Обработано 2 из 2');
  expect(called).toEqual([pointId, await second.getAttribute('data-point-id')]);
  await expect(first.locator('[data-point-suggestion]')).toContainText('февраля');
  await expect(second.locator('[data-point-suggestion]')).not.toBeEmpty();
  await first.locator('[data-point-action=apply]').click();
  await expect(first.locator('[data-point-feedback]')).toHaveText('Сохранено');
  const dates = async () => (await (await page.request.get('/api/calendar?to=2027-02-28')).json()).items
    .filter(item => item.source_id === pointId).map(item => item.starts_at);
  expect(await dates()).toEqual(['2027-02-08']);
  await first.getByRole('button', { name: 'Это не для нас' }).click();
  await expect(active).toHaveCount(1);
  expect(await dates()).toEqual([]);
  await second.getByRole('button', { name: 'Неважно' }).click();
  await expect(hidden.locator('summary')).toContainText('Скрытые (2)');
  await upload('другое имя.txt');
  await expect(page.locator('#directive-notice')).toContainText('уже есть');
  await expect(page.locator('.directive-row').filter({ hasText: number })).toHaveCount(1);
  await expect(active).toHaveCount(0);
  await hidden.locator('summary').click();
  await hidden.locator('[data-point-id]').filter({ hasText: 'по практике' }).getByText('Вернуть').click();
  await expect(first).toBeVisible();
  expect(await dates()).toEqual(['2027-02-08']);
  await first.getByText('Изменить пункт').click();
  await first.getByLabel('Текст пункта').fill('Подготовить сводный отчёт по практике');
  await first.locator('input[name=dueDate]').fill('2027-02-10');
  await first.getByText('Сохранить пункт').click();
  await expect(first.locator('[data-point-feedback]')).toHaveText('Сохранено');
  await expect(first).toContainText('сводный отчёт по практике');
  expect(await dates()).toEqual(['2027-02-10']);
  expect(await detail.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(2);
  await upload('изменённое.txt', text + '\n3. Провести заседание.');
  await expect(page.locator('#directive-create-form [role=alert]')).not.toBeEmpty();
  await expect(page.locator('#directive-create-form [name=number]')).toHaveValue(number);
  await page.locator('#directive-modal footer [data-directive-modal-close]').click();
  await page.locator(`${nav}[data-view="review"]`).click();
  await page.locator(`[data-review-directive][data-point="${pointId}"][data-analyze]`).click();
  await expect(detail.locator('[data-analysis-status]')).toContainText('Обработано 1 из 1');
  expect(called.at(-1)).toBe(pointId);

  const nextNumber = number + '-2';
  await upload('следующее.txt', 'РАСПОРЯЖЕНИЕ № ' + nextNumber +
    '\nРАСПОРЯЖАЮСЬ:\n1. Организовать ремонт общежития в течение 5 дней.', nextNumber);
  await expect(detail.locator('h2')).toContainText(nextNumber);
  await expect(second).toBeVisible();
  await detail.locator('[data-analyze-points]').click();
  const offer = second.locator('[data-point-suggestion]');
  await expect(offer).toContainText('Неважно');
  await offer.getByText('Применить срок').click();
  await expect(second.locator('[data-point-feedback]')).toHaveText('Сохранено');
  await expect(offer).toContainText('Неважно');
  await expect(hidden).toBeHidden();
  await expect(second).toBeVisible();
});

test('Автоматический приём из архива открывает именно созданное распоряжение', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const number = mobile ? '701-м' : '702-д';
  const nav = mobile ? '.mobile-tab' : '#navigation .nav-item';
  await page.goto('/');
  await page.locator(nav + '[data-view="directive-archive"]').click();
  await page.locator('#directive-add').click();
  const form = page.locator('#directive-create-form');
  await expect(form.locator('input[name=number]')).toBeHidden();
  await form.locator('[name=file]').setInputFiles({
    name: 'поручение-' + number + '.txt', mimeType: 'text/plain',
    buffer: Buffer.from('РАСПОРЯЖЕНИЕ № ' + number + ' от 08.09.2027\nО работе кафедры\nРАСПОРЯЖАЮСЬ:\nДовести приказ от 01.09.2027 до преподавателей до 12.09.2027.')
  });
  await page.locator('[form=directive-create-form]').click();
  await expect(page.locator('#directive-detail .directive-detail-head .directive-eyebrow')).toContainText(number, { timeout: 25_000 });
  await expect(page.locator('[data-active-points] [data-point-id]')).toContainText('Довести приказ');
});
