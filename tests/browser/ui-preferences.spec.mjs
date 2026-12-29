import { test, expect } from '@playwright/test';

function addDays(key, days) {
  const [year, month, day] = key.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day) + days * 86_400_000);
  return `${date.getUTCFullYear()}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

const learned = {
  'calendar.mode': [{ value: 'week', count: 5, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'calendar.new.kind': [{ value: 'task', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'calendar.new.category': [{ value: 'science', count: 6, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'calendar.new.importance': [{ value: 'high', count: 3, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'calendar.new.reminder': [{ value: '1440', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'calendar.new.date_offset': [{ value: 'd:7', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'template.field.required': [{ value: '0', count: 3, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'template.field.type': [{ value: 'number', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'template.field.strategy': [{ value: 'next_line', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'template.document.type': [{ value: 'directive_document', count: 3, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'work.periodic.period_kind': [{ value: 'calendar_year', count: 6, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'work.periodic.direction': [{ value: 'science', count: 5, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'work.periodic.start_offset': [{ value: 'd:0', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'work.periodic.due_offset': [{ value: 'd:14', count: 4, lastSelectedAt: '2026-08-15T06:00:00.000Z' }],
  'search.filter.source_kind': [
    { value: 'science', count: 7, lastSelectedAt: '2026-08-15T06:00:00.000Z' },
    { value: 'directive', count: 2, lastSelectedAt: '2026-08-15T05:00:00.000Z' }
  ]
};

async function localPreferences(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('kafedra-ui-preferences-v2') || '{}'));
}

async function selectNativeWithKeyboard(locator, value) {
  const values = await locator.locator('option').evaluateAll((options) => options.map((option) => option.value));
  const index = values.indexOf(value);
  expect(index).toBeGreaterThanOrEqual(0);
  await locator.focus();
  await locator.press('Home');
  for (let step = 0; step < index; step += 1) await locator.press('ArrowDown');
  await locator.press('Enter');
  await expect(locator).toHaveValue(value);
}

async function changeDateWithKeyboard(locator) {
  const before = await locator.inputValue();
  const [year, month] = before.split('-');
  const safeBase = `${year}-${month}-15`;
  await locator.fill(safeBase);
  await locator.focus();
  await locator.press('ArrowUp');
  await locator.press('Tab');
  await expect.poll(() => locator.inputValue()).not.toBe(safeBase);
  expect(await locator.evaluate((input) => input.validity.valid)).toBeTruthy();
  return locator.inputValue();
}

async function closeEventSheet(page) {
  await page.locator('#event-sheet').getByRole('button', { name: 'Закрыть' }).click();
  await expect(page.locator('#event-sheet')).toHaveClass(/hidden/);
}

test('обучаемый UX охватывает новые даты, типы и фильтры, но не перестраивает интерфейс', async ({ page }, testInfo) => {
  await page.addInitScript((seed) => {
    localStorage.setItem('kafedra-ui-preferences-v2', JSON.stringify(seed));
  }, learned);

  await page.goto('/');
  await expect(page.locator('[data-calendar-mode="week"]')).toHaveClass(/active/);
  await expect(page.locator('#calendar-mode-switch [data-calendar-mode]')).toHaveText(['Месяц', 'Неделя', 'Задачи']);

  const today = await page.evaluate(() => {
    const date = new Date();
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
  });
  const eventTitle = `Проверка общего обучаемого UX ${testInfo.project.name}`;

  await page.locator('#create-button').click();
  await expect(page.locator('#action-center')).toBeVisible();
  await page.locator('#action-center [data-action-id="calendar.task"]').first().click();
  await expect(page.locator('#event-sheet')).toBeVisible();
  await expect(page.locator('#event-kind')).toHaveValue('task');
  await expect(page.locator('#event-category')).toHaveValue('science');
  await expect(page.locator('#event-importance')).toHaveValue('high');
  await expect(page.locator('#event-reminder')).toHaveValue('1440');
  const learnedDate = addDays(today, 7);
  await expect(page.locator('#event-date')).toHaveValue(learnedDate);

  await page.locator('#event-title').fill(eventTitle);
  await page.locator('#event-more-fields summary').click();
  await expect(page.locator('#event-category')).toBeVisible();
  await selectNativeWithKeyboard(page.locator('#event-category'), 'education');
  const userDate = await changeDateWithKeyboard(page.locator('#event-date'));
  expect(userDate).not.toBe(learnedDate);
  expect(await page.locator('#event-form').evaluate((form) => form.checkValidity())).toBeTruthy();
  const createResponse = page.waitForResponse(
    (response) => response.url().endsWith('/api/calendar') && response.request().method() === 'POST',
    { timeout: 15_000 }
  );
  await page.locator('#event-form button[type="submit"]').click();
  const created = await createResponse;
  expect(created.ok(), await created.text()).toBeTruthy();
  await expect(page.locator('#event-sheet')).toHaveClass(/hidden/);

  await expect.poll(async () => {
    const prefs = await localPreferences(page);
    return prefs['calendar.new.category']?.find((item) => item.value === 'education')?.count || 0;
  }).toBe(1);
  const afterCalendar = await localPreferences(page);
  expect(afterCalendar['calendar.new.kind'][0].count).toBe(4);
  expect(afterCalendar['calendar.mode'][0].count).toBe(5);
  expect(afterCalendar['calendar.new.date_offset']?.some((item) => /^\d{4}-\d{2}-\d{2}$/u.test(item.value))).toBeFalsy();

  const tasksResponse = await page.request.get('/api/tasks?limit=100');
  expect(tasksResponse.ok()).toBeTruthy();
  const saved = (await tasksResponse.json()).items.find((item) => item.title === eventTitle);
  expect(saved).toBeTruthy();
  expect(saved.category).toBe('education');
  expect(String(saved.starts_at).slice(0, 10)).toBe(userDate);

  await page.locator('[data-calendar-mode="tasks"]').click();
  await page.locator(`#tasks-view [data-calendar-item="${saved.id}"]`).click();
  await page.locator(`[data-inspector-edit="${saved.id}"]`).click();
  await expect(page.locator('#event-sheet')).toBeVisible();
  await expect(page.locator('#event-id')).toHaveValue(saved.id);
  await expect(page.locator('#event-title')).toHaveValue(eventTitle);
  await expect(page.locator('#event-category')).toHaveValue('education');
  await expect(page.locator('#event-date')).toHaveValue(userDate);
  await expect(page.locator('#event-date')).toHaveAttribute('data-ui-preference-origin', 'saved');
  await closeEventSheet(page);
  await page.locator('#ux-inspector-close').click();

  await page.locator('[data-calendar-mode="month"]').click();
  await expect(page.locator('[data-calendar-mode="month"]')).toHaveClass(/active/);
  const addOnDay = page.locator('[data-new-on-date]:visible').first();
  const explicitDate = await addOnDay.getAttribute('data-new-on-date');
  await addOnDay.click();
  await expect(page.locator('#event-sheet')).toBeVisible();
  await expect(page.locator('#action-center')).toBeHidden();
  await expect(page.locator('#event-date')).toHaveValue(explicitDate);
  await expect(page.locator('#event-date')).toHaveAttribute('data-ui-preference-origin', 'domain');
  await closeEventSheet(page);

  const navigation = testInfo.project.name === 'mobile' ? '.mobile-tab' : '.nav-item';
  await page.locator(`${navigation}[data-view="work"]`).click();
  await expect(page.locator('#periodic-task-form select[name="periodKind"]')).toHaveValue('calendar_year');
  await expect(page.locator('#periodic-task-form select[name="direction"]')).toHaveValue('science');
  await expect(page.locator('#periodic-task-form input[name="startsAt"]')).toHaveValue(today);
  await expect(page.locator('#periodic-task-form input[name="dueDate"]')).toHaveValue(addDays(today, 14));
  await expect(page.locator('#periodic-task-form input[name="periodKey"]')).toHaveValue(String(new Date(`${today}T12:00:00`).getFullYear()));

  await page.locator('#open-search').click();
  const sourceKind = page.locator('#search-filters select[name="sourceKind"]');
  await expect(sourceKind).toHaveValue('');
  await expect.poll(async () => sourceKind.locator('option').evaluateAll((options) => options.map((option) => option.value).slice(0, 3)))
    .toEqual(['', 'science', 'directive']);
  await selectNativeWithKeyboard(sourceKind, 'directive');
  await expect.poll(async () => {
    const prefs = await localPreferences(page);
    return prefs['search.filter.source_kind']?.find((item) => item.value === 'directive')?.count || 0;
  }).toBe(3);
  await expect(sourceKind).toHaveValue('directive');

  await expect(page.locator('#calendar-mode-switch [data-calendar-mode]')).toHaveText(['Месяц', 'Неделя', 'Задачи']);
});
