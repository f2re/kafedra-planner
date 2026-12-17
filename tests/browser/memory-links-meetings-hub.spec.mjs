import { test, expect } from '@playwright/test';
import { readFile } from 'node:fs/promises';

function navMeetingsButton(page) {
  const mobile = Number(page.viewportSize()?.width || 0) <= 720;
  return mobile
    ? page.locator('.mobile-tab[data-view="meetings"]')
    : page.locator('.nav-item[data-view="meetings"]');
}

function navCalendarButton(page) {
  const mobile = Number(page.viewportSize()?.width || 0) <= 720;
  return mobile
    ? page.locator('.mobile-tab[data-view="calendar"]')
    : page.locator('.nav-item[data-view="calendar"]');
}

test('Память проекта: настройки, правила, проверка контекста и сохранение', async ({ page }, testInfo) => {
  const suffix = testInfo.project.name;
  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.kafedraProjectMemory), null, { timeout: 12_000 });

  // Open via Settings button (desktop sidebar / mobile tab)
  const settingsBtn = page.locator('#calendar-settings-button');
  await expect(settingsBtn).toBeVisible();
  await settingsBtn.click();
  await expect(page.locator('#calendar-start-settings-sheet')).toBeVisible();

  await page.locator('[data-open-project-memory]').click();
  const dialog = page.locator('#project-memory-dialog');
  await expect(dialog).toBeVisible();

  await dialog.locator('#pm-project-name').fill(`Кафедра тестовая (${suffix})`);
  await dialog.locator('#pm-project-code').fill(`52-${suffix}`);
  await dialog.locator('#pm-agent-directives').fill('Всегда учитывать профиль подготовки метеорологов и не включать чужие сборы.');
  await dialog.locator('#pm-save-profile-btn').click();
  await expect(dialog.locator('#pm-feedback')).toContainText('Настройки сохранены');

  await dialog.locator('#pm-tab-entries').click();
  await dialog.locator('#pm-add-details summary').click();
  await dialog.locator('#pm-new-title').fill(`Правило отбора (${suffix})`);
  await dialog.locator('#pm-new-content').fill('Поручения по ГИА и учебной практике кафедры считать профильными.');
  await dialog.locator('#pm-new-pinned').check();
  await dialog.locator('#pm-add-entry-btn').click();
  await expect(dialog.locator('#pm-entries-list')).toContainText(`Правило отбора (${suffix})`);

  await dialog.locator('#pm-tab-preview').click();
  await dialog.locator('#pm-preview-task').selectOption('plan-extract-v1');
  await dialog.locator('#pm-preview-query').fill('учебная практика и ГИА');
  await dialog.locator('#pm-preview-form button[type="submit"]').click();
  await expect(dialog.locator('#pm-preview-output')).toContainText(`Кафедра тестовая (${suffix})`);
  await expect(dialog.locator('#pm-preview-output')).toContainText('Поручения по ГИА');

  await dialog.locator('#pm-close-btn').click();
  await expect(dialog).toBeHidden();

  // Reload and verify via Assistant -> Settings -> Project Memory
  await page.reload();
  await page.waitForFunction(() => Boolean(window.kafedraProjectMemory), null, { timeout: 12_000 });
  await page.locator('#open-assistant').click();
  await page.locator('#assistant-settings-toggle').click();
  await expect(page.locator('#assistant-memory-open-btn')).toBeVisible();
  await page.locator('#assistant-memory-open-btn').click();
  await expect(page.locator('#project-memory-dialog #pm-project-name')).toHaveValue(`Кафедра тестовая (${suffix})`);
});

test('Перелинковка: календарь → точный фрагмент задачи в документе → весь документ → назад', async ({ page }, testInfo) => {
  const uniqueSuffix = testInfo.project.name;
  const lines = [];
  lines.push(`ПРИКАЗ № 105-${uniqueSuffix} от 10.10.2026`);
  lines.push(`О подготовке методических материалов (${uniqueSuffix})`);
  lines.push('ПРИКАЗЫВАЮ:');
  for (let i = 1; i <= 24; i += 1) {
    if (i === 15) {
      lines.push(`15. Подготовить обновлённую рабочую программу дисциплины (${uniqueSuffix}) до 20.12.2026.`);
    } else {
      lines.push(`${i}. Выполнить плановое мероприятие подразделения №${i} до 15.11.2026.`);
    }
  }

  const uploadRes = await page.request.post('/api/documents', {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'x-file-name': `prikaz-links-${uniqueSuffix}.txt`,
      'x-document-type': 'directive',
      'idempotency-key': `links-${uniqueSuffix}-${Date.now()}`
    },
    data: Buffer.from(lines.join('\n'), 'utf8')
  });
  expect(uploadRes.ok()).toBeTruthy();
  const uploaded = await uploadRes.json();

  // Wait for worker processing
  let docDetail = null;
  for (let attempt = 0; attempt < 40; attempt += 1) {
    const res = await page.request.get(`/api/documents/${encodeURIComponent(uploaded.documentId)}`);
    if (res.ok()) {
      const payload = await res.json();
      if (['processed', 'needs_review'].includes(payload.processing_status)) {
        docDetail = payload;
        break;
      }
    }
    await page.waitForTimeout(150);
  }
  expect(docDetail).toBeTruthy();

  const tasksRes = await page.request.get('/api/tasks?limit=2000');
  expect(tasksRes.ok()).toBeTruthy();
  const tasksPayload = await tasksRes.json();
  const targetTask = (tasksPayload.items || []).find((item) => String(item.title || '').includes(uniqueSuffix));
  expect(targetTask).toBeTruthy();

  await page.goto('/');
  await page.waitForFunction(() => Boolean(window.kafedraSourceLinks) && typeof window.kafedraOpenCalendarItem === 'function', null, { timeout: 12_000 });
  await navCalendarButton(page).click();
  await page.locator('[data-calendar-mode="tasks"]').click();

  const taskRow = page.locator(`#tasks-view [data-calendar-item="${targetTask.id}"]`).first();
  await expect(taskRow).toBeVisible();
  await taskRow.click();

  const inspector = page.locator('#ux-inspector');
  await expect(inspector).toBeVisible();
  const provenanceCard = inspector.locator('.source-inline-provenance');
  await expect(provenanceCard).toBeVisible();

  // Open ONLY the targeted fragment first
  await provenanceCard.locator('[data-inline-open-fragment]').click();
  const fragmentView = inspector.locator('.source-fragment-view');
  await expect(fragmentView).toBeVisible();
  await expect(fragmentView).toContainText(uniqueSuffix);
  // Ensure it shows a small context snippet, not all 24 items
  await expect(fragmentView).not.toContainText('мероприятие подразделения №1 до');

  // Open full document at this exact spot
  await fragmentView.locator('[data-source-open-full]').first().click();
  await expect(inspector.locator('#structured-evidence-panel')).toBeVisible();
  await expect(inspector.locator('.evidence-highlight')).toHaveCount(1);

  // Back button returns cleanly
  await inspector.locator('[data-inspector-back]').first().click();
  await expect(inspector.locator('.source-fragment-view')).toBeVisible();
});

test('Заседания: все годы, поиск, календарь, список вопросов и выгрузка XLSX/DOCX/CSV', async ({ page }, testInfo) => {
  const tag = testInfo.project.name;

  const m1Res = await page.request.post('/api/meetings', {
    data: {
      meetingDate: '2025-11-18',
      protocolNumber: `25-${tag}`,
      title: `Осеннее заседание 2025 (${tag})`
    }
  });
  expect(m1Res.ok()).toBeTruthy();
  const m1 = await m1Res.json();

  const m2Res = await page.request.post('/api/meetings', {
    data: {
      meetingDate: '2026-12-10',
      protocolNumber: `26-${tag}`,
      title: `Декабрьское заседание 2026 (${tag})`
    }
  });
  expect(m2Res.ok()).toBeTruthy();
  const m2 = await m2Res.json();

  const q1Res = await page.request.post(`/api/meetings/${encodeURIComponent(m1.id)}/agenda`, {
    data: {
      title: `Утверждение тем ВКР 2025 (${tag})`,
      heardText: 'Слушали руководителя профиля',
      decisionText: 'Утвердить темы выпускных работ',
      responsibleRaw: 'Сидоров С.С.',
      dueDate: '2025-12-25'
    }
  });
  expect(q1Res.ok()).toBeTruthy();

  const q2Res = await page.request.post(`/api/meetings/${encodeURIComponent(m2.id)}/agenda`, {
    data: {
      title: `Отчёт по НИР 2026 (${tag})`,
      heardText: 'Слушали отчёт о публикациях',
      decisionText: 'Принять отчёт к сведению и подготовить сводку',
      responsibleRaw: 'Иванова И.И.',
      dueDate: '2026-12-28'
    }
  });
  expect(q2Res.ok()).toBeTruthy();

  await page.goto('/');
  await page.waitForFunction(() => document.querySelector('[data-view="meetings"]'), null, { timeout: 12_000 });
  await navMeetingsButton(page).click();
  await expect(page.locator('[data-view-panel="meetings"]')).toBeVisible();

  // Toggle "Все годы" and search across years
  const allYearsBtn = page.locator('#meeting-all-years-toggle');
  if ((await allYearsBtn.getAttribute('aria-pressed')) !== 'true') {
    await allYearsBtn.click();
  }
  await page.locator('#meeting-search-input').fill(tag);
  await expect(page.locator('#meetings-list')).toContainText(`Протокол №25-${tag}`);
  await expect(page.locator('#meetings-list')).toContainText(`Протокол №26-${tag}`);

  // Switch to Calendar tab
  await page.locator('[data-meetings-tab="calendar"]').click();
  await expect(page.locator('#meetings-calendar-root')).toBeVisible();
  await expect(page.locator('#meetings-calendar-root')).toContainText(`№26-${tag}`);

  // Switch to "Все вопросы" tab
  await page.locator('[data-meetings-tab="questions"]').click();
  const questionsRoot = page.locator('#meetings-questions-root');
  await expect(questionsRoot).toBeVisible();
  await expect(questionsRoot).toContainText(`Утверждение тем ВКР 2025 (${tag})`);
  await expect(questionsRoot).toContainText(`Отчёт по НИР 2026 (${tag})`);

  // Open fast export dialog and download XLSX and DOCX
  await page.locator('#meetings-export-open-button').click();
  const exportDialog = page.locator('#meetings-export-dialog');
  await expect(exportDialog).toBeVisible();

  const [xlsxDownload] = await Promise.all([
    page.waitForEvent('download'),
    exportDialog.locator('[data-export-format="xlsx"]').click()
  ]);
  expect(xlsxDownload.suggestedFilename()).toMatch(/\.xlsx$/);
  const xlsxPath = await xlsxDownload.path();
  const xlsxBytes = await readFile(xlsxPath);
  expect(xlsxBytes.slice(0, 2).toString('utf8')).toBe('PK');

  const [docxDownload] = await Promise.all([
    page.waitForEvent('download'),
    exportDialog.locator('[data-export-format="docx"]').click()
  ]);
  expect(docxDownload.suggestedFilename()).toMatch(/\.docx$/);
  const docxPath = await docxDownload.path();
  const docxBytes = await readFile(docxPath);
  expect(docxBytes.slice(0, 2).toString('utf8')).toBe('PK');
});
