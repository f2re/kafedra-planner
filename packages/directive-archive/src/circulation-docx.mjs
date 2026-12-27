import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { readZipEntry, writeZipArchive } from '../../plan-docx/src/archive.mjs';
import { escapeXmlText, replaceVisibleText } from '../../plan-docx/src/ooxml-shared.mjs';
import { requireCirculation as check } from './circulation.mjs';

const ns = 'http://schemas.openxmlformats.org/';
const rel = ns + 'officeDocument/2006/relationships';
const doc = ns + 'wordprocessingml/2006/main';
const paragraph = (value, title = false) => '<w:p>' +
  (title ? '<w:pPr><w:jc w:val="center"/></w:pPr>' : '') +
  '<w:r>' + (title ? '<w:rPr><w:b/><w:sz w:val="28"/></w:rPr>' : '') +
  '<w:t>' + value + '</w:t></w:r></w:p>';
const widths = [550,3000,2650,1500,1700];

function row(values, header = false) {
  return '<w:tr><w:trPr><w:cantSplit/><w:trHeight w:val="540"/>' + (header ? '<w:tblHeader/>' : '') +
    '</w:trPr>' + values.map((text,i) => '<w:tc><w:tcPr><w:tcW w:type="dxa" w:w="' + widths[i] +
      '"/></w:tcPr>' + paragraph(text) + '</w:tc>').join('') + '</w:tr>';
}

const standard = '<w:document xmlns:w="' + doc + '"><w:body>' +
  paragraph('ЛИСТ ДОВЕДЕНИЯ',true) + paragraph('{{DOCUMENT}}') + paragraph('{{CONTENT}}') + paragraph('{{DUE}}') +
  '<w:tbl><w:tblPr><w:tblW w:type="dxa" w:w="9400"/><w:tblBorders>' +
  ['top','left','bottom','right','insideH','insideV'].map(side => '<w:' + side + ' w:val="single" w:sz="4"/>').join('') +
  '</w:tblBorders></w:tblPr><w:tblGrid>' + widths.map(w => '<w:gridCol w:w="' + w + '"/>').join('') +
  '</w:tblGrid>' + row(['№','Фамилия, имя, отчество','Должность','Дата','Подпись'],true) +
  row(['{{N}}','{{NAME}}','{{POSITION}}','{{DATE}}','{{SIGN}}']) +
  '</w:tbl><w:p/><w:sectPr><w:pgSz w:w="11906" w:h="16838"/><w:pgMar w:top="1080" w:bottom="1080" w:left="1250" w:right="1250"/></w:sectPr></w:body></w:document>';

async function temporary(root, work) {
  await mkdir(root,{recursive:true});
  const dir = await mkdtemp(join(root,'circulation-'));
  try { return await work(dir,join(dir,'sheet.docx')); }
  finally { await rm(dir,{recursive:true,force:true}); }
}

const columns = ['N','NAME','POSITION','DATE','SIGN'];
function templateRow(xml) {
  return xml.match(/<w:tr(?=[\s>])[^>]*>[\s\S]*?<\/w:tr>/gu)?.find(part => columns.every(c => part.includes('{{' + c + '}}')));
}

export async function importTemplate(root, bytes) {
  return temporary(root,async (_,path) => {
    await writeFile(path,bytes);
    let xml;
    try { xml = (await readZipEntry(path,'word/document.xml',{maxBuffer: 1024 * 1024})).toString(); }
    catch { check(false,'Не удалось прочитать бланк DOCX.'); }
    check(xml.includes('<w:document') && xml.includes('<w:body>') &&
      !/<!|<\?(?!xml\s)|<(?:\w+:)?(?:object|drawing|pict|altChunk|fldSimple|fldChar|instrText|hyperlink|subDoc|headerReference|footerReference)\b|\br:(?:id|embed|link)=/iu.test(xml),
      'Используйте простой бланк без внешних ссылок, рисунков и полей Word.');
    // Word can split a marker across runs. Normalize it before locating the repeating row.
    for (const field of ['DOCUMENT','CONTENT','DUE',...columns]) {
      const marker = '{{' + field + '}}';
      const normalized = replaceVisibleText(xml,marker,marker);
      check(normalized.changed || field === 'DUE','Не найдено поле ' + marker);
      xml = normalized.xml;
    }
    const part = templateRow(xml);
    check(part && part.length < 65536 && !part.includes('{{CONTENT}}') && !part.includes('{{DOCUMENT}}'),
      'Разместите все поля сотрудника в одной строке таблицы.');
    check(!xml.replace(/\{\{(?:DOCUMENT|CONTENT|DUE|N|NAME|POSITION|DATE|SIGN)\}\}/gu,'').includes('{{'),
      'В бланке есть неизвестные поля.');
    return xml;
  });
}

function drawing(image,n) {
  const w=image.readUInt32BE(16), h=image.readUInt32BE(20);
  const ratio=Math.min(840000/w,315000/h);
  const size='cx="' + Math.round(w*ratio) + '" cy="' + Math.round(h*ratio) + '"';
  const picture=ns + 'drawingml/2006/picture';
  return '</w:t><w:drawing xmlns:wp="' + ns + 'drawingml/2006/wordprocessingDrawing" xmlns:a="' +
    ns + 'drawingml/2006/main" xmlns:pic="' + picture + '" xmlns:r="' + rel + '">' +
    '<wp:inline><wp:extent ' + size + '/><wp:docPr id="' + n + '" name="Signature ' + n + '"/>' +
    '<a:graphic><a:graphicData uri="' + picture + '"><pic:pic><pic:nvPicPr><pic:cNvPr id="' + n +
    '" name="signature.png"/><pic:cNvPicPr/></pic:nvPicPr><pic:blipFill><a:blip r:embed="rId' + n +
    '"/><a:stretch><a:fillRect/></a:stretch></pic:blipFill><pic:spPr><a:xfrm><a:off x="0" y="0"/><a:ext ' +
    size + '/></a:xfrm><a:prstGeom prst="rect"><a:avLst/></a:prstGeom></pic:spPr></pic:pic></a:graphicData>' +
    '</a:graphic></wp:inline></w:drawing><w:t>';
}

function relationships(body) {
  return '<Relationships xmlns="' + ns + 'package/2006/relationships">' + body + '</Relationships>';
}

const day = value => value ? value.split('-').reverse().join('.') : '';
function interpolate(xml, values) {
  return xml.replace(/\{\{(\w+)\}\}/gu, (token,field) => Object.hasOwn(values,field) ? values[field] : token);
}

export async function renderSheet(root, sheet, images, template) {
  return temporary(root,async (dir,path) => {
    const files = {
      '[Content_Types].xml':'<Types xmlns="' + ns + 'package/2006/content-types">' +
        '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
        '<Default Extension="png" ContentType="image/png"/>' +
        '<Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      '_rels/.rels':relationships('<Relationship Id="rId1" Type="' + rel + '/officeDocument" Target="word/document.xml"/>')
    };
    let xml = images ? standard : template || standard;
    let links = '';
    if (sheet) {
      const repeat = templateRow(xml);
      const body = sheet.rows.map((r,index) => {
        const n = index+1;
        const image = images?.get(r.id);
        if (image) {
          files['word/media/' + n + '.png'] = image;
          links += '<Relationship Id="rId' + n + '" Type="' + rel + '/image" Target="media/' + n + '.png"/>';
        }
        return interpolate(repeat,{N:n,NAME:escapeXmlText(r.name),POSITION:escapeXmlText(r.position),
          DATE:images ? day(r.date) : '', SIGN:image ? drawing(image,n) : images && r.paper ? 'На скане' : ''});
      }).join('');
      const fields = {DOCUMENT:escapeXmlText(sheet.heading),
        CONTENT:escapeXmlText(sheet.content).replace(/\r?\n/gu,'</w:t><w:br/><w:t>'),
        DUE:sheet.due ? 'Срок ознакомления до ' + day(sheet.due) : ''};
      const offset = xml.indexOf(repeat);
      xml = interpolate(xml.slice(0,offset),fields) + body + interpolate(xml.slice(offset+repeat.length),fields);
    }
    files['word/document.xml'] = xml;
    files['word/_rels/document.xml.rels'] = relationships(links);
    await writeZipArchive(path,files);
    if (!images) return readFile(path);
    try {
      await promisify(execFile)('soffice',['-env:UserInstallation=' + pathToFileURL(join(dir,'profile')).href,
        '--headless','--convert-to','pdf','--outdir',dir,path],{timeout:60000,cwd:dir});
      const pdf = await readFile(join(dir,'sheet.pdf'));
      if (pdf.subarray(0,5).toString() === '%PDF-') return pdf;
    } catch { /* The printable DOCX remains available when the local converter is offline. */ }
    check(false,'PDF недоступен. Проверьте локальный LibreOffice или скачайте бланк DOCX.',422);
  });
}
