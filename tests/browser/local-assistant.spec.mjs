import { test as base, expect } from '@playwright/test';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdir, rm } from 'node:fs/promises';
import { createServer } from 'node:http';
import { createApp } from '../../apps/api/src/app.mjs';
import { createAuthAccount } from '../../packages/auth/src/service.mjs';
import { createPerson } from '../../packages/work-management/src/service.mjs';
import { loadConfig } from '../../packages/config/src/index.mjs';
import { createLogger } from '../../packages/core/src/logger.mjs';
import { ensureDefaultWorkspace } from '../../packages/storage/src/bootstrap.mjs';
import { Database } from '../../packages/storage/src/database.mjs';

async function listen(server) {
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  return `http://127.0.0.1:${server.address().port}`;
}

// Isolate model settings, user commands and the worker queue from other browser tests.
// Only the llama.cpp HTTP server is replaced. Browser requests use the application API.
const test = base.extend({
  firstRun: false,
  local: async ({ page, firstRun }, use, testInfo) => {
    const calls = [];
    const replies = [];
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    const model = createServer(async (request, response) => {
      response.setHeader('content-type', 'application/json');
      if (request.url === '/v1/models') return response.end(JSON.stringify({ data: [{ id: 'test' }] }));
      if (request.url !== '/v1/chat/completions') return response.writeHead(404).end();
      let body = '';
      for await (const chunk of request.setEncoding('utf8')) body += chunk;
      calls.push(JSON.parse(body).messages);
      const content = await replies.shift();
      if (content == null) return response.writeHead(503).end();
      response.end(JSON.stringify({ choices: [{ finish_reason: 'stop', message: { content } }] }));
    });
    const env = {
      KAFEDRA_DATA_DIR: testInfo.outputPath('data'),
      KAFEDRA_LLM_ENABLED: String(!firstRun), KAFEDRA_LLM_MODEL: 'test', KAFEDRA_LLM_ENDPOINT: await listen(model),
      KAFEDRA_WORKER_POLL_MS: '250', KAFEDRA_OCR_ENABLED: 'false', KAFEDRA_LOG_LEVEL: 'error'
    };
    const config = loadConfig(env);
    await mkdir(config.blobDir, { recursive: true });
    await mkdir(config.tempDir, { recursive: true });
    const database = new Database(config.databasePath, { migrationsDir: config.migrationsDir });
    const workspace = ensureDefaultWorkspace(database);
    const admin = createPerson(database, workspace.id, { displayName: 'Администратор кафедры' });
    createAuthAccount(database, workspace.id, {
      personId: admin.id, username: 'admin', role: 'admin', password: 'FixtureAccount2026'
    });
    const app = createApp({ database, config, logger: createLogger('error') });
    const origin = await listen(app);
    let worker;
    const startWorker = () => {
      worker = spawn(process.execPath, ['apps/worker/src/main.mjs'], {
        env: { ...env, PATH: process.env.PATH, TMPDIR: config.tempDir }, stdio: 'inherit'
      });
    };
    try {
      if (testInfo.project.name === 'mobile') await page.emulateMedia({ reducedMotion: 'reduce' });
      if (!firstRun) {
        const login = await page.request.post(origin + '/api/auth/setup-pin', { data: { pin: '8675' } });
        expect(login.ok()).toBe(true);
      }
      const beforePin = [];
      const trackStartup = request => {
        const path = new URL(request.url()).pathname;
        if (['/api/calendar', '/api/notifications', '/api/review', '/api/people',
          '/api/plan-fact/views', '/api/report-matches'].includes(path)) beforePin.push(path);
      };
      if (firstRun) page.on('request', trackStartup);
      await page.goto(origin);
      if (firstRun) {
        const pin = page.locator('#auth-pin-setup-form input[name="pin"]');
        await expect(pin).toBeVisible();
        await expect(page.locator('#auth-login-error')).toBeEmpty();
        await pin.fill('8675');
        await expect(page.locator('#auth-pin-setup-form')).toHaveAttribute('data-pin-stage', 'confirm');
        page.off('request', trackStartup);
        expect(beforePin).toEqual([]);
        await expect(page.locator('#toast')).toBeEmpty();
        await pin.fill('8675');
      }
      await expect(page.locator('#auth-user-control')).toBeVisible();
      await page.waitForFunction(() => Boolean(window.kafedraAssistant));
      await use({ calls, replies, startWorker });
      expect(errors).toEqual([]);
    } finally {
      await page.close();
      for (const server of [app, model]) {
        server.closeAllConnections();
        await new Promise(resolve => server.close(resolve));
      }
      if (worker?.exitCode === null && worker.signalCode === null) {
        const exited = once(worker, 'exit');
        worker.kill('SIGTERM');
        await exited;
      }
      database.close();
      await rm(config.dataDir, { recursive: true, force: true });
    }
  }
});

const action = (page, name) => page.locator('#assistant-sheet').getByRole('button', { name, exact: true });
const inBounds = element => element.evaluate(node => {
  const rect = node.getBoundingClientRect();
  return rect.left >= -1 && rect.right <= innerWidth + 1 && node.scrollWidth <= node.clientWidth + 1;
});

test('Чат ведёт диалог без поиска, отменяется, сохраняет черновик и очищается', async ({ page, local }, testInfo) => {
  const opener = page.locator('#open-assistant');
  await page.keyboard.press('Alt+a');
  await expect(page.locator('#assistant-chat-input')).toBeFocused();
  await action(page, 'Инструменты').click();
  await expect(page.locator('#assistant-input')).toBeVisible();
  await action(page, 'Чат').click();
  await page.keyboard.press('Escape');
  await expect(page.locator('#assistant-sheet')).toBeHidden();
  await opener.click();
  const input = page.locator('#assistant-chat-input');
  const log = page.locator('#assistant-chat-log');
  const send = action(page, 'Отправить');
  await expect(input).toBeFocused();
  const message = 'Назови пример атмосферного явления.';
  const answer = 'Например, <b>туман</b>.';
  const followup = 'А зимой?';
  const slow = Promise.withResolvers();
  local.replies.push(answer, 'Возможна изморозь.', slow.promise, null, 'Летом бывает роса.');
  const outbound = page.waitForRequest('**/api/assistant/chat');
  await input.fill(message);
  await input.press('Enter');
  const sent = await outbound;
  expect(sent.headers()['x-assistant-account']).toBe(await page.evaluate(() => window.kafedraAuthContext.user.id));
  await expect(log).toContainText(answer);
  await expect(log.locator('b')).toHaveCount(0);
  await input.fill(followup);
  await send.click();
  await expect(log).toContainText('Возможна изморозь.');
  expect(local.calls[1].filter(turn => turn.role !== 'system')).toEqual([
    { role: 'user', content: message }, { role: 'assistant', content: answer }, { role: 'user', content: followup }
  ]);
  await input.fill('А летом?');
  await send.click();
  await expect.poll(() => local.calls.length).toBe(3);
  await action(page, 'Остановить').click();
  slow.resolve('Запоздалый ответ');
  await expect(input).toHaveValue('А летом?');
  await send.click();
  await expect.poll(() => local.calls.length).toBe(4);
  await expect(page.locator('#assistant-chat-status')).toContainText(/ошиб|недоступ|не удалось|повтор/i);
  await expect(input).toHaveValue('А летом?');
  await send.click();
  await expect(log).toContainText('Летом бывает роса.');
  await expect(log).not.toContainText('Запоздалый ответ');
  expect(local.calls[4]).toEqual(local.calls[2]);
  expect(await inBounds(log)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('chat.png') });
  await action(page, 'Новый чат').click();
  await expect(log).not.toContainText(message);
  await page.keyboard.press('Escape');
  await expect(opener).toBeFocused();
  await opener.click();
  await expect(log).not.toContainText(answer);
  await input.fill('Частный черновик');
  await page.evaluate(() => window.dispatchEvent(new CustomEvent('kafedra-auth-changed', { detail: { authenticated: false } })));
  await expect(input).toHaveValue('');
});

async function savedPlugins(page) {
  const response = await page.request.get(new URL('/api/assistant/plugins', page.url()).href);
  expect(response.ok()).toBe(true);
  return (await response.json()).plugins;
}

test.describe('Первый запуск без ИИ', () => {
  test.use({ firstRun: true });

  test('Ассистент объясняет, как создать программу вручную', async ({ page, local }, testInfo) => {
    // The preferences control joins the toolbar after the initial page load.
    await expect(page.locator('#preference-controls-button')).toBeVisible();
    await expect(page.locator('#month-view [data-calendar-date]').first()).toBeVisible();
    const opener = page.getByRole('button', { name: 'Ассистент кафедры', exact: true });
    await expect(opener).toContainText('Ассистент');
    await expect(opener).toBeInViewport();
    expect(await inBounds(opener)).toBe(true);
    expect(await inBounds(page.locator('.topbar-actions'))).toBe(true);
    await page.screenshot({ scale: 'css', path: testInfo.outputPath('first-use.png') });
    await opener.press('Enter');
    await expect(page.locator('#assistant-status-badge')).toContainText('ИИ выключен');
    await action(page, 'Плагины').press('Enter');
    const sheet = page.locator('#assistant-plugins');
    const kind = sheet.getByLabel('Тип плагина');
    await expect(kind).toHaveAccessibleDescription(/вручную.*без ИИ/iu);
    await kind.selectOption('prompt');
    await expect(kind).toHaveAccessibleDescription(/подключите локальную модель/iu);
    await kind.selectOption('javascript');
    await expect(kind).toHaveAccessibleDescription(/вручную.*без ИИ/iu);
    const manual = action(page, 'Заполнить вручную');
    await expect(manual).toBeInViewport();
    await page.screenshot({ scale: 'css', path: testInfo.outputPath('manual.png') });
    await sheet.getByLabel('Что должен делать плагин?').fill('Подсчитай число символов.');
    await expect(action(page, 'Предложить')).toBeDisabled();
    await page.keyboard.press('Tab');
    await expect(manual).toBeFocused();
    await page.keyboard.press('Enter');
    const title = sheet.getByLabel('Название', { exact: true });
    await expect(title).toBeFocused();
    await title.fill('Длина строки');
    await page.keyboard.press('Tab');
    const editor = sheet.getByLabel('Код программы');
    await expect(editor).toBeFocused();
    await editor.fill('return text.length;');
    await action(page, 'Сохранить').press('Enter');
    await expect(sheet.getByRole('status')).toContainText('Плагин сохранён');
    expect(await savedPlugins(page)).toMatchObject([{ title: 'Длина строки', code: 'return text.length;' }]);
    expect(local.calls).toHaveLength(0);
  });
});

test('Команду ИИ можно сгенерировать, проверить, сохранить и доработать после повторного открытия', async ({ page, local }, testInfo) => {
  await page.locator('#open-assistant').click();
  await action(page, 'Плагины').click();
  const sheet = page.locator('#assistant-plugins');
  await sheet.locator('#plugin-kind').selectOption('prompt');
  const description = sheet.getByLabel('Что должен делать плагин?');
  const title = 'Сводка наблюдений';
  const instruction = 'Перечисли явления погоды в порядке наблюдения.';
  const changed = 'Перечисли явления погоды вместе со временем наблюдения.';
  const badDraft = Promise.withResolvers();
  local.replies.push(badDraft.promise, JSON.stringify({ title, instruction }), 'Туман, дождь.',
    JSON.stringify({ title, instruction: changed }), 'Утром туман. Днём дождь.');
  const goal = 'Выдели погодные явления из журнала.';
  await description.fill(goal);
  await action(page, 'Предложить').click();
  const status = sheet.getByRole('status');
  await expect(status).toContainText('Готовим черновик');
  await expect(action(page, 'Остановить')).toBeInViewport();
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('draft-pending.png') });
  badDraft.resolve('некорректный ответ');
  await expect(status).toContainText('Модель не составила корректный плагин');
  await expect(status).toBeInViewport();
  await expect(description).toHaveValue(goal);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('draft-error.png') });
  await expect(action(page, 'Предложить')).toBeEnabled();
  await action(page, 'Предложить').click();
  await expect(sheet.getByLabel('Название', { exact: true })).toHaveValue(title);
  await expect(sheet.getByLabel('Инструкция', { exact: true })).toHaveValue(instruction);
  expect(local.calls[1].at(-1).content).toContain(goal);
  await expect(status).toBeInViewport();
  await expect(action(page, 'Сохранить')).toBeInViewport();
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('draft.png') });
  const source = 'Утром был туман, днём прошёл дождь.';
  const text = sheet.getByLabel('Текст для обработки');
  await text.fill(source);
  await action(page, 'Выполнить').click();
  await expect(sheet).toContainText('Туман, дождь.');
  expect(await savedPlugins(page)).toHaveLength(0);
  // A lost response after a committed save must allow a safe retry of the same draft.
  await page.route('**/api/assistant/plugins', async route => {
    const persisted = await route.fetch();
    expect(persisted.ok()).toBe(true);
    await route.abort('connectionreset');
  }, { times: 1 });
  await action(page, 'Сохранить').click();
  await expect(status).toContainText('Нет связи');
  await expect(status).toBeInViewport();
  await expect(sheet.getByLabel('Инструкция', { exact: true })).toHaveValue(instruction);
  await action(page, 'Сохранить').click();
  await expect(action(page, 'Доработать')).toBeVisible();
  await page.reload();
  await expect(page.locator('#auth-user-control')).toBeVisible();
  await page.locator('#open-assistant').click();
  await action(page, 'Плагины').click();
  await sheet.getByRole('combobox', { name: 'Плагин', exact: true }).selectOption({ label: title });
  await action(page, 'Доработать').click();
  await sheet.getByLabel('Что изменить?').fill('Указывай время наблюдения');
  await action(page, 'Предложить').click();
  await expect(sheet.getByLabel('Инструкция', { exact: true })).toHaveValue(changed);
  expect(local.calls[3].at(-1).content).toContain(instruction);
  await action(page, 'Сохранить').click();
  await expect(action(page, 'Доработать')).toBeVisible();
  await text.fill(source);
  await action(page, 'Выполнить').click();
  await expect(sheet).toContainText('Утром туман. Днём дождь.');
  expect(JSON.stringify(local.calls[4])).toContain(changed);
  expect(await savedPlugins(page)).toEqual([{ id: expect.any(String), title, instruction: changed, revision: 2 }]);
  expect(await inBounds(sheet)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('plugins.png') });
});

test('Программа на JavaScript исправляется с помощью модели и выполняется без неё', async ({ page, local }, testInfo) => {
  await page.locator('#open-assistant').click();
  await action(page, 'Плагины').click();
  const sheet = page.locator('#assistant-plugins');
  const editor = sheet.getByLabel('Код программы');
  const name = sheet.getByLabel('Название', { exact: true });
  const text = sheet.getByLabel('Текст для обработки');
  const output = sheet.getByRole('region', { name: 'Результат программы' });
  const run = action(page, 'Выполнить');
  const generated = { title: 'Температура воздуха', code: 'return Math.min(...JSON.parse(text));' };
  const title = 'Суточная температура';
  const code = 'const t = JSON.parse(text); return Math.min(...t);';
  const changed = 'const t = JSON.parse(text);\nreturn Math.max(...t) - Math.min(...t);';
  local.replies.push(JSON.stringify(generated), JSON.stringify({ title, code: changed }));
  await expect(sheet.getByLabel('Тип плагина')).toHaveValue('javascript');
  await sheet.getByLabel('Что должен делать плагин?').fill('Найди минимум в массиве температур JSON.');
  await action(page, 'Предложить').click();
  await expect(editor).toHaveValue(generated.code);
  await expect(name).toHaveValue(generated.title);
  await expect(action(page, 'Сохранить')).toBeInViewport();
  expect(await inBounds(sheet)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('program-draft.png') });

  await name.fill(title);
  await editor.fill(code);
  await expect(editor).toHaveValue(code);
  const invalid = 'Пропуск наблюдения';
  await text.fill(invalid);
  await run.click();
  await expect(sheet.getByRole('status')).toContainText('Ошибка выполнения');
  await expect(sheet.getByRole('status')).toBeInViewport();
  await expect(editor).toHaveValue(code);
  await expect(text).toHaveValue(invalid);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('program-error.png') });
  const sample = '[8, -12, 11]';
  await text.fill(sample);
  await run.click();
  await expect(output).toHaveText('-12');
  await expect(output).toBeInViewport();
  expect(local.calls).toHaveLength(1);
  expect(await savedPlugins(page)).toHaveLength(0);
  await action(page, 'Сохранить').click();
  await expect(sheet.getByRole('status')).toContainText('Плагин сохранён');
  await expect(sheet.getByRole('status')).toBeInViewport();
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('program-saved.png') });
  await action(page, 'Доработать').click();

  const request = 'Вместо минимума рассчитай разницу между максимумом и минимумом.';
  await sheet.getByLabel('Что изменить?').fill(request);
  const draft = page.waitForRequest('**/api/assistant/plugins/draft');
  await action(page, 'Предложить').click();
  expect((await draft).postDataJSON()).toEqual({ kind: 'javascript', request, base: { title, code } });
  await expect(editor).toHaveValue(changed);
  expect(local.calls[1].at(-1).content).toContain(code);
  expect(JSON.stringify(local.calls[1])).not.toContain(sample);
  await action(page, 'Сохранить').click();
  await expect(action(page, 'Доработать')).toBeVisible();
  expect(await savedPlugins(page)).toEqual([{ id: expect.any(String), title, code: changed, revision: 2 }]);

  // Turn the model off in this test's private data directory before reopening the program.
  const settings = await page.evaluate(async () => {
    const response = await fetch('/api/assistant/config', {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ enabled: false })
    });
    return response.json();
  });
  expect(settings.saved.enabled).toBe(false);
  await page.reload();
  await expect(page.locator('#auth-user-control')).toBeVisible();
  await page.locator('#open-assistant').click();
  await action(page, 'Плагины').click();
  await sheet.getByRole('combobox', { name: 'Плагин', exact: true }).selectOption({ label: title });
  await expect(text).toHaveValue('');
  await sheet.locator('#plugin-source summary').click();
  await expect(sheet.locator('#plugin-source pre')).toHaveText(changed);
  await sheet.locator('#plugin-source summary').click();
  await text.fill('[3, 7, -9]');
  await run.click();
  await expect(output).toHaveText('16');
  await expect(output).toBeInViewport();
  expect(local.calls).toHaveLength(2);
  expect(await inBounds(sheet)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('program.png') });
});

test('В карточке обработанного файла появляются только проверенные цитаты без перезагрузки', async ({ page, local }, testInfo) => {
  local.startWorker();
  const result = Promise.withResolvers();
  local.replies.push(result.promise);
  const quote = 'Срок передачи журнала до 20 ноября.';
  const body = `Записка о наблюдениях\n${quote}`;
  const selector = testInfo.project.name === 'mobile' ? '.mobile-tab' : '.nav-item';
  await page.locator(`${selector}[data-view="documents"]`).click();
  await expect(page.locator('#documents-table .empty-state')).toContainText(/автоматическ/iu);
  await page.locator('#folder-sync-open-btn').focus();
  await page.keyboard.press('Tab');
  const file = page.locator('#file-input');
  await expect(file).toBeFocused();
  await expect(file).toHaveAccessibleName('Добавить документы');
  const upload = page.locator('label.file-button:focus-within');
  await expect(upload).toBeInViewport();
  await expect(upload).not.toHaveCSS('outline-style', 'none');
  expect(await inBounds(upload)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('upload-focus.png') });
  const chooser = page.waitForEvent('filechooser');
  await page.keyboard.press('Enter');
  const uploaded = page.waitForResponse(response => response.url().endsWith('/api/documents') && response.request().method() === 'POST');
  await (await chooser).setFiles({ name: 'Журнал погоды.txt', mimeType: 'text/plain', buffer: Buffer.from(body) });
  const { documentId } = await (await uploaded).json();
  await expect.poll(() => local.calls.length).toBe(1);
  await page.locator(`[data-document-id="${documentId}"] .document-open`).click();
  const analysis = page.locator('#ux-inspector #document-analysis');
  await expect(analysis).toHaveAttribute('data-status', 'running');
  result.resolve(JSON.stringify({ items: [
    { label: 'Срок', quote }, { label: 'Срок', quote: 'Несуществующий срок до 31 декабря.' }
  ] }));
  await expect(analysis).toHaveAttribute('data-status', 'partial');
  await expect(page.locator('#ux-inspector')).not.toContainText('unknown');
  if (testInfo.project.name === 'desktop') {
    const title = await page.locator('#page-title').boundingBox();
    const controls = await page.locator('.topbar-actions').boundingBox();
    expect(title.y + title.height <= controls.y || title.x + title.width <= controls.x).toBe(true);
  }
  await expect(analysis.locator('blockquote')).toHaveText(quote);
  await expect(analysis).toContainText(/строк[аи]\s+2/i);
  await expect(analysis).not.toContainText('31 декабря');
  const original = await page.request.get(new URL(`/api/documents/${documentId}/content?variant=original`, page.url()).href);
  expect(await original.text()).toEqual(body);
  await analysis.scrollIntoViewIfNeeded();
  expect(await inBounds(analysis)).toBe(true);
  await page.screenshot({ scale: 'css', path: testInfo.outputPath('analysis.png') });
  expect(local.calls).toHaveLength(1);
  local.replies.push(JSON.stringify({ items: [{ label: 'Срок', quote }] }));
  await analysis.getByRole('button', { name: 'Повторить разбор' }).click();
  await expect(analysis).toHaveAttribute('data-status', 'completed');
  await expect(analysis.locator('blockquote')).toHaveText(quote);
  await expect(analysis).toContainText('Версия 1');
  expect(local.calls).toHaveLength(2);
});
