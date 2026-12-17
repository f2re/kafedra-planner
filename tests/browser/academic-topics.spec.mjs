import { test, expect } from '@playwright/test';

test('Групповая ведомость по темам, исправления, архив и обратимое удаление', async ({ page }, info) => {
  const mobile = info.project.name === 'mobile';
  const code = mobile ? 'МЕТ-83' : 'МЕТ-82';
  const csv = [
    'Ведомость группы', 'Дисциплина;Аэрология', 'Учебный год;2028/2029',
    'Семестр;2', 'Группа;' + code,
    '№;Фамилия;Имя;Отчество;Тема 1;Тема 1;Тема 2',
    '1;Петров;Иван;Львович;5;4;?',
    '2;Соколова;Мария;Юрьевна;4;5;'
  ].join('\n');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  await page.goto('/');
  const navigation = mobile ? '.mobile-tab' : '#navigation .nav-item';
  await page.locator(`${navigation}[data-view="academic-performance"]`).click();
  await page.locator('[data-academic-import-open]').click();
  const upload = page.locator('[data-academic-upload-form]');
  await upload.locator('[name=file]').setInputFiles({
    name: `ведомость-${code}.csv`, mimeType: 'text/csv', buffer: Buffer.from(csv)
  });
  await upload.locator('[type=submit]').click();
  const mapping = page.locator('[data-academic-mapping-form]');
  await expect(mapping.locator('[data-academic-mode]')).toHaveValue('topics');
  await expect(mapping.locator('[data-academic-subject]')).toHaveValue('Аэрология');
  await expect(mapping.locator('[data-academic-preview]')).toContainText('Петров Иван Львович');
  await expect(mapping.locator('[data-academic-preview] thead th')).toHaveCount(4);
  await expect(mapping).not.toContainText(/дубл|повторя/iu);
  await expect(mapping.locator('.academic-columns')).not.toHaveAttribute('open');
  await mapping.locator('button[type=submit]').click();
  await page.locator('[data-academic-finish]').click();
  const group = page.locator('.academic-group-summary');
  const subject = group.locator('[data-academic-discipline]');
  await expect(subject).toHaveCount(1);
  await expect(subject).toContainText('Аэрология');
  await expect(subject).toContainText('Тем — 3');
  await subject.focus();
  await page.keyboard.press('Enter');
  const details = page.locator('[data-academic-details]');
  const student = details.locator('tbody tr').filter({ hasText: 'Петров Иван Львович' });
  await expect(student.locator('td strong')).toHaveText(['5', '4', '?']);
  await expect(student.locator('td').last()).toContainText('G7');
  await details.locator('[data-academic-edit-grades]').click();
  await details.locator('[data-academic-correction="B7"]').fill('Петров Иван Ильич');
  await details.locator('[data-academic-correction="G7"]').fill('3');
  await details.locator('[data-academic-correction="G8"]').fill('5');
  await details.locator('button[type=submit]').click();
  await expect(details).toContainText('Петров Иван Ильич');
  await expect(details).toContainText('в файле «?»');
  await expect(details.locator('tbody tr').filter({ hasText: 'Иван Ильич' }).locator('td strong')).toHaveText(['5', '4', '3']);
  await expect(details.locator('tbody tr').filter({ hasText: 'Соколова' }).locator('td strong')).toHaveText(['4', '5', '5']);
  await expect.poll(() => details.evaluate(node => node.scrollWidth - node.clientWidth)).toBeLessThanOrEqual(1);
  await page.keyboard.press('Escape');
  await group.locator('[data-academic-edit]').click();
  await expect(mapping.locator('[data-academic-preview]')).toContainText('Петров Иван Ильич');
  await mapping.locator('[data-academic-subject]').fill('Аэрология и зондирование');
  await mapping.locator('button[type=submit]').click();
  await expect(subject).toContainText('Аэрология и зондирование');
  await group.locator('[data-academic-archive]').click();
  await expect(page.locator('[data-academic-status]')).toContainText('архив');
  await page.locator('[data-academic-undo]').click();
  await expect(subject).toContainText('Аэрология и зондирование');
  await expect(page.locator('[data-academic-status]')).toContainText('восстановлена');
  page.once('dialog', dialog => dialog.accept());
  await group.locator('[data-academic-delete]').click();
  await expect(page.locator('[data-academic-status]')).toContainText('удалена');
  await page.locator('[data-academic-history]').click();
  const removed = page.locator('.academic-history-item').filter({ hasText: code }).filter({ hasText: 'Удалена' });
  await removed.click();
  await expect(group.locator('[data-academic-edit]')).toHaveCount(0);
  await group.locator('[data-academic-restore]').click();
  await expect(group.locator('[data-academic-edit]')).toBeVisible();
  await subject.click();
  await expect(details.locator('tbody tr').filter({ hasText: 'Иван Ильич' }).locator('td strong')).toHaveText(['5', '4', '3']);
  await page.keyboard.press('Escape');
  await page.locator('[data-academic-history]').click();
  const prior = page.locator('.academic-history-item').filter({ hasText: code }).filter({ hasText: 'Предыдущая версия' }).first();
  await prior.click();
  const replace = group.locator('[data-academic-restore]');
  let warning;
  page.once('dialog', dialog => { warning = dialog.message(); return dialog.dismiss(); });
  await replace.click();
  expect(warning).toContain('Заменить');
  await expect(replace).toBeVisible();
  page.once('dialog', dialog => dialog.accept());
  await replace.click();
  await expect(group.locator('[data-academic-edit]')).toBeVisible();
  await expect(subject).toContainText('Аэрология');
  await expect(subject).not.toContainText('зондирование');
  expect(errors).toEqual([]);
});

test('Распознанная ведомость открывается из документов и меню добавления, пакет сохраняет текущий экран', async ({ page }, info) => {
  const navigation = view => page.locator(`${info.project.name === 'mobile' ? '.mobile-tab' : '#navigation .nav-item'}[data-view="${view}"]`);
  const file = group => ({
    name: `успеваемость-${info.project.name}-${group}.csv`, mimeType: 'text/csv',
    buffer: Buffer.from([
      'Ведомость группы', 'Дисциплина;Синоптика', 'Учебный год;2029/2030',
      'Семестр;1', `Группа;МЕТ-${group}`, 'ФИО;Тема 1;Тема 2', 'Осипов Иван;4;5'
    ].join('\n'))
  });
  await page.goto('/');
  await navigation('documents').click();
  const input = page.locator('#file-input');
  const mapping = page.locator('[data-academic-mapping-form]');
  const selected = mapping.locator('[data-meta-cell="groupCode"] option:checked');
  await input.setInputFiles(file(73));
  await expect(mapping.locator('[data-academic-subject]')).toHaveValue('Синоптика', { timeout: 30_000 });
  await expect(selected).toContainText('МЕТ-73');
  await page.keyboard.press('Escape');
  await navigation('documents').click();
  await input.setInputFiles([file(74), file(75)]);
  for (const group of [74, 75]) {
    const row = page.locator('#documents-table tr').filter({ hasText: file(group).name });
    await expect(row.locator('[data-open-grade-source]')).toBeVisible({ timeout: 30_000 });
  }
  await expect(mapping).toHaveCount(0);
  await page.locator('#documents-table tr').filter({ hasText: file(75).name }).locator('[data-open-grade-source]').click();
  await expect(selected).toContainText('МЕТ-75');
  await page.keyboard.press('Escape');
  await navigation('calendar').click();
  await page.keyboard.press('Control+n');
  await expect(page.locator('#action-center')).toBeVisible();
  await page.locator('#action-center-file').setInputFiles(file(76));
  await expect(selected).toContainText('МЕТ-76', { timeout: 30_000 });
  await expect(page.locator('#action-center')).toBeHidden();
  await page.keyboard.press('Escape');
  await navigation('documents').click();
  // Hold the real upload until the user has left Documents.
  await page.route('**/api/documents', async route => {
    await navigation('calendar').click();
    await route.continue();
  }, { times: 1 });
  await input.setInputFiles(file(77));
  await expect(page.locator('#upload-progress')).toContainText('1 сохранён');
  await expect(page.locator('[data-view-panel="calendar"]')).toBeVisible();
  await expect(mapping).toHaveCount(0);
});
