import { test, expect } from '@playwright/test';

test('Из одного напоминания открывается точная просроченная задача, выполнение снимает напоминание', async ({ page }, info) => {
  const name = 'Проверка сроков ' + info.project.name;
  const owner = await (await page.request.post('/api/people', { data: { displayName: name } })).json();
  const dueDate = new Date(Date.now() - 86400000).toISOString().slice(0, 10);
  const task = await (await page.request.post('/api/periodic-tasks', { data: {
    title: 'Передать ведомость по метеорологии', periodKind: 'semester',
    periodKey: dueDate.slice(0, 4) + '-1', ownerPersonId: owner.id, dueDate
  } })).json();
  expect(task.id).toBeTruthy();
  await page.addInitScript(id => localStorage.setItem('kafedra-current-person-id', id), owner.id);
  await page.goto('/');
  const bell = page.locator('#notification-button');
  const list = page.locator('#notification-list');
  const alert = list.locator('.notification-item').filter({ hasText: task.title });
  await expect(page.locator('#notification-badge')).toHaveText('1');
  await bell.click();
  await expect(alert).toHaveCount(1);
  await expect(alert).toContainText('Просрочено на 1 дн.');
  await expect(alert.locator('p')).toBeVisible();
  const box = await list.boundingBox();
  const button = await bell.boundingBox();
  expect(box.y).toBeGreaterThanOrEqual(button.y + button.height);
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(page.viewportSize().width);
  await alert.getByRole('button', { name: 'Прочитано' }).click();
  await expect(page.locator('#notification-badge')).toBeHidden();
  await alert.getByRole('button', { name: 'Открыть задачу' }).press('Enter');
  await expect(bell).toHaveAttribute('aria-expanded', 'false');
  const card = page.locator('[data-periodic-card="' + task.id + '"]');
  await card.getByRole('button', { name: 'Выполнено' }).click();
  await expect(card.getByRole('button', { name: 'Вернуть в работу' })).toBeVisible();
  await expect(alert).toHaveCount(0);
});
