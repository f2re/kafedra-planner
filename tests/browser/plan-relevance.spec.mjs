import { test, expect } from '@playwright/test';

test('План университета • отбор, скрытие рабочего пункта и возврат из скрытых', async ({ page }, testInfo) => {
  const name = `отбор-${testInfo.project.name}`;
  const title = `Семинар по оптике ${name}`;
  const text = [
    'ПЛАН РАБОТЫ УНИВЕРСИТЕТА', 'на 2026 год', '',
    '№ | Мероприятие | Срок проведения | Ответственный | Результат',
    `1 | ${title} | 15 ноября 2026 | Кафедра физики | Программа`,
    `2 | Отчёт кафедр ${name} | 20 ноября 2026 | Все кафедры | Отчёт`
  ].join('\n');
  const json = async path => {
    const response = await page.request.get(path);
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const openPlans = async () => {
    await page.goto('/');
    await page.locator(testInfo.project.name === 'mobile' ? '.mobile-tab[data-view="plans"]' : '.nav-item[data-view="plans"]').click();
  };
  await openPlans();
  await page.locator('#plans-upload-input').setInputFiles({
    name: `План университета ${name}.txt`, mimeType: 'text/plain', buffer: Buffer.from(text)
  });
  const uploaded = page.locator('[data-plan-upload-open]');
  await expect(uploaded).toBeVisible({ timeout: 30_000 });
  const id = await uploaded.getAttribute('data-plan-upload-open');
  const route = `/api/plans/${id}/relevance`;
  const root = page.locator('[data-plan-relevance]');
  const row = page.locator('[data-plan-item-row]').filter({ hasText: title });
  await expect(row).toBeVisible();
  expect((await json(route)).generation).toBe(1);
  await root.locator('summary').click();
  const department = root.getByLabel('Наша кафедра');
  await department.fill('Кафедра метеорологии');
  const sorted = page.waitForResponse(response => response.url().endsWith(route) && response.request().method() === 'POST');
  await root.getByRole('button', { name: 'Разобрать с ИИ' }).click();
  expect((await sorted).ok()).toBeTruthy();
  await expect(root).toContainText('Локальный ИИ выключен');
  const candidate = root.locator('[data-relevance-id]').filter({ hasText: title });
  await candidate.getByRole('button', { name: 'Это не для нас' }).click();
  await expect(root.locator('summary')).toContainText('Скрыто · 1');
  await expect(row).toHaveCount(0);
  const events = async () => (await json(`/api/plan-events?q=${encodeURIComponent(name)}`)).items;
  const calendar = async () => (await json('/api/calendar?from=2026-11-01&to=2026-11-30&limit=2000')).items.filter(item => item.title.includes(title));
  expect(await events()).toHaveLength(1);
  expect(await calendar()).toHaveLength(0);
  await openPlans();
  await page.locator(`.plan-card[data-plan-id="${id}"]`).click();
  await root.locator('summary').click();
  await expect(department).toHaveValue('Кафедра метеорологии');
  await root.getByRole('button', { name: 'Скрытые · 1' }).click();
  await candidate.getByRole('button', { name: 'Вернуть' }).click();
  await expect(row).toBeVisible();
  await expect(root.locator('summary')).toContainText('Скрыто · 0');
  expect(await events()).toHaveLength(2);
  expect(await calendar()).toHaveLength(1);
  expect(await root.evaluate(element => element.scrollWidth <= element.clientWidth + 1)).toBe(true);
});
