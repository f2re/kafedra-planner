import { test, expect } from '@playwright/test';

test('История и черновики инструментов разделены по аккаунтам, рабочим пространствам и сеансам PIN', async ({ page }) => {
  const user = (id, workspaceId = 'ws') => ({
    authenticated: true, authEnabled: true, authMode: 'accounts', user: { id, workspaceId }
  });
  const pin = csrfToken => ({ ...user('shared'), authMode: 'pin', csrfToken });
  const select = async auth => page.evaluate(auth => {
    window.kafedraAuthContext = auth;
    window.dispatchEvent(new CustomEvent('kafedra-auth-changed', { detail: auth }));
    window.kafedraAssistant.open({ mode: 'table-extract' });
  }, auth);
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.kafedraAssistant));
  await page.evaluate(() => {
    localStorage.setItem('kafedra.assistant.draft.table-extract', 'старый черновик');
    localStorage.setItem('kafedra.assistant.history', JSON.stringify([{ mode: 'table-extract', query: 'старый запрос' }]));
  });
  const input = page.locator('#assistant-input');
  const history = page.locator('[data-mode="history"]');
  await select(user('first'));
  await expect(input).toHaveValue('');
  await input.fill('первый черновик');
  await history.click();
  await expect(page.locator('#assistant-results')).not.toContainText('старый запрос');
  await select(user('second'));
  await expect(input).toHaveValue('');
  await input.fill('второй черновик');
  await select(user('first', 'second-workspace'));
  await expect(input).toHaveValue('');
  await select(pin('pin-session-1'));
  await input.fill('только на время сеанса');
  await expect.poll(() => page.evaluate(() => Object.values(sessionStorage).includes('только на время сеанса'))).toBe(true);
  await page.reload();
  await page.waitForFunction(() => Boolean(window.kafedraAssistant));
  await select(pin('pin-session-1'));
  await expect(input).toHaveValue('только на время сеанса');
  await select(pin('pin-session-2'));
  await expect(input).toHaveValue('');
  await select(user('first'));
  await expect(input).toHaveValue('первый черновик');
  await select(user('second'));
  await expect(input).toHaveValue('второй черновик');
  expect(await page.evaluate(() => JSON.stringify(sessionStorage))).not.toContain('pin-session-1');
});
