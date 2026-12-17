import { test, expect } from '@playwright/test';

test('Распознанный текст можно сверить, исправить и восстановить, исходник остаётся прежним', async ({ page }, info) => {
  const name = `scan-${info.project.name}.txt`;
  const raw = `Ведомость ${info.project.name}\nПрoверить отчёт кaфедры.\nСоставить список.\n`;
  const uploaded = await page.request.post('/api/documents', {
    headers: { 'content-type': 'text/plain', 'x-file-name': name }, data: raw
  });
  expect(uploaded.ok()).toBeTruthy();
  const { documentId } = await uploaded.json();
  const path = `/api/documents/${documentId}`;
  await expect.poll(async () => (await (await page.request.get(path)).json()).processing_status)
    .toMatch(/processed|needs_review/u);
  async function inspect() {
    await page.goto('/');
    const nav = info.project.name === 'mobile' ? '.mobile-tab' : '#navigation .nav-item';
    await page.locator(`${nav}[data-view="documents"]`).click();
    await page.locator('.document-title').filter({ hasText: name.slice(0, -4) }).first().click();
    await page.locator(`#ux-inspector [data-correct-ocr="${documentId}"]`).click();
  }
  await inspect();
  const dialog = page.locator('#ocr-editor');
  const suspicious = dialog.locator('[data-ocr-line="2"]');
  const manual = dialog.locator('[data-ocr-line="3"]');
  await expect(suspicious.locator('mark')).toHaveCount(2);
  await expect(suspicious.locator('.ocr-proposal')).toContainText('Проверить отчёт кафедры.');
  await suspicious.getByText('Принять').click();
  await expect(suspicious).toContainText('Исправлено');
  await dialog.locator('select').selectOption('all');
  await manual.getByText('Изменить').click();
  await manual.locator('textarea').fill('Составить список группы.');
  await manual.getByText('Отмена').click();
  await expect(manual.locator('.ocr-text')).toHaveText('Составить список.');
  await manual.getByText('Изменить').click();
  await manual.locator('textarea').fill('Составить список группы.');
  await manual.getByText('Сохранить').click();
  await expect(manual.locator('.ocr-text').first()).toHaveText('Составить список группы.');
  await expect(dialog.locator('[data-history] li')).toHaveCount(2);
  expect(await dialog.evaluate(el => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1);
  await dialog.getByText('Закрыть', { exact: true }).click();
  await inspect();
  await expect(manual.locator('.ocr-text').first()).toHaveText('Составить список группы.');
  await suspicious.getByText('Вернуть исходное').click();
  await expect(suspicious.locator('.ocr-text').first()).toHaveText('Прoверить отчёт кaфедры.');
  await expect(dialog.locator('[data-history] li')).toHaveCount(3);
  await dialog.getByText('Закрыть', { exact: true }).click();
  await expect(page.locator('#ux-inspector')).toBeVisible();
  expect(await (await page.request.get(path + '/content?variant=original')).text()).toBe(raw);
});
