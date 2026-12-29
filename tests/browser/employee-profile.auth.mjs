import { expect, test } from '@playwright/test';

test('Доступ сотрудников · подчинённость, специализации и восстановление после конфликта', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name;
  const name = 'Сотрудник профиля ' + suffix;
  const panel = page.locator('#admin-access-panel');
  const form = page.locator('#admin-employee-profile');
  const person = form.locator('[name="personId"]');
  const manager = form.locator('[name="managerPersonId"]');
  const science = form.getByLabel('Наука', { exact: true });
  const education = form.getByLabel('Образование', { exact: true });
  const save = form.getByRole('button', { name: 'Сохранить профиль' });
  const status = page.locator('#admin-profile-status');

  async function open() {
    await page.locator('.auth-user-button').click();
    await page.locator('[data-auth-action="admin"]').click();
    await expect(form).toBeVisible();
    await expect(panel.locator('.admin-access-body')).toHaveJSProperty('scrollLeft', 0);
    expect(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
  }

  await page.goto('/');
  await page.locator('#auth-login-form [name="username"]').fill('admin');
  await page.locator('#auth-login-form [name="password"]').fill('AdminPassword2026');
  await page.locator('#auth-login-form button[type="submit"]').click();
  await open();
  const accountForm = page.locator('#admin-account-create');
  await expect(accountForm.locator('[name="personId"]')).toHaveValue('');
  await expect(accountForm.locator('[type="submit"]')).toBeDisabled();
  await page.locator('#admin-register-person summary').click();
  await page.locator('#admin-new-person [name="displayName"]').fill(name);
  await page.getByRole('button', { name: 'Добавить сотрудника', exact: true }).click();
  await expect(person.locator('option:checked')).toHaveText(name);
  const id = await person.inputValue();
  await expect(manager.locator('[value="person-staff"]')).toHaveCount(0);
  await expect(manager.locator(`[value="${id}"]`)).toHaveCount(0);

  await expect(accountForm.locator('[name="personId"]')).toHaveValue(id);
  await accountForm.locator('[name="username"]').fill('manager');
  await accountForm.locator('[name="password"]').fill('EmployeePass2026');
  await accountForm.getByRole('button', { name: 'Создать', exact: true }).click();
  await expect(page.locator('#admin-create-status')).toContainText('уже существует');
  await expect(accountForm.locator('[name="personId"]')).toHaveValue(id);
  await accountForm.locator('[name="username"]').fill('profile-' + suffix);
  await accountForm.getByRole('button', { name: 'Создать', exact: true }).click();
  const link = page.locator(`[data-admin-profile="${id}"]`);
  await expect(link).toHaveText(name);
  for (const table of ['.admin-accounts', '.admin-sessions']) {
    expect(await panel.locator(table).evaluate(el => el.parentElement.scrollWidth <= el.parentElement.clientWidth + 1)).toBe(true);
  }
  await link.click();
  await expect(person).toHaveValue(id);
  await expect(manager).toBeFocused();

  await manager.selectOption('person-manager');
  await science.check();
  await education.check();
  await save.focus();
  await page.keyboard.press('Enter');
  await expect(status).toHaveText('Профиль сохранён.');
  await expect(status).toBeFocused();
  await expect(status).toBeInViewport();
  await page.keyboard.press('Escape');
  await expect(panel).toBeHidden();
  await page.reload();
  await open();
  await person.selectOption(id);
  await expect(manager).toHaveValue('person-manager');
  await expect(science).toBeChecked();
  await expect(education).toBeChecked();

  const url = '/api/organization/profiles';
  const { items } = await (await page.request.get(url)).json();
  const { csrfToken } = await (await page.request.get('/api/auth/me')).json();
  const previous = items.find(item => item.personId === id);
  const response = await page.request.put(url + '/' + id, {
    data: { revision: previous.revision, managerPersonId: 'person-manager', directions: ['education'] },
    headers: { 'x-csrf-token': csrfToken }
  });
  expect(response.ok()).toBeTruthy();
  await manager.selectOption('');
  await save.click();
  await expect(status).toContainText('уже меняли');
  await expect(manager).toHaveValue('');
  await expect(science).toBeChecked();
  const retry = page.locator('[data-admin-reload-profile]');
  await page.route('**/api/organization/profiles', route => route.fulfill({
    status: 503, json: { error: { message: 'Нет соединения' } }
  }), { times: 1 });
  await retry.click();
  await expect(status).toHaveText('Нет соединения');
  await expect(retry).toBeFocused();
  await expect(manager).toHaveValue('');
  await expect(science).toBeChecked();
  await retry.click();
  await expect(science).not.toBeChecked();
  await expect(manager).toHaveValue('person-manager');
  await expect(manager).toBeFocused();
  await manager.selectOption('');
  await education.uncheck();
  await save.click();
  await expect(status).toHaveText('Профиль сохранён.');
  const current = await (await page.request.get(url)).json();
  expect(current.items.find(item => item.personId === id)).toMatchObject({ managerPersonId: null, directions: [] });
  await page.locator('[data-admin-close]').click();
  await expect(panel).toBeHidden();
  await expect(page.locator('.auth-user-button')).toBeFocused();
});
