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

const personText = row => [row.name, row.position, row.unit].filter(Boolean).join(' · ');
const dateText = date => date?.split('-').reverse().join('.');
const normalize = text => text.toLowerCase().replaceAll('ё', 'е').trim();

function form(data) {
  const suggested = new Set(data.suggested);
  const available = new Set(data.people.map(person => person.id));
  const missing = data.sheet?.rows.filter(row => !available.has(row.id)) || [];
  return `<details data-compose ${data.detected && !data.sheet ? 'open' : ''}>
    <summary>${data.sheet ? 'Изменить содержание или состав' : 'Подготовить лист доведения'}</summary>
    <form data-circ-form>
      <label>Что довести<textarea name="content" rows="4" maxlength="12000" required>${esc(data.content)}</textarea></label>
      ${data.multiple && !data.sheet ? '<p>Найдено несколько пунктов. Проверьте, что у них общий круг адресатов.' + (data.conflictingDates ? ' Сроки отличаются. Укажите дату.' : '') + '</p>' : ''}
      <label>Срок ознакомления<input type="date" name="due" value="${esc(data.due)}" ${data.conflictingDates && !data.sheet ? 'required' : ''}></label>
      <fieldset><legend>Кого ознакомить</legend>
        ${missing.length ? `<p role="alert">В новый лист не войдут отсутствующие в составе сотрудники — ${esc(missing.map(p => p.name).join(', '))}.</p>` : ''}
        ${data.people.length ? `
          <label>ФИО, должность или подразделение<input type="search" data-recipient-search autocomplete="off" enterkeyhint="search"></label>
          <label><input type="checkbox" data-all><span data-scope></span></label>
          <div class="circulation-people">${data.people.map(p => `<label><input type="checkbox" name="recipient" value="${esc(p.id)}" ${suggested.has(p.id) ? 'checked' : ''}> ${esc(personText(p))}</label>`).join('')}</div>
          <p role="status" data-counter></p>
        ` : 'Сначала добавьте сотрудников в разделе «Структура и назначения».'}
      </fieldset>
      ${data.people.length ? `<details data-sheet-preview>
        <summary>Проверить текст и список</summary>
        <strong>${esc(data.heading)}</strong>
        <p class="circulation-text" data-preview-content></p>
        <p data-preview-due></p>
        <ol class="circulation-people"></ol>
      </details>
      <p>${data.sheet ? 'При смене текста или срока нужно ознакомиться заново. Прежние отметки останутся в истории.' : 'Выбор сотрудника не меняет его прав на распоряжение.'}</p>
      <button class="primary-button" type="submit">Сформировать лист</button>` : ''}
    </form>
  </details>`;
}

function bindRecipients(form) {
  const search = form.querySelector('[data-recipient-search]');
  if (!search) return;
  const all = form.querySelector('[data-all]');
  const preview = form.querySelector('[data-sheet-preview]');
  const rows = [...form.querySelectorAll('[name=recipient]')].map(box => ({
    box, label: box.closest('label'), text: normalize(box.closest('label').textContent)
  }));
  function showPreview() {
    if (!preview.open) return;
    const { content, due } = form.elements;
    preview.querySelector('[data-preview-content]').textContent = content.value.trim() || 'Введите текст листа.';
    preview.querySelector('[data-preview-due]').textContent = due.value ? 'Срок ознакомления · ' + dateText(due.value) : '';
    const selected = rows.filter(row => row.box.checked);
    preview.querySelector('ol').innerHTML = selected.map(row => `<li>${esc(row.label.textContent.trim())}</li>`).join('');
  }
  function refresh() {
    const query = normalize(search.value);
    const words = query.split(/\s+/u);
    const visible = rows.filter(row => {
      row.label.hidden = !words.every(word => row.text.includes(word));
      return !row.label.hidden;
    });
    all.disabled = !visible.length;
    all.checked = visible.length > 0 && visible.every(row => row.box.checked);
    all.indeterminate = !all.checked && visible.some(row => row.box.checked);
    form.querySelector('[data-scope]').textContent = !query ? 'Выбрать всех' :
      visible.length ? 'Выбрать найденных · ' + visible.length : 'Совпадений нет. Измените запрос.';
    form.querySelector('[data-counter]').textContent = 'В листе · ' + rows.filter(r => r.box.checked).length + ' из ' + rows.length;
    showPreview();
  }
  // Filtering never disables or clears a checked recipient outside the search.
  search.addEventListener('keydown', event => { if (event.key === 'Enter') event.preventDefault(); });
  form.addEventListener('input', event => {
    if (event.target === all) {
      for (const row of rows) if (!row.label.hidden) row.box.checked = all.checked;
    }
    if (event.target === search || event.target.type === 'checkbox') refresh();
    else showPreview();
  });
  preview.addEventListener('toggle', showPreview);
  refresh();
}

function bindSignature(form) {
  const input = form.elements.sample;
  const canvas = form.querySelector('canvas');
  const submit = form.querySelector('[type=submit]');
  const reset = form.querySelector('[data-clear-sample]');
  const status = form.querySelector('[role=status]');
  let prepared;
  async function preview() {
    const file = input.files[0];
    prepared = null;
    canvas.hidden = true;
    canvas.width = 0;
    reset.hidden = !file;
    submit.disabled = Boolean(file) || input.required;
    status.textContent = file ? 'Готовим образец…' : '';
    if (!file) return;
    let image;
    try {
      if (!file.size || file.size > 8 * 1024 * 1024) throw new Error('Выберите файл до 8 МБ.');
      const head = new DataView(await file.slice(0, 8).arrayBuffer());
      const png = head.byteLength === 8 && head.getUint32(0) === 0x89504e47 && head.getUint32(4) === 0x0d0a1a0a;
      const jpeg = head.byteLength >= 3 && head.getUint16(0) === 0xffd8 && head.getUint8(2) === 0xff;
      if (!png && !jpeg) throw new Error('Выберите изображение PNG или JPEG.');
      image = await createImageBitmap(file);
      if (!form.isConnected || input.files[0] !== file) return;
      // Keep the aspect ratio and strip photo metadata. Only these pixels can be submitted.
      const ratio = Math.min(1, 768 / image.width, 288 / image.height);
      canvas.width = Math.max(1, Math.round(image.width * ratio));
      canvas.height = Math.max(1, Math.round(image.height * ratio));
      canvas.getContext('2d').drawImage(image, 0, 0, canvas.width, canvas.height);
      canvas.hidden = false;
      prepared = file;
      submit.disabled = false;
      status.textContent = 'Проверьте, что видна только ваша подпись.';
    } catch (error) {
      if (input.files[0] === file) status.textContent = error instanceof DOMException
        ? 'Не удалось прочитать изображение. Выберите другой PNG или JPEG.' : error.message;
    } finally { image?.close(); }
  }
  input.addEventListener('change', preview);
  reset.addEventListener('click', () => { input.value = ''; preview(); input.focus(); });
  preview();
  return () => {
    const file = input.files[0];
    if (!file && !input.required) return null;
    if (!file || file !== prepared) throw new Error('Проверьте образец подписи.');
    return canvas.toDataURL('image/png').split(',')[1];
  };
}

function sheetMarkup(data, url) {
  const s = data.sheet;
  if (!s) return '';
  const file = url + '/' + encodeURIComponent(s.id);
  return `<p class="circulation-text">${esc(s.content)}</p>
    ${s.due ? '<p>Срок ознакомления · ' + esc(dateText(s.due)) + '</p>' : ''}
    ${data.manage ? `<details><summary>Состав и отметки · ${s.done} из ${s.rows.length}</summary>
        ${s.rows.map(r => `<p>${esc(personText(r))} — ${r.date ? esc(dateText(r.date)) + (r.paper ? ' · скан' : ' · лично') : r.access ? 'ожидает ознакомления' : 'нужна подпись на бумаге'}</p>`).join('')}
      </details>
      <p class="circulation-note">В DOCX остаются пустые строки для подписи. В PDF видны личные подписи и отметки о сканах.</p>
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
          ${s.rows.filter(r => !r.date).map(r => `<label><input type="checkbox" name="recipient" value="${esc(r.id)}"> ${esc(personText(r))}</label>`).join('')}</fieldset>
          <button class="secondary-button" type="submit">Сохранить отметки по скану</button>
        </form></details>` : ''}
    ` : ''}
    ${data.personal && s.mine ? s.mine.date ? `<p>Ознакомление отмечено · ${esc(dateText(s.mine.date))}</p>` :
      `<form data-sign>
        <p>${esc(data.heading)}</p>
        <label>${data.hasSample ? 'Заменить мой образец' : 'Мой образец подписи'} · PNG или JPEG до 8 МБ
          <input type="file" name="sample" accept="image/png,image/jpeg" ${data.hasSample ? '' : 'required'}></label>
        <canvas hidden aria-label="Предпросмотр моей подписи" role="img"></canvas>
        <p role="status"></p>
        <button type="button" class="quiet-button" data-clear-sample hidden>${data.hasSample ? 'Оставить сохранённый образец' : 'Убрать изображение'}</button>
        <p class="circulation-note">${data.hasSample ? 'При подтверждении новый образец заменит сохранённый. Без замены используется прежний.' : 'При подтверждении образец сохранится для следующих листов.'} Каждый лист вы подписываете отдельно.</p>
        <button class="primary-button" type="submit">Ознакомлен, применить мою подпись</button>
      </form>` : ''}`;
}

export async function mountCirculation(host, item, onPending) {
  if (!host || !item?.id) return;
  const root = '/api/directive-archive/' + encodeURIComponent(item.id) + '/circulation';
  let data, signature;
  const render = next => {
    if (!host.isConnected) return;
    // Keep edits while setting up the form template or recording a receipt on this edition.
    const draft = data?.manage && next.manage && data.revision === next.revision
      && data.sheet?.id === next.sheet?.id && JSON.stringify(data.people) === JSON.stringify(next.people)
      && host.querySelector('[data-compose]');
    const pendingSign = data?.personal && next.personal && data.sampleId === next.sampleId
      && data.sheet?.id === next.sheet?.id && !next.sheet?.mine?.date && host.querySelector('[data-sign]');
    data = next;
    onPending?.(Boolean(data.sheet?.mine && !data.sheet.mine.date));
    host.hidden = !(data.manage || data.sheet || data.hasSample);
    if (host.hidden) return;
    host.classList.add('circulation');
    const count = data.sheet && data.manage ? ' · ' + data.sheet.done + ' из ' + data.sheet.rows.length : '';
    host.innerHTML = `<h3 tabindex="-1">Доведение${count}</h3>
      ${data.stale ? '<p role="alert">Распоряжение изменилось. Нужен новый лист.</p>' : ''}
      ${sheetMarkup(data, root)}
      ${data.manage ? form(data) : ''}
      ${data.manage && data.history.length ? `<details><summary>Предыдущие редакции</summary>${data.history.map(s => `<p><a href="${root}/${esc(s.id)}/blank">Бланк от ${esc(dateText(s.date))}</a> · <a href="${root}/${esc(s.id)}/pdf">PDF</a> · ${s.done} из ${s.total} ${s.scans.map((id,i) => `<a href="${root}/${esc(s.id)}/scans/${esc(id)}">Скан ${i+1}</a>`).join(' ')}</p>`).join('')}</details>` : ''}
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
    if (draft) host.querySelector('[data-compose]').replaceWith(draft);
    else if (data.manage) bindRecipients(host.querySelector('[data-circ-form]'));
    const sign = host.querySelector('[data-sign]');
    if (sign && pendingSign) sign.replaceWith(pendingSign);
    else signature = sign && bindSignature(sign);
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
    const enabled = [...host.querySelectorAll('button:enabled,input:enabled,textarea:enabled')];
    enabled.forEach(b => b.disabled = true);
    try {
      const result = await fn();
      if (result && host.isConnected) {
        render(result);
        host.querySelector('h3')?.focus();
      }
      status.textContent = '';
    } catch (e) {
      status.textContent = e.message;
      status.scrollIntoView({ block: 'nearest' });
    } finally { busy = false; enabled.forEach(b => b.disabled = false); }
  };
  host.addEventListener('submit', e => {
    e.preventDefault();
    const f = e.target, fields = new FormData(f);
    run(async () => {
      const ids = fields.getAll('recipient');
      const current = { revision: data.revision, sheetId: data.sheet?.id || null };
      if (f.matches('[data-sign]')) {
        return api(root + '/sign', { ...current, sample: signature(), sampleId: data.sampleId });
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
