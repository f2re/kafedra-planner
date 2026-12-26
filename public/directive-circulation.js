const esc = text => String(text ?? '').replaceAll('&', '&amp;').replaceAll('<', '&lt;')
  .replaceAll('>', '&gt;').replaceAll('"', '&quot;').replaceAll("'", '&#39;');

async function upload(file, max) {
  if (!file?.size || file.size > max * 1024 * 1024) throw new Error(`Выберите файл до ${max} МБ.`);
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(reader.result.split(',')[1]);
    reader.onerror = () => reject(new Error('Не удалось прочитать файл.'));
    reader.readAsDataURL(file);
  });
}

async function api(path, payload) {
  const response = await fetch(path, payload ? {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(payload)
  } : {});
  const data = await response.json();
  if (!response.ok) throw new Error(data?.error?.message || 'Не удалось открыть лист.');
  return data;
}

function form(data) {
  const suggested = new Set(data.suggested);
  return `<details data-compose ${data.detected && !data.sheet ? 'open' : ''}>
    <summary>${data.sheet ? 'Изменить содержание или состав' : 'Подготовить лист доведения'}</summary>
    <form data-circ-form>
      <label>Что довести<textarea name="content" rows="4" maxlength="12000" required>${esc(data.content)}</textarea></label>
      ${data.multiple && !data.sheet ? '<p>Найдено несколько пунктов. Проверьте, что у них общий круг адресатов.' + (data.conflictingDates ? ' Сроки отличаются. Укажите дату.' : '') + '</p>' : ''}
      <label>Срок ознакомления<input type="date" name="due" value="${esc(data.due)}"></label>
      <fieldset><legend>Кого ознакомить · <span data-counter>${suggested.size}</span></legend>
        <label><input type="checkbox" data-all ${suggested.size && data.people.every(p => suggested.has(p.id)) ? 'checked' : ''}> Выбрать всех</label>
        <div class="circulation-people">${data.people.map(p => `<label><input type="checkbox" name="recipient" value="${esc(p.id)}" ${suggested.has(p.id) ? 'checked' : ''}> ${esc(p.name)}${p.position ? ' · ' + esc(p.position) : ''}${p.unit ? ' · ' + esc(p.unit) : ''}</label>`).join('') || 'Сначала добавьте сотрудников в разделе «Структура и назначения».'}</div>
      </fieldset>
      <p>${data.sheet ? 'Изменение текста или срока создаст новую редакцию для ознакомления. Старые подтверждения сохранятся в истории.' : 'Проверьте адресатов. Выбор сотрудника не меняет его прав на распоряжение.'}</p>
      <button class="primary-button" type="submit">Сформировать лист</button>
    </form>
  </details>`;
}

function sheetMarkup(data, url) {
  const s = data.sheet;
  if (!s) return '';
  const file = url + '/' + encodeURIComponent(s.id);
  return `<p class="circulation-text">${esc(s.content)}</p>
    ${s.due ? '<p>Срок ознакомления · ' + esc(s.due) + '</p>' : ''}
    ${data.manage ? `<details><summary>Состав и отметки · ${s.done} из ${s.rows.length}</summary>
        ${s.rows.map(r => `<p>${esc(r.name)} · ${esc(r.position)} — ${r.date ? esc(r.date) + (r.paper ? ' · скан' : ' · лично') : r.access ? 'ожидается' : 'бумажный лист'}</p>`).join('')}
      </details>
      <div class="circulation-actions">
        <a class="secondary-button" href="${file}/blank">Бланк DOCX</a>
        <button type="button" class="secondary-button" data-pdf>Скачать PDF</button>
        <button type="button" class="secondary-button" data-print>Открыть для печати</button>
      </div>
      ${s.scans.map((scan, i) => `<a href="${file}/scans/${esc(scan)}">Скан ${i+1}</a> `).join('')}
      ${s.rows.some(r => !r.date) ? `<details><summary>Добавить подписанный скан</summary>
        <form data-paper>
          <label>PDF, PNG или JPEG до 8 МБ<input type="file" name="scan" accept="application/pdf,image/png,image/jpeg" required></label>
          <fieldset><legend>Чьи подписи есть на скане</legend>
          ${s.rows.filter(r => !r.date).map(r => `<label><input type="checkbox" name="recipient" value="${esc(r.id)}"> ${esc(r.name)}</label>`).join('')}</fieldset>
          <button class="secondary-button" type="submit">Сохранить отметки по скану</button>
        </form></details>` : ''}
    ` : ''}
    ${data.personal && s.mine ? s.mine.date ? `<p>Ознакомление отмечено · ${esc(s.mine.date)}</p>` :
      `<form data-sign>
        <p>${esc(data.heading)}</p>
        <label>${data.hasSample ? 'Заменить мой образец' : 'Мой образец подписи'} · PNG до 1 МБ
          <input type="file" name="sample" accept="image/png" ${data.hasSample ? '' : 'required'}></label>
        <p>Образец сохранится для следующих листов. Для каждого потребуется ваше подтверждение.</p>
        <button class="primary-button" type="submit">Ознакомлен, применить мою подпись</button>
      </form>` : ''}`;
}

export async function mountCirculation(host, item, onPending) {
  if (!host || !item?.id) return;
  const root = '/api/directive-archive/' + encodeURIComponent(item.id) + '/circulation';
  let data;
  const render = next => {
    data = next;
    if (!host.isConnected) return;
    onPending?.(Boolean(data.sheet?.mine && !data.sheet.mine.date));
    host.hidden = !(data.manage || data.sheet || data.hasSample);
    if (host.hidden) return;
    host.classList.add('circulation');
    const count = data.sheet && data.manage ? ' · ' + data.sheet.done + ' из ' + data.sheet.rows.length : '';
    host.innerHTML = `<h3>Доведение${count}</h3>
      ${data.stale ? '<p role="alert">Распоряжение изменилось. Нужен новый лист.</p>' : ''}
      ${sheetMarkup(data, root)}
      ${data.manage ? form(data) : ''}
      ${data.manage && data.history.length ? `<details><summary>Предыдущие редакции</summary>${data.history.map(s => `<p><a href="${root}/${esc(s.id)}/blank">Бланк от ${esc(s.date)}</a> · <a href="${root}/${esc(s.id)}/pdf">PDF</a> · ${s.done} из ${s.total} ${s.scans.map((id,i) => `<a href="${root}/${esc(s.id)}/scans/${esc(id)}">Скан ${i+1}</a>`).join(' ')}</p>`).join('')}</details>` : ''}
      ${data.manage ? `<details><summary>Образец бланка · ${data.custom ? 'свой' : 'встроенный'}</summary>
        <p>Свой бланк применяется к DOCX без подписей. PDF с отметками выпускается на встроенном бланке.</p>
        <p>В DOCX оставьте поля {{DOCUMENT}} и {{CONTENT}}. В строке таблицы укажите {{N}}, {{NAME}}, {{POSITION}}, {{DATE}} и {{SIGN}}. Для срока используйте {{DUE}}.</p>
        <a href="${root}/example">Скачать пример DOCX</a>
        <form data-template><input type="file" aria-label="Бланк DOCX" name="template" accept=".docx" required>
        <button type="submit" class="secondary-button">Применить к этому распоряжению</button></form>
        ${data.custom ? '<button class="quiet-button" type="button" data-default>Вернуть встроенный бланк</button>' : ''}
      </details>` : ''}
      ${data.personal && data.hasSample ? '<button type="button" class="quiet-button" data-revoke>Удалить мой образец для будущих листов</button>' : ''}
      <p role="status" data-circ-status></p>`;
  };
  try { render(await api(root)); }
  catch (e) {
    if (!host.isConnected) return;
    host.hidden = false;
    host.innerHTML = '<p role="alert"></p><button type="button" class="secondary-button">Повторить загрузку листа</button>';
    host.querySelector('p').textContent = e.message;
    host.querySelector('button').onclick = () => mountCirculation(host, item, onPending);
    return;
  }
  let busy = false;
  const run = async fn => {
    if (busy) return;
    busy = true;
    const status = host.querySelector('[data-circ-status]');
    status.textContent = 'Подготовка…';
    const enabled = [...host.querySelectorAll('button:enabled')];
    enabled.forEach(b => b.disabled = true);
    try {
      const result = await fn();
      if (result) render(result);
      status.textContent = '';
    } catch (e) { status.textContent = e.message; }
    finally { busy = false; enabled.forEach(b => b.disabled = false); }
  };
  host.addEventListener('change', e => {
    const f = e.target.closest('[data-circ-form]');
    if (!f) return;
    const boxes = [...f.querySelectorAll('[name=recipient]')];
    if (e.target.matches('[data-all]')) boxes.forEach(b => b.checked = e.target.checked);
    const n = boxes.filter(b => b.checked).length;
    f.querySelector('[data-counter]').textContent = n;
    f.querySelector('[data-all]').checked = n > 0 && n === boxes.length;
  });
  host.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target, fields = new FormData(f);
    run(async () => {
      const ids = fields.getAll('recipient');
      const current = { revision: data.revision, sheetId: data.sheet?.id || null };
      if (f.matches('[data-sign]')) {
        const image = fields.get('sample');
        return api(root + '/sign', { ...current, sample: image.size ? await upload(image, 1) : null, sampleId: data.sampleId });
      }
      if (f.matches('[data-template]')) return api(root + '/template', { ...current, docx: await upload(fields.get('template'), 2) });
      if (!ids.length) throw new Error('Выберите хотя бы одного сотрудника.');
      if (f.matches('[data-paper]')) return api(root + '/paper', { ...current, ids, scan: await upload(fields.get('scan'), 8) });
      return api(root, { ...current, ids, content: fields.get('content'), due: fields.get('due') });
    });
  });
  host.addEventListener('click', e => {
    const b = e.target.closest('button');
    if (!b || busy) return;
    if (b.hasAttribute('data-revoke')) run(() => api(root + '/revoke', { sampleId: data.sampleId }));
    if (b.hasAttribute('data-default')) run(() => api(root + '/template', { revision: data.revision, docx: null }));
    if (b.hasAttribute('data-print') || b.hasAttribute('data-pdf')) {
      const preview = b.hasAttribute('data-print') ? window.open('about:blank','_blank') : null;
      run(async () => {
        try {
          const response = await fetch(root + '/' + encodeURIComponent(data.sheet.id) + '/pdf');
          if (!response.ok) throw new Error((await response.json()).error?.message || 'Не удалось получить PDF.');
          const url = URL.createObjectURL(await response.blob());
          if (preview) { preview.opener = null; preview.location.replace(url); }
          else {
            const a = document.createElement('a');
            a.href = url; a.download = 'Лист доведения.pdf'; a.click();
          }
          setTimeout(() => URL.revokeObjectURL(url), 120000);
        } catch (e) { preview?.close(); throw e; }
      });
    }
  });
}
