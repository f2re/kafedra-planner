export function setupEmployeeProfiles(api, onPersonAdded) {
  const section = document.querySelector('#admin-profiles');
  const form = section.querySelector('#admin-employee-profile');
  const create = section.querySelector('#admin-new-person');
  const person = form.elements.personId;
  const manager = form.elements.managerPersonId;
  const status = section.querySelector('#admin-profile-status');
  const reload = section.querySelector('[data-admin-reload-profile]');
  const reset = form.querySelector('[data-admin-reset-profile]');
  const save = form.querySelector('[type="submit"]');
  const path = '/api/organization/profiles';
  const drafts = new Map();
  let people = new Map();
  let loading = 0;
  let saving = false;

  function message(text = '', error = false, retry = false) {
    status.textContent = text;
    status.classList.toggle('admin-error', error);
    reload.classList.toggle('hidden', !retry);
  }

  function chain(id) {
    const seen = new Set();
    while (id && !seen.has(id)) {
      seen.add(id);
      id = people.get(id)?.managerPersonId;
    }
    return [...seen];
  }

  function updateActions() {
    const names = chain(manager.value).map(id => people.get(id)?.displayName || 'Недоступный сотрудник');
    form.querySelector('[data-admin-chain]').textContent = names.length > 1
      ? 'Подчинённость · ' + names.reverse().join(' → ') : '';
    const changed = drafts.has(person.value);
    save.disabled = !changed || saving;
    reset.classList.toggle('hidden', !changed);
  }

  function select(id) {
    const current = people.get(id);
    if (!current || saving) return;
    person.value = id;
    const draft = drafts.get(id);
    const values = draft || current;
    manager.replaceChildren(new Option('Без руководителя', ''));
    for (const candidate of people.values()) {
      if (!candidate.canManage || chain(candidate.personId).includes(id)) continue;
      manager.add(new Option(candidate.displayName, candidate.personId));
    }
    manager.value = values.managerPersonId || '';
    if (values.managerPersonId && !manager.value) {
      const name = people.get(values.managerPersonId)?.displayName || 'Сотрудник';
      const unavailable = new Option(name + ' · недоступен', values.managerPersonId, false, true);
      unavailable.disabled = true;
      manager.add(unavailable);
    }
    for (const checkbox of form.querySelectorAll('[name="directions"]')) {
      checkbox.checked = values.directions.includes(checkbox.value);
    }
    if (draft && draft.revision !== current.revision) {
      message('Профиль уже меняли. Загрузите актуальные данные и проверьте выбор.', true, true);
    } else message(draft ? 'Есть несохранённые изменения.' : '');
    updateActions();
  }

  async function refresh(selectedId = person.value, discardDraft = false) {
    if (saving) return;
    const request = ++loading;
    message('Загрузка профилей…');
    form.inert = true;
    try {
      const data = await api(path);
      if (request !== loading) return;
      people = new Map(data.items.map(item => [item.personId, item]));
      person.replaceChildren(...data.items.map(item => new Option(item.displayName, item.personId)));
      if (!people.size) {
        form.classList.add('hidden');
        message('Добавьте первого сотрудника.');
        return;
      }
      const choices = form.querySelector('[data-admin-directions]');
      choices.replaceChildren(...data.directions.map(({ code, title }) => {
        const label = document.createElement('label');
        const checkbox = document.createElement('input');
        checkbox.type = 'checkbox';
        checkbox.name = 'directions';
        checkbox.value = code;
        label.append(checkbox, title);
        return label;
      }));
      if (discardDraft) drafts.delete(selectedId);
      select(people.has(selectedId) ? selectedId : person.value);
      form.classList.remove('hidden');
      return true;
    } catch (error) {
      if (request === loading) message(error.message, true, true);
    } finally {
      if (request === loading) form.inert = false;
    }
  }

  form.addEventListener('change', event => {
    if (event.target === person) return select(person.value);
    const current = people.get(person.value);
    const directions = new FormData(form).getAll('directions').sort();
    const managerPersonId = manager.value || null;
    if (current.managerPersonId === managerPersonId && current.directions.join() === directions.join()) {
      drafts.delete(person.value);
    } else {
      const revision = drafts.get(person.value)?.revision || current.revision;
      drafts.set(person.value, { revision, directions, managerPersonId });
    }
    message();
    updateActions();
  });
  reset.addEventListener('click', () => {
    drafts.delete(person.value);
    select(person.value);
    manager.focus();
  });
  reload.addEventListener('click', async () => {
    if (await refresh(person.value, true)) manager.focus();
    else if (!reload.classList.contains('hidden')) reload.focus();
  });
  document.querySelector('#admin-accounts-body').addEventListener('click', event => {
    const button = event.target.closest('[data-admin-profile]');
    if (!button || saving || form.inert) return;
    if (!people.has(button.dataset.adminProfile)) {
      message('Профиль недоступен. Обновите список сотрудников.', true, true);
      status.focus();
      return;
    }
    select(button.dataset.adminProfile);
    section.scrollIntoView({ block: 'start' });
    manager.focus();
  });
  form.addEventListener('submit', async event => {
    event.preventDefault();
    const id = person.value;
    const draft = drafts.get(id);
    if (saving || !draft) return;
    saving = true;
    const controls = [person, manager, form.querySelector('fieldset'), save, reset, create.querySelector('button')];
    controls.forEach(control => { control.disabled = true; });
    message('Сохранение…');
    status.focus({ preventScroll: true });
    try {
      const saved = await api(path + '/' + encodeURIComponent(id), {
        method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(draft)
      });
      people.set(id, saved);
      drafts.delete(id);
      message('Профиль сохранён.');
      window.dispatchEvent(new CustomEvent('kafedra-profiles-changed'));
    } catch (error) {
      message(error.message, true, error.code === 'employee_profile_stale');
    } finally {
      saving = false;
      controls.forEach(control => { control.disabled = false; });
      updateActions();
      if (document.activeElement === status) status.scrollIntoView({ block: 'nearest' });
    }
  });
  create.addEventListener('submit', async event => {
    event.preventDefault();
    const button = create.querySelector('button');
    if (button.disabled) return;
    const errorNode = create.querySelector('[role="alert"]');
    errorNode.textContent = '';
    button.disabled = true;
    try {
      const added = await api('/api/people', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ displayName: create.elements.displayName.value, createOnly: true })
      });
      onPersonAdded(added);
      create.reset();
      create.closest('details').open = false;
      if (await refresh(added.id)) manager.focus();
      else status.focus();
    } catch (error) {
      errorNode.textContent = error.message;
    } finally {
      button.disabled = false;
    }
  });
  return { refresh };
}
