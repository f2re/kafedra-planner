import { markPreferenceOrigin } from './ui-preference-origin.js';

// Mark the snapshot once, before the change event can reapply suggestions.
// Later edits must keep their explicit origin when the results are redrawn.
export function applySavedPlanFactFilters(form, filters) {
  for (const control of form.elements) {
    if (!control.name) continue;
    control.value = filters?.[control.name] || '';
    markPreferenceOrigin(control, 'saved');
  }
}
