const months = 'января февраля марта апреля мая июня июля августа сентября октября ноября декабря'.split(' ');

// In the editor, a date is a candidate only when the decision names it as a deadline.
export function decisionDeadline(text) {
  const dates = new Map();
  const pattern = /(?<![\p{L}\d])(?:не\s+позднее|до|срок(?:\s+(?:исполнения|выполнения))?)\s*[:—–-]?\s*(\d{1,2})(?:([./-])(\d{1,2})\2|\s+([а-яё]+)\s+)((?:19|20)\d{2})(?!\d)/giu;
  for (const [quote, day, , numeric, word, year] of text.matchAll(pattern)) {
    const month = numeric ? Number(numeric) : months.indexOf(word.toLowerCase()) + 1;
    const value = [year, String(month).padStart(2, '0'), day.padStart(2, '0')].join('-');
    if (new Date(Date.UTC(Number(year), month - 1, Number(day))).toISOString().slice(0, 10) !== value) return null;
    dates.set(value, { value, quote });
  }
  return dates.size === 1 ? dates.values().next().value : null;
}

function nameParts(value) {
  return value.toLowerCase().replaceAll('ё', 'е').trim().replace(/\.$/u, '').split(/[.\s]+/u);
}

export function directoryName(raw, people) {
  const parts = nameParts(raw);
  if (parts.length !== 3 || !parts.every(part => /^[а-я-]+$/u.test(part))) return null;
  if (parts[0].length === 1 && parts[1].length === 1) parts.unshift(parts.pop());
  const [surname, first, middle] = parts;
  if (surname.length < 2) return null;
  const matches = people.filter(person => {
    const [family, name, patronymic, extra] = nameParts(person.display_name);
    return !extra && family === surname && name && patronymic &&
      (first === name && middle === patronymic ||
        first.length === 1 && middle.length === 1 && first === name[0] && middle === patronymic[0]);
  });
  return matches.length === 1 ? matches[0].display_name : null;
}

export function mountDecisionHints(form, people, checkName) {
  const { decisionText, responsibleRaw, dueDate } = form.elements;
  const names = form.querySelector('[data-decision-hints="responsibleRaw"]');
  const dates = form.querySelector('[data-decision-hints="dueDate"]');
  const edited = new Set();
  function suggest(input, label, value) {
    const button = document.createElement('button');
    button.className = 'secondary-button';
    button.type = 'button';
    button.textContent = label;
    button.onclick = () => {
      if (!button.isConnected || edited.has(input)) return;
      if (input === responsibleRaw && checkName && input.value === value) {
        form.dataset.reviewedName = value;
        edited.add(input);
        render();
      } else {
        input.value = value;
        input.dispatchEvent(new Event('input', { bubbles: true }));
      }
      input.focus();
    };
    (input === dueDate ? dates : names).append(button);
  }
  function render() {
    dates.replaceChildren();
    names.replaceChildren();
    if (!decisionText.value.trim()) return;
    if (!edited.has(dueDate) && !dueDate.value) {
      const date = decisionDeadline(decisionText.value);
      if (date) suggest(dueDate, 'Вставить срок из решения · ' + date.quote, date.value);
    }
    if (form.dataset.reviewedName) names.append('После сохранения ответственный останется указан как в протоколе.');
    if (edited.has(responsibleRaw) || (responsibleRaw.value && !checkName)) return;
    const labels = [...decisionText.value.matchAll(/(?<!\p{L})ответственн(?:ый|ая)\s*[:—–-]\s*([^\n;]+)/giu)];
    const raw = responsibleRaw.value.trim() || (labels.length === 1 && labels[0][1].trim());
    if (!raw) return;
    const name = directoryName(raw, people);
    if (name && name !== responsibleRaw.value) suggest(responsibleRaw, 'Из справочника · ' + name, name);
    if (checkName && responsibleRaw.value) {
      suggest(responsibleRaw, 'Оставить как в протоколе', responsibleRaw.value);
    }
  }
  for (const input of [dueDate, responsibleRaw]) {
    input.addEventListener('input', () => {
      edited.add(input);
      if (input === responsibleRaw) delete form.dataset.reviewedName;
      render();
    });
  }
  decisionText.addEventListener('input', render);
  render();
}
