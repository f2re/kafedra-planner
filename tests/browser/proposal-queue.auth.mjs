import { expect, test } from '@playwright/test';

test('Назначения · длинная очередь, обновление выбора и повтор после частичного сбоя', async ({ page }) => {
  const login = await page.request.post('/api/auth/login', {
    data: { username: 'manager', password: 'ManagerPass2026' }
  });
  expect(login.ok()).toBe(true);
  const items = Array.from({ length: 22 }, (_, i) => ({
    kind: 'assignment', id: 'task-' + i, revision: 'initial', itemNo: i + 1,
    sourceTitle: 'Распоряжение кафедры', sourceId: 'directive', dueDate: '2027-03-12',
    title: 'Подготовить материалы для семинара № ' + (i + 1), direction: i ? 'science' : 'education',
    candidates: [{ id: 'a', displayName: 'Сидоров Сергей Сергеевич' }]
  }));
  items.at(-1).candidates.push({ id: 'b', displayName: 'Волкова Анна Сергеевна' });
  items.at(-2).responsibleRaw = 'кафедра';
  let offline = false;
  const attempts = [];
  await page.route('**/api/specialty-proposals', route => route.fulfill(offline
    ? { status: 503, json: { error: { message: 'Обновление недоступно.' } } }
    : { json: { items } }));
  await page.route('**/api/specialty-proposals/approve', route => {
    const batch = route.request().postDataJSON().items;
    attempts.push(batch);
    const result = batch.map(({ kind, id }) => attempts.length === 1 && id === 'task-21'
      ? { kind, id, ok: false, message: 'Повторите назначение.' }
      : { kind, id, ok: true });
    return route.fulfill({ json: { items: result } });
  });

  await page.goto('/');
  await expect(page.locator('#auth-user-control')).toBeVisible();
  const nav = page.viewportSize().width < 760 ? '.mobile-tab' : '.nav-item';
  await page.locator(nav + '[data-view="work"]').first().click();
  await page.locator('#work-proposals').click();
  const queue = page.locator('#specialty-proposals');
  const submit = queue.locator('#proposal-approve');
  const refresh = queue.locator('#proposal-refresh');
  const status = queue.getByRole('status');
  const checkbox = i => queue.locator(`[data-proposal-id="task-${i}"] [data-proposal-check]`);
  const person = queue.getByRole('combobox', { name: /Исполнитель .*№ 22$/ });
  await queue.locator('#proposal-select-all').check();
  await expect(checkbox(20)).toBeDisabled();
  await expect(checkbox(21)).toBeDisabled();
  await person.focus();
  await expect(submit).toBeInViewport({ ratio: 1 });
  await person.selectOption('b');
  await expect(checkbox(21)).toBeChecked();
  await expect(submit).toContainText('21');
  await queue.locator('#proposal-direction').selectOption('science');
  await expect(submit).toContainText('20');
  await expect(checkbox(1)).toBeInViewport();
  expect(await queue.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  offline = true;
  await refresh.click();
  await expect(queue).toContainText('Обновление недоступно.');
  await expect(person).toHaveValue('b');
  offline = false;
  items[1].revision = 'changed';
  await refresh.click();
  await expect(checkbox(1)).not.toBeChecked();
  await expect(person).toHaveValue('b');
  await expect(submit).toContainText('19');
  await submit.focus();
  await page.keyboard.press('Enter');
  await expect(status).toContainText('Назначено 18 из 19');
  await expect(queue.getByText('Повторите назначение.')).toBeFocused();
  await expect(person).toHaveValue('b');
  await expect(checkbox(21)).toBeChecked();
  await expect(submit).toContainText('· 1');
  const last = { id: 'task-21', kind: 'assignment', revision: 'initial', personId: 'b' };
  expect(attempts[0].map(row => row.id)).toEqual([...items.slice(2, 20), items[21]].map(row => row.id));
  expect(attempts[0].at(-1)).toEqual(last);
  await submit.click();
  await expect(status).toContainText('Назначено 1 из 1');
  await expect(status).toBeFocused();
  expect(attempts).toHaveLength(2);
  expect(attempts[1]).toEqual([last]);
});
