import { test, expect } from '@playwright/test';

async function openWithPreference(page, key, value) {
  await page.addInitScript((seed) => {
    localStorage.setItem('kafedra-ui-preferences-v2', JSON.stringify(seed));
  }, { [key]: [{ value, count: 9, lastSelectedAt: '2030-01-01T00:00:00.000Z' }] });
  await page.goto('/');
  await page.waitForFunction(() => window.kafedraUiPreferences && window.kafedraPreferenceOrigin);
}

test('Подсказки: компактные controls и безопасное закрепление', async ({ page }) => {
  await openWithPreference(page, 'calendar.mode', 'week');

  const button = page.locator('#preference-controls-button');
  await expect(button).toBeVisible();
  await button.click();
  const popover = page.locator('#preference-controls-popover');
  await expect(popover).toBeVisible();
  await expect(popover).toContainText('Учитывать мои частые выборы');
  await expect(popover).toContainText('Сбросить подсказки');
  await expect(popover).toContainText('Вид календаря');
  await expect(popover.getByRole('combobox', { name: 'Вид календаря' })).toHaveValue('week');
  await expect(popover.getByRole('button', { name: 'Закрепить' })).toBeVisible();
  await expect(popover).toHaveCSS('animation-name', 'none');

  await page.keyboard.press('Escape');
  await expect(popover).toBeHidden();
  await expect(button).toBeFocused();
});

test('saved и trusted explicit origin блокируют позднюю suggested-подстановку', async ({ page }, testInfo) => {
  const response = await page.request.post('/api/plan-fact/views', {
    data: { name: 'Вся кафедра за семестр', filters: { scope: 'department', periodKey: '2026-1' } }
  });
  expect(response.status()).toBe(201);
  const view = await response.json();

  await openWithPreference(page, 'planfact.scope', 'owner');
  const navigation = testInfo.project.name === 'mobile' ? '.mobile-tab' : '.nav-item';
  await page.locator(`${navigation}[data-view="plan-fact"]`).click();
  const filters = page.locator('#plan-fact-filters');
  const saved = filters.getByRole('combobox', { name: 'Режим выборки' });
  const explicit = filters.getByRole('textbox', { name: 'Код периода' });
  await expect(saved).toHaveValue('owner');
  await page.locator('#plan-fact-view-select').selectOption(view.id);
  await expect(saved).toHaveValue('department');
  await expect(saved).toHaveAttribute('data-ui-preference-origin', 'saved');
  await expect(saved).toHaveAttribute('data-ui-preference-dirty', '1');
  expect(await saved.evaluate((element) => window.kafedraPreferenceOrigin.canApply(element))).toBe(false);

  await expect(explicit).toHaveValue('2026-1');
  await expect(explicit).toHaveAttribute('data-ui-preference-origin', 'saved');
  await explicit.fill('2026-2');
  await expect(explicit).toHaveAttribute('data-ui-preference-origin', 'explicit');
  expect(await explicit.evaluate((element) => window.kafedraPreferenceOrigin.canApply(element))).toBe(false);

  await page.evaluate(() => window.kafedraUiPreferences.apply());
  await expect(saved).toHaveValue('department');
  await expect(explicit).toHaveValue('2026-2');
  await expect(explicit).toHaveAttribute('data-ui-preference-origin', 'explicit');

  await saved.press('End');
  await expect(saved).toHaveValue('manager');
  await expect(saved).toHaveAttribute('data-ui-preference-origin', 'explicit');
  await page.evaluate(() => window.kafedraUiPreferences.apply());
  await expect(saved).toHaveValue('manager');
});
