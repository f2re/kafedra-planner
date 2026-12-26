import { test, expect } from '@playwright/test';

function viewButton(page, view) {
  const mobile = Number(page.viewportSize()?.width || 0) <= 720;
  return mobile
    ? page.locator(`.mobile-tab[data-view="${view}"]`).first()
    : page.locator(`.nav-item[data-view="${view}"]`).first();
}

test('периодическая задача: Выполнено → Вернуть в работу без файла и модалки', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const personResponse = await page.request.post('/api/people', { data: { displayName: `Исполнитель R4 ${suffix}` } });
  expect(personResponse.ok()).toBeTruthy();
  const owner = await personResponse.json();
  const taskResponse = await page.request.post('/api/periodic-tasks', {
    data: {
      ownerPersonId: owner.id,
      title: `Прямая задача R4 ${suffix}`,
      periodKind: 'semester', periodKey: '2044-1',
      startsAt: '2044-09-10', dueDate: '2044-09-20', direction: 'organizational'
    }
  });
  expect(taskResponse.ok()).toBeTruthy();
  const task = await taskResponse.json();

  await page.goto('/');
  await viewButton(page, 'work').click();
  const card = page.locator(`#work-results [data-work-kind="periodic_task"][data-work-id="${task.id}"]`);
  await expect(card).toBeVisible();
  await card.click();

  const inspector = page.locator('#ux-inspector-body');
  const complete = inspector.getByRole('button', { name: 'Выполнено' });
  await expect(complete).toBeVisible();
  await complete.click();
  await expect(page.locator('[role="dialog"][aria-modal="true"]:visible').filter({ hasNot: inspector })).toHaveCount(0);
  await expect(inspector.getByRole('button', { name: 'Вернуть в работу' })).toBeVisible();
  await expect.poll(async () => (await (await page.request.get(`/api/periodic-tasks/${task.id}`)).json()).status).toBe('completed');

  await inspector.getByRole('button', { name: 'Вернуть в работу' }).click();
  await expect(inspector.getByRole('button', { name: 'Выполнено' })).toBeVisible();
  await expect.poll(async () => (await (await page.request.get(`/api/periodic-tasks/${task.id}`)).json()).status).toBe('open');
});

test('План / факт открывает правильную задачу, календарь обновляет её и не наследует чужую кнопку', async ({ page }, testInfo) => {
  const suffix = `${testInfo.project.name}-${Date.now()}`;
  const owner = await (await page.request.post('/api/people', { data: { displayName: `Сотрудник ${suffix}` } })).json();
  const task = await (await page.request.post('/api/periodic-tasks', { data: {
    ownerPersonId: owner.id, title: `Контроль ${suffix}`, periodKind: 'semester',
    periodKey: '2045-1', startsAt: '2045-09-10', dueDate: '2045-09-20', direction: 'organizational'
  } })).json();
  const other = await (await page.request.post('/api/calendar', { data: {
    title: `Вторая задача ${suffix}`, startsAt: '2045-09-12', kind: 'task'
  } })).json();
  const projection = (await (await page.request.get('/api/tasks?limit=2000')).json()).items
    .find(item => item.source_kind === 'periodic_task' && item.source_id === task.id);
  expect(projection).toBeTruthy();

  await page.goto('/');
  await viewButton(page, 'plan-fact').click();
  const card = page.locator(`[data-plan-fact-kind="periodic_task"][data-plan-fact-id="${task.id}"]`);
  await expect(card).toBeVisible();
  await page.locator('#plan-fact-filters select[name="personId"]').selectOption(owner.id);
  await expect(page.locator('#plan-fact-filters select[name="scope"]')).toHaveValue('owner');
  await card.click();
  await page.locator(`[data-periodic-id="${task.id}"][data-periodic-transition="complete"]`).click();
  await expect(card).toContainText('Выполнено');
  await expect(page.locator('[data-periodic-edit-form] select[name="status"]')).toHaveValue('completed');
  await page.locator('#ux-inspector-close').click();

  await viewButton(page, 'calendar').click();
  await page.locator('[data-calendar-mode="tasks"]:visible').first().click();
  await page.locator(`#tasks-view [data-calendar-item="${other.id}"]`).click();
  await expect(page.locator('#ux-inspector-title')).toHaveText(other.title);
  await expect(page.locator('#ux-inspector [data-periodic-transition]')).toHaveCount(0);
  await page.locator('#ux-inspector-close').click();
  await page.locator(`#tasks-view [data-calendar-item="${projection.id}"]`).click();
  await page.locator(`[data-inspector-complete="${projection.id}"]`).click();
  await expect(page.locator(`[data-complete-task="${projection.id}"]`)).toHaveAttribute('aria-label', 'Отметить задачу выполненной');
  const reloaded = await (await page.request.get(`/api/periodic-tasks/${task.id}`)).json();
  expect(reloaded.status).toBe('open');
  await viewButton(page, 'plan-fact').click();
  await expect(card).toContainText('Открыто');
  await expect(page.locator('#plan-fact-filters select[name="personId"]')).toHaveValue(owner.id);
  await expect(page.locator('#plan-fact-filters select[name="scope"]')).toHaveValue('owner');
});
