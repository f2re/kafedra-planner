import { test, expect } from '@playwright/test';

test('Ручная правка сохраняется после поздней подсказки, обновления и пакетного применения', async ({ page }, testInfo) => {
  const nav = testInfo.project.name === 'mobile' ? '.mobile-tab' : '.nav-item';
  const applied = [];
  let release;
  const waitForEdit = new Promise(resolve => { release = resolve; });
  const items = ['manual', 'automatic', 'retry'].map(id => ({
    id, repairField: 'protocolNumber', title: 'Номер протокола', document_id: 'source', issue_code: 'protocol_number_missing'
  }));
  await page.route('**/api/review?status=open', route => route.fulfill({ json: { items } }));
  await page.route('**/api/assistant/review-repair', async route => {
    const { reviewItemId } = route.request().postDataJSON();
    if (reviewItemId === 'manual') await waitForEdit;
    await route.fulfill({ json: { ok: true, extracted: { value: '7', sourceQuote: '№ 7' } } });
  });
  await page.route('**/api/review/*/resolve', route => {
    const id = route.request().url().split('/').at(-2);
    applied.push(id);
    if (id === 'retry' && applied.length === 2) {
      return route.fulfill({ status: 409, json: { error: { message: 'Не удалось сохранить' } } });
    }
    items.splice(items.findIndex(item => item.id === id), 1);
    return route.fulfill({ json: { ok: true } });
  });
  await page.goto('/');
  const review = page.locator(`${nav}[data-view="review"]`);
  await review.click();
  const input = page.locator('#review-input-manual');
  await input.fill('23');
  release();
  await expect(page.locator('#review-quote-manual')).toContainText('Вариант ИИ');
  await expect(page.locator('#review-quote-manual')).not.toContainText('%');
  await expect(page.locator('#review-input-retry')).toHaveValue('7');
  await review.click();
  await expect(input).toHaveValue('23');
  await page.locator('#review-ai-apply-all-btn').click();
  await expect(page.locator('#review-ai-global-status')).toContainText('Ошибок — 1');
  await expect(input).toHaveValue('23');
  await expect(page.locator('#review-quote-retry')).toContainText('Не удалось сохранить');
  await page.locator('#review-ai-apply-all-btn').click();
  await expect(page.locator('#review-ai-global-status')).toContainText('Ошибок — 0');
  expect(applied).toEqual(['automatic', 'retry', 'retry']);
  await expect(input).toHaveValue('23');
});

test('Повестка сохраняет проекты, повторяет только сбой и требует явного внесения решения', async ({ page }, testInfo) => {
  const created = await page.request.post('/api/meetings', {
    data: { meetingDate: '2026-11-26', protocolNumber: `391-${testInfo.project.name}` }
  });
  expect(created.ok()).toBeTruthy();
  const { id } = await created.json();
  const titles = [];
  await page.route('**/api/assistant/suggest-agenda', route => route.fulfill({ json: { topics: [
    { title: 'Первый вопрос', decisionText: 'Внести в план' },
    { title: 'Второй вопрос', decisionText: 'Утвердить' }
  ] } }));
  await page.route(`**/api/meetings/${id}/agenda`, route => {
    const body = route.request().postDataJSON();
    titles.push(body.title);
    if (titles.length === 2) return route.fulfill({ status: 503, json: { error: { message: 'Повторите позже' } } });
    return route.continue();
  });
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.kafedraOpenMeeting));
  await page.evaluate(meetingId => window.kafedraOpenMeeting(meetingId), id);
  await page.locator('[data-ai-suggest-agenda]').click();
  const apply = page.locator('#btn-apply-ai-agenda');
  await apply.click();
  await expect(page.locator('#ai-agenda-results [role="status"]')).toContainText('Ошибок — 1');
  await expect(apply).toContainText('Повторить добавление (1)');
  await apply.click();
  await expect(page.locator('#meeting-modal')).toBeHidden();
  expect(titles).toEqual(['Первый вопрос', 'Второй вопрос', 'Второй вопрос']);
  const first = page.locator('[data-agenda-item]').filter({ hasText: 'Первый вопрос' });
  await expect(first).toContainText('Решение не зафиксировано');
  await first.locator('[data-agenda-edit]').click();
  const form = page.locator('#agenda-item-form');
  await expect(form.locator('[name="decisionText"]')).toHaveValue('');
  await form.locator('summary').click();
  await form.locator('[data-use-proposal]').click();
  await expect(form.locator('[name="decisionText"]')).toHaveValue('Внести в план');
  await form.locator('button[type="submit"]').click();
  await expect(first).toContainText('Внести в план');
});
