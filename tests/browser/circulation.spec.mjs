import { test, expect } from '@playwright/test';
import { readZipEntry } from '../../packages/plan-docx/src/archive.mjs';

test('Лист доведения из распоряжения, бланк, бумажная отметка и новая редакция', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const nav = mobile ? '.mobile-tab' : '#navigation .nav-item';
  const number = mobile ? '741-м' : '742-д';
  const name = mobile ? 'Северова Мария Львовна' : 'Миронов Пётр Иванович';
  const created = await page.request.post('/api/people', { data: { displayName: name, position: 'Старший преподаватель' } });
  expect(created.ok(), await created.text()).toBeTruthy();
  const person = await created.json();
  await page.goto('/');
  await page.locator(nav + '[data-view="directive-archive"]').click();
  await page.locator('#directive-add').click();
  const text = 'Ознакомить всех сотрудников кафедры с приказом от 01.09.2027 в срок до 15.09.2027.';
  await page.locator('#directive-create-form [name=file]').setInputFiles({
    name: 'доведение-' + number + '.txt', mimeType: 'text/plain',
    buffer: Buffer.from('РАСПОРЯЖЕНИЕ № ' + number + ' от 08.09.2027\nО порядке работы\nРАСПОРЯЖАЮСЬ:\n' + text)
  });
  await page.locator('[form=directive-create-form]').click();
  const detail = page.locator('#directive-detail');
  await expect(detail.locator('.directive-detail-head .directive-eyebrow')).toContainText(number, { timeout: 25_000 });
  const sheet = detail.locator('[data-circulation]');
  const form = sheet.locator('[data-circ-form]');
  await expect(form).toBeVisible();
  await expect(form.locator('[name=content]')).toHaveValue(/Ознакомить всех сотрудников кафедры/u);
  await expect(form.locator('[name=due]')).toHaveValue('2027-09-15');
  const recipient = form.locator('[name=recipient][value="' + person.id + '"]');
  await expect(recipient).toBeChecked();
  await form.locator('[data-all]').check();
  await form.locator('[data-all]').uncheck();
  await form.locator('[type=submit]').click();
  await expect(sheet.locator('[data-circ-status]')).toContainText('Выберите');
  await recipient.check();
  await form.locator('[type=submit]').click();
  await expect(sheet.locator('h3')).toContainText('0 из 1');
  await expect(sheet.locator('[data-sign]')).toHaveCount(0);
  await expect(sheet.locator('[data-pdf]')).toBeVisible();
  await expect(sheet.locator('[data-print]')).toBeVisible();
  await expect.poll(() => sheet.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);

  const download = page.waitForEvent('download');
  await sheet.getByRole('link', { name: 'Бланк DOCX' }).click();
  const file = await download;
  const xml = (await readZipEntry(await file.path(), 'word/document.xml')).toString('utf8');
  expect(xml).toContain(number);
  expect(xml).toContain(name);
  expect(xml).toContain('Ознакомить всех сотрудников кафедры');
  expect(xml).not.toContain('{{SIGN}}');

  await sheet.getByText('Добавить подписанный скан').click();
  const paper = sheet.locator('[data-paper]');
  await paper.locator('[name=scan]').setInputFiles({
    name: 'лист.png', mimeType: 'image/png', buffer: await sheet.screenshot()
  });
  await paper.locator('[name=recipient]').check();
  await paper.locator('[type=submit]').click();
  await expect(sheet.locator('h3')).toContainText('1 из 1');
  await expect(sheet.getByRole('link', { name: 'Скан 1' })).toBeVisible();

  await sheet.locator('[data-compose] summary').click();
  await form.locator('[name=content]').fill(text + ' Новая редакция.');
  await form.locator('[type=submit]').click();
  await expect(sheet.locator('h3')).toContainText('0 из 1');
  await sheet.getByText('Предыдущие редакции').click();
  await expect(sheet.getByRole('link', { name: 'Скан 1' })).toBeVisible();
});
