import test from 'node:test';
import assert from 'node:assert/strict';
import { docxXmlToBlocks, odtXmlToBlocks, pdfBboxHtmlToBlocks, xlsxWorksheetToBlocks } from '../packages/document-intake/src/structure.mjs';

test('Пустые и объединённые ячейки до ФИО не сдвигают оценки в XLSX и ODS', () => {
  const excel = xlsxWorksheetToBlocks('<row r="4"><c r="A4" s="2"/><c r="B4" t="inlineStr"><is><t>Иванов И.И.</t></is></c><c r="C4"/><c r="D4"><v>5</v></c></row>');
  assert.deepEqual(excel.map(b => [b.locator.cell, b.text]), [['B4', 'Иванов И.И.'], ['D4', '5']]);
  const ods = odtXmlToBlocks(`<table:table table:name="Группа">
    <table:table-row table:number-rows-repeated="3"/>
    <table:table-row><table:table-cell/><table:table-cell><text:p>Иванов И.И.</text:p></table:table-cell>
    <table:covered-table-cell/><table:table-cell office:value-type="float" office:value="5"/></table:table-row>
  </table:table>`);
  assert.deepEqual(ods.map(b => [b.locator.row, b.locator.column, b.text]), [[4, 2, 'Иванов И.И.'], [4, 4, '5']]);
});

test('DOCX сохраняет абзацы и адреса ячеек как отдельные доказательства', () => {
  const xml = `<w:document><w:body>
    <w:p><w:r><w:t>Приказ № 17</w:t></w:r></w:p>
    <w:tbl><w:tr><w:tc><w:p><w:r><w:t>Дата</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>05.08.2026</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
  </w:body></w:document>`;
  const blocks = docxXmlToBlocks(xml);
  assert.equal(blocks[0].locator.kind, 'docx_paragraph');
  assert.equal(blocks.filter((item) => item.type === 'table_cell').length, 2);
  assert.deepEqual(blocks.at(-1).locator, { kind: 'docx_table_cell', table: 1, row: 1, column: 2 });
});

test('PDF bbox сохраняет страницу и геометрию строки', () => {
  const html = `<doc><page width="600" height="800"><flow><block><line xMin="60" yMin="80" xMax="220" yMax="96"><word>Научный</word><word>отчёт</word></line></block></flow></page></doc>`;
  const blocks = pdfBboxHtmlToBlocks(html);
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].text, 'Научный отчёт');
  assert.equal(blocks[0].locator.page, 1);
  assert.equal(blocks[0].geometry.pageWidth, 600);
  const [row] = pdfBboxHtmlToBlocks(`<page><line><word xMin="1" yMin="2" xMax="17" yMax="12">Иванов</word>
    <word xMin="204" yMin="2" xMax="210.5" yMax="12">5</word></line></page>`);
  const second = row.metadata.words[1];
  assert.equal(row.text.slice(second.start, second.end), '5');
  assert.deepEqual([second.x, second.y, second.width, second.height], [204, 2, 6.5, 10]);
});
