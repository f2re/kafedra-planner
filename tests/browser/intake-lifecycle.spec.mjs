import { test, expect } from '@playwright/test';

async function view(page, name) {
  const nav = page.viewportSize().width <= 720 ? '.mobile-tab' : '#navigation .nav-item';
  await page.locator(`${nav}[data-view="${name}"]`).click();
  await expect(page.locator(`[data-view-panel="${name}"]`)).toBeVisible();
}

async function confirm(page, action, title) {
  const form = page.locator(`#lifecycle-${action}-form`);
  await expect(form).toContainText(title);
  await form.locator('button[type=submit]').click();
  await expect(form).toBeHidden();
}

async function fits(locator) {
  await expect.poll(() => locator.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
}

test('Из списка и карточки в корзину и обратно без подмены файла или плана', async ({ page }, info) => {
  const label = `Уточнение ${info.project.name} ${Date.now()}`;
  const ids = [];
  for (const content of ['Подготовить акт', 'Принять отчёт']) {
    const result = await page.request.post('/api/documents', {
      headers: { 'content-type': 'text/plain', 'x-file-name': encodeURIComponent(label + '.txt') },
      data: content + label
    });
    expect(result.ok()).toBeTruthy();
    ids.push((await result.json()).documentId);
  }
  await page.goto('/');
  await view(page, 'documents');
  await page.locator('#document-lifecycle-toolbar input').fill(label);
  const table = page.locator('#documents-table');
  const row = id => table.locator(`tr[data-document-id="${id}"]`);
  await expect(row(ids[1])).toBeVisible();
  await fits(table);
  await row(ids[0]).locator('.document-open').click();
  await page.locator(`#ux-inspector-actions [data-lifecycle-document-delete="${ids[0]}"]`).click();
  await confirm(page, 'delete', label);
  await expect(row(ids[0]).locator('[data-lifecycle-document-restore]')).toBeVisible();
  await expect(row(ids[1])).toHaveCount(0);
  await expect(row(ids[0]).locator('[data-lifecycle-document-edit]')).toHaveCount(0);
  await row(ids[0]).locator('[data-lifecycle-document-restore]').click();
  await expect(row(ids[0]).locator('[data-lifecycle-document-edit]')).toBeVisible();
  await expect(row(ids[1])).toBeVisible();

  const plan = await page.request.post('/api/plans', { data: {
    title: label, planKind: 'department', periodKind: 'calendar', yearStart: 2027
  } });
  expect(plan.ok()).toBeTruthy();
  const { id } = await plan.json();
  await view(page, 'plans');
  await page.locator(`[data-lifecycle-list-plan-delete="${id}"]`).click();
  await confirm(page, 'delete', label);
  await expect(page.locator('#plans-lifecycle-status')).toHaveValue('deleted');
  await page.locator(`[data-plan-id="${id}"].plan-card`).click();
  await expect(page.locator(`[data-lifecycle-plan-restore="${id}"]`)).toBeVisible();
  await expect(page.locator('#plan-detail [data-manual-add-item]')).toHaveCount(0);
  await page.locator(`[data-lifecycle-plan-restore="${id}"]`).click();
  await expect(page.locator('#plans-lifecycle-status')).toHaveValue('active');
  await expect(page.locator(`[data-lifecycle-list-plan-delete="${id}"]`)).toBeVisible();
});

test('Распоряжение сохраняет оригинал в архиве и корзине, повторная загрузка открывает восстановление', async ({ page }, info) => {
  const number = 'Л-' + Date.now();
  const title = `Сроки представления отчётов ${info.project.name} ${number}`;
  const text = `РАСПОРЯЖЕНИЕ № ${number}\nРАСПОРЯЖАЮСЬ:\n1. Подготовить отчёт по практике.`;
  const data = await page.request.post('/api/directive-archive', {
    headers: {
      'content-type': 'text/plain', 'x-file-name': 'order.txt',
      'x-directive-number': encodeURIComponent(number), 'x-directive-date': '2027-09-11',
      'x-directive-title': encodeURIComponent(title)
    },
    data: text
  });
  expect(data.ok()).toBeTruthy();
  const { item } = await data.json();
  const { id } = item;
  await page.goto('/');
  await view(page, 'directive-archive');
  await page.locator(`[data-lifecycle-list-directive-archive="${id}"]`).click();
  await confirm(page, 'archive', title);
  const detail = page.locator('#directive-detail');
  await expect(detail.locator('h2')).toHaveText(title);
  await expect(detail.locator('[data-directive-edit]')).toHaveCount(0);
  await expect(detail.locator('[data-analyze-points]')).toHaveCount(0);
  await detail.locator(`[data-lifecycle-directive-delete="${id}"]`).click();
  await confirm(page, 'delete', title);
  await expect(page.locator('[data-directive-status=deleted]')).toHaveAttribute('aria-pressed', 'true');
  await page.locator('[data-directive-status=active]').click();
  await expect(page.locator(`.directive-row[data-directive-id="${id}"]`)).toHaveCount(0);
  await page.locator('#directive-add').click();
  const form = page.locator('#directive-create-form');
  await expect(form.locator('[data-directive-upload-limit]')).toContainText('МБ');
  await form.locator('[name=file]').setInputFiles({ name: 'copy.txt', mimeType: 'text/plain', buffer: Buffer.from(text) });
  await form.locator('[data-directive-manual] summary').click();
  await form.locator('[name=number]').fill(number);
  await form.locator('[name=issuedAt]').fill('2027-09-11');
  await form.locator('[name=title]').fill(title);
  await page.locator('[form=directive-create-form]').click();
  await expect(page.locator('[data-directive-status=deleted]')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.locator('h2')).toHaveText(title);
  await fits(detail);
  await detail.locator(`[data-lifecycle-directive-restore="${id}"]`).click();
  await expect(page.locator('[data-directive-status=active]')).toHaveAttribute('aria-pressed', 'true');
  await expect(detail.locator('[data-directive-edit]')).toBeVisible();
  await expect(page.locator(`.directive-row[data-directive-id="${id}"]`)).toHaveCount(1);
  const actual = await page.request.get(item.source_content_url);
  expect(await actual.text()).toBe(text);
});

test('Импорт протокола можно удалить и вернуть вместе с заседанием', async ({ page }, info) => {
  const year = info.project.name === 'mobile' ? 2047 : 2046;
  const name = `Протокол ${year}.txt`;
  const text = `ПРОТОКОЛ ЗАСЕДАНИЯ КАФЕДРЫ № 41
от 2 сентября ${year} года

ПОВЕСТКА ДНЯ
1. О начале учебного года.
СЛУШАЛИ: Доклад заведующего кафедрой.
РЕШИЛИ: Принять информацию к сведению.`;
  await page.goto('/');
  await view(page, 'meetings');
  await page.locator('#meeting-year-filter').fill(String(year));
  await page.locator('#meeting-year-filter').blur();
  await page.locator('#protocol-import-input').setInputFiles({ name, mimeType: 'text/plain', buffer: Buffer.from(text) });
  const row = page.locator('[data-protocol-import-item]').filter({ hasText: name });
  await expect(row.locator('[data-open-import-meeting]')).toBeVisible({ timeout: 30_000 });
  const meeting = await row.locator('[data-open-import-meeting]').getAttribute('data-open-import-meeting');
  page.once('dialog', dialog => dialog.accept());
  await row.locator('[data-protocol-delete]').click();
  await expect(row).toHaveCount(0);
  await page.locator('[data-protocol-trash-view]').click();
  await expect(row).toContainText('В корзине');
  await expect(row.locator('[data-open-import-meeting],[data-reprocess-document]')).toHaveCount(0);
  await row.locator('[data-protocol-cleanup]').click();
  await expect(row).toHaveCount(0);
  await page.locator('[data-protocol-trash-view]').click();
  await expect(row.locator('[data-open-import-meeting]')).toHaveAttribute('data-open-import-meeting', meeting);
});

test('Частичный приём сохраняет результаты, повторяет только ошибку и открывает точное дело', async ({ page }, info) => {
  const number = info.project.name === 'mobile' ? '903-м' : '904-д';
  await page.goto('/');
  await view(page, 'documents');
  let requests = 0;
  await page.route('**/api/documents', async route => {
    if (route.request().method() === 'POST' && ++requests === 2) return route.abort();
    await route.continue();
  });
  const file = value => ({
    name: value + '.txt', mimeType: 'text/plain',
    buffer: Buffer.from('РАСПОРЯЖЕНИЕ № ' + value + ' от 11.09.2027\nО работе учебной части\nРАСПОРЯЖАЮСЬ:\n1. Подготовить отчёт по заданиям до 25.10.2027.')
  });
  await page.locator('#file-input').setInputFiles([file(number), file(number + 'а')]);
  const panel = page.locator('[data-upload-results]');
  await expect(panel).toContainText('Загрузка не подтверждена');
  await panel.getByText('Повторить').click();
  await expect(panel.getByRole('button', { name: /Открыть|Проверить/u })).toHaveCount(2);
  expect(requests).toBe(3);
  await page.reload();
  await view(page, 'documents');
  const row = panel.locator('div').filter({ hasText: number + 'а.txt' });
  await expect(row).toContainText(/Готово|Нужна проверка/u, { timeout: 25_000 });
  await row.getByRole('button').click();
  await expect(page.locator('#directive-detail .directive-detail-head .directive-eyebrow')).toContainText(number + 'а');
});

test('Проверка загруженного документа переводит фокус на его вопрос', async ({ page }) => {
  const items = ['другой', 'нужный'].map(id => ({
    id, document_id: id, title: 'Проверить ' + id, issue_code: 'text_missing'
  }));
  await page.route('**/api/review?status=open', route => route.fulfill({ json: { items } }));
  await page.goto('/');
  await page.waitForFunction(() => typeof window.kafedraOpenUploadResult === 'function');
  await page.evaluate(() => window.kafedraOpenUploadResult({ id: 'нужный', processing_status: 'needs_review' }));
  await expect(page.locator('[data-review-document="нужный"]')).toBeFocused();
});
