import { expect, test } from '@playwright/test';

const passwords = { admin: 'AdminPassword2026', staff: 'StaffPassword2026', manager: 'ManagerPass2026' };

async function signIn(page, name) {
  await page.context().clearCookies();
  await page.goto('/');
  await page.locator('#auth-login-form [name=username]').fill(name);
  await page.locator('#auth-login-form [name=password]').fill(passwords[name]);
  await Promise.all([
    page.waitForNavigation({ waitUntil: 'domcontentloaded' }),
    page.locator('#auth-login-form [type=submit]').click()
  ]);
  await expect(page.locator('#auth-user-control')).toBeVisible();
}

async function openWork(page) {
  const selector = page.viewportSize().width < 760 ? '.mobile-tab' : '.nav-item';
  await page.locator(selector + '[data-view="work"]').first().click();
  await expect(page.locator('#work-scopes')).toBeVisible();
}

test('Руководитель подтверждает разбор, сотрудник принимает и выполняет поручение', async ({ page }, info) => {
  const mobile = info.project.name.endsWith('mobile');
  const direction = mobile ? 'education' : 'science';
  const title = mobile ? 'Обновить учебный план' : 'Подготовить отчёт по науке';
  await signIn(page, 'admin');
  const profiles = '/api/organization/profiles';
  const { items } = await (await page.request.get(profiles)).json();
  const profile = items.find(p => p.personId === 'person-staff');
  const { csrfToken } = await (await page.request.get('/api/auth/me')).json();
  const response = await page.request.put(profiles + '/' + profile.personId, {
    headers: { 'x-csrf-token': csrfToken },
    data: { managerPersonId: 'person-manager', directions: [direction], revision: profile.revision }
  });
  expect(response.ok()).toBe(true);

  await signIn(page, 'manager');
  await openWork(page);
  await page.locator('#work-proposals').click();
  const proposal = page.locator('[data-proposal-id]').filter({ hasText: title });
  await expect(proposal).toContainText('Сидоров Сергей Сергеевич');
  const id = await proposal.getAttribute('data-proposal-id');
  await expect(page.locator('#proposal-approve')).toBeDisabled();
  await page.locator('#proposal-select-all').check();
  await page.locator('#proposal-direction').selectOption(direction);
  await expect(proposal.locator('[data-proposal-check]')).toBeChecked();
  await page.locator('#proposal-approve').click();
  await expect(proposal).toHaveCount(0);
  await expect(page.locator('#specialty-proposals [role=status]')).toContainText('Назначено 1 из 1');

  await signIn(page, 'staff');
  await openWork(page);
  await expect(page.locator('#work-proposals')).toBeHidden();
  const card = status => page.locator(`[data-personal-column="${status}"] [data-personal-task="${id}"]`);
  await expect(card('open')).toContainText(title);
  await card('open').locator('[data-personal-action=start]').click();
  await expect(card('in_progress')).toBeVisible();
  await card('in_progress').locator('[data-personal-action=complete]').click();
  await expect(card('completed')).toBeVisible();
  await page.reload();
  await openWork(page);
  await expect(card('completed')).toBeVisible();
  await card('completed').locator('[data-personal-action=reopen]').click();
  await expect(card('open')).toBeVisible();
  await expect(page.locator('#personal-work')).toBeVisible();
  expect(await page.locator('#personal-work').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);
});

test('Моя задача и встреча с выбором дня, проверкой времени и занятостью коллег', async ({ page }, info) => {
  await signIn(page, 'staff');
  await openWork(page);
  const suffix = info.project.name;
  const date = await page.evaluate(() => {
    const now = new Date();
    return now.getFullYear() + '-' + String(now.getMonth() + 1).padStart(2, '0') + '-14';
  });
  const tab = name => page.locator(`[data-personal-tab="${name}"]`);
  const form = page.locator('#personal-create');
  const save = form.locator('[type=submit]');
  const name = form.locator('[name=title]');
  const task = 'Собрать материалы ' + suffix;
  const event = 'Встреча ' + suffix;
  await page.locator('#personal-add-task').click();
  await name.fill(task);
  await form.locator('[name=date]').fill(date);
  await save.click();
  const own = page.locator('[data-personal-task]').filter({ hasText: task });
  await expect(own).toHaveCount(1);
  await own.locator('.pw-open').click();
  await expect(page.locator('#standalone-assignment-inspector')).toContainText(task);
  await page.locator('#ux-inspector-close').click();
  await own.locator('[data-personal-edit]').click();
  await name.fill(task + ' к совету');
  await save.click();
  await expect(own).toContainText('к совету');
  await tab('calendar').click();
  await page.locator(`[data-personal-day="${date}"]`).click();
  await expect(page.locator('.pw-agenda')).toContainText(task);
  await page.locator('#personal-add-event').click();
  await expect(form.locator('[name=date]')).toHaveValue(date);
  await name.fill(event);
  await form.locator('[name=startTime]').fill('12:00');
  await form.locator('[name=endTime]').fill('11:00');
  await save.click();
  await expect(form.locator('[role=alert]')).not.toBeEmpty();
  await expect(name).toHaveValue(event);
  await form.locator('[name=endTime]').fill('13:15');
  await save.click();
  const meeting = page.locator('[data-personal-event]').filter({ hasText: event });
  await expect(meeting).toContainText('12:00–13:15');
  await meeting.click();
  await form.locator('[name=startTime]').fill('12:15');
  await save.click();
  await expect(meeting).toContainText('12:15–13:15');
  expect(await page.locator('#personal-work').evaluate(el => el.scrollWidth <= el.clientWidth + 1)).toBe(true);

  await signIn(page, 'manager');
  await openWork(page);
  await page.locator('#work-personal').click();
  await tab('team').click();
  await page.locator('#personal-member').selectOption('person-staff');
  const member = page.locator('[data-team-person="person-staff"]');
  await expect(member).toContainText(task + ' к совету');
  await expect(member).toContainText(event);
  await expect(member).toContainText('12:15–13:15');
  await expect(member.locator('button')).toHaveCount(0);
  await tab('board').click();
  await expect(page.locator('#personal-content')).not.toContainText(task);
});
