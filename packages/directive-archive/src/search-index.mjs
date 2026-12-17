import { addSearchFragment } from '../../storage/src/search.mjs';

export function reindexInstruction(db, ws, point, title, text) {
  // Preserve the source locator and the people/expected result indexed after the instruction.
  const fragments = db.all(`SELECT id, content FROM search_fragments
    WHERE workspace_id = ? AND source_kind = 'assignment' AND source_id = ?`, ws, point.id);
  for (const fragment of fragments) {
    const suffix = fragment.content.startsWith(point.instruction_text)
      ? fragment.content.slice(point.instruction_text.length) : '';
    db.run('UPDATE search_fragments SET title = ?, content = ? WHERE id = ?', title, text + suffix, fragment.id);
    db.run('UPDATE search_fts SET title = ?, content = ? WHERE fragment_id = ?', title, text + suffix, fragment.id);
  }
}

function clearDirectiveIndex(database, workspaceId, directiveId) {
  const fragments = database.all(`
    SELECT id FROM search_fragments
    WHERE workspace_id = ? AND source_kind = 'directive' AND source_id = ?
  `, workspaceId, directiveId);
  for (const fragment of fragments) database.run('DELETE FROM search_fts WHERE fragment_id = ?', fragment.id);
  database.run(`
    DELETE FROM search_fragments
    WHERE workspace_id = ? AND source_kind = 'directive' AND source_id = ?
  `, workspaceId, directiveId);
}

export function reindexDirective(database, workspaceId, directiveId) {
  const directive = database.get(`
    SELECT d.*, dv.document_id AS source_document_id, dv.id AS source_version_id,
      dv.original_name
    FROM directives d
    JOIN document_versions dv ON dv.id = d.source_document_version_id
    WHERE d.workspace_id = ? AND d.id = ?
  `, workspaceId, directiveId);
  if (!directive) return;

  clearDirectiveIndex(database, workspaceId, directiveId);
  const assignments = database.all(`
    SELECT title, instruction_text, expected_result
    FROM assignments WHERE directive_id = ? ORDER BY created_at
  `, directiveId);
  const mainContent = [
    directive.title,
    directive.summary,
    directive.document_number,
    directive.issuer_raw,
    directive.directive_kind,
    directive.original_name,
    ...assignments.flatMap((item) => [item.title, item.instruction_text, item.expected_result])
  ].filter(Boolean).join('\n');
  addSearchFragment(database, {
    workspaceId,
    sourceKind: 'directive',
    sourceId: directiveId,
    documentVersionId: directive.source_document_version_id,
    title: `${directive.directive_kind || 'Распоряжение'}${directive.document_number ? ` № ${directive.document_number}` : ''} · ${directive.title}`,
    content: mainContent,
    locator: { kind: 'directive', directiveId }
  });

  for (const material of database.all(`
    SELECT drm.*, dv.original_name, d.title AS document_title
    FROM directive_report_materials drm
    JOIN document_versions dv ON dv.id = drm.document_version_id
    JOIN documents d ON d.id = dv.document_id
    WHERE drm.workspace_id = ? AND drm.directive_id = ?
    ORDER BY drm.created_at
  `, workspaceId, directiveId)) {
    addSearchFragment(database, {
      workspaceId,
      sourceKind: 'directive',
      sourceId: directiveId,
      documentVersionId: material.document_version_id,
      title: `${directive.document_number ? `№ ${directive.document_number} · ` : ''}${material.title}`,
      content: [material.title, material.note, material.material_kind, material.material_date,
        material.original_name, material.document_title].filter(Boolean).join('\n'),
      locator: { kind: 'directive_material', directiveId, materialId: material.id }
    });
  }
}
