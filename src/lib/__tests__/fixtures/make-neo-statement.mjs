// Builds the synthetic Neo statement fixture: a PDF laid out like a Neo Everyday statement (made-up
// name, address and account number), and the text pdf.js reads from it, which the tests use.
//   node src/lib/__tests__/fixtures/make-neo-statement.mjs
import { Buffer } from 'node:buffer';
import { writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';

const here = dirname(fileURLToPath(import.meta.url));

// Columns of the transactions table, as x positions in points.
const COL = { tx: 40, posted: 95, desc: 150, credits: 390, debits: 450, balance: 515 };

const header = (y) => [
  [COL.tx, y, 8, 'Transaction Date'],
  [COL.posted, y, 8, 'Posted Date'],
  [COL.desc, y, 8, 'Description'],
  [COL.credits, y, 8, 'Credits'],
  [COL.debits, y, 8, 'Debits'],
  [COL.balance, y, 8, 'Balance'],
];

// [transaction date, posted date, description (a second line wraps), credit, debit, balance]
const rows = [
  ['Dec 30', 'Dec 31', 'Interac e-transfer sent from RYAN X', '300.00', '', '1,550.00'],
  ['Dec 31', 'Jan 2', 'e-Transfer to Jordan Lee', '', '-1,200.00', '350.00'],
  ['Jan 2', 'Jan 2', 'PRESTO FARE/TORONTO', '', '-3.30', '346.70'],
  ['Jan 2', 'Jan 2', 'PRESTO FARE/TORONTO', '', '-3.30', '343.40'],
  ['Jan 5', 'Jan 6', ['AMAZON.CA*AB12C MARKETPLACE', 'AMZN.COM/BILL ON'], '', '-42.10', '301.30'],
  ['Jan 9', 'Jan 9', 'Transfer from Savings', '500.00', '', '801.30'],
  ['Jan 14', 'Jan 15', 'TIM HORTONS #2231', '', '-2.10', '799.20'],
  ['Jan 20', 'Jan 20', 'Transfer to Savings', '', '-250.00', '549.20'],
];

const pages = [
  [
    [40, 760, 16, 'Neo Everyday Account Statement'],
    [40, 742, 9, 'Provided by Peoples Bank of Canada'],
    [40, 712, 9, 'ALEX SAMPLE'],
    [40, 700, 9, '123 EXAMPLE ST, TORONTO ON M5V 0A0'],
    [380, 712, 9, 'Account number'],
    [470, 712, 9, '000-0000000'],
    [380, 700, 9, 'Statement period'],
    [470, 700, 9, 'Dec 15, 2026 - Jan 14, 2027'],
    [40, 660, 11, 'Summary'],
    [40, 640, 9, 'Opening balance'],
    [470, 640, 9, '$1,250.00'],
    [40, 625, 9, 'Total credits'],
    [470, 625, 9, '$800.00'],
    [40, 610, 9, 'Total debits'],
    [470, 610, 9, '-$1,500.80'],
    [40, 595, 9, 'Closing balance'],
    [470, 595, 9, '$549.20'],
    [40, 40, 7, 'Page 1 of 3'],
  ],
];

// The table runs over two pages, three rows to the first, each page repeating the header.
let page = [];
let y = 0;
rows.forEach((r, i) => {
  if (i === 0 || i === 3) {
    if (page.length) pages.push([...page, [40, 40, 7, `Page ${pages.length + 1} of 3`]]);
    page = [[40, 760, 12, 'Transactions'], ...header(735)];
    y = 715;
  }
  const [tx, posted, desc, credit, debit, balance] = r;
  const [first, ...more] = Array.isArray(desc) ? desc : [desc];
  page.push([COL.tx, y, 8, tx], [COL.posted, y, 8, posted], [COL.desc, y, 8, first]);
  if (credit) page.push([COL.credits, y, 8, credit]);
  if (debit) page.push([COL.debits, y, 8, debit]);
  page.push([COL.balance, y, 8, balance]);
  for (const line of more) page.push([COL.desc, (y -= 10), 8, line]);
  y -= 16;
});
pages.push([...page, [40, 40, 7, 'Page 3 of 3']]);

function makePdf(pageItems) {
  const esc = (s) => s.replace(/[\\()]/g, (c) => `\\${c}`);
  const objs = [];
  const add = (body) => objs.push(body);
  const catalog = add(null);
  const pagesObj = add(null);
  const font = add('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica /Encoding /WinAnsiEncoding >>');
  const kids = pageItems.map((items) => {
    const stream = items.map(([x, yy, size, text]) => `BT /F1 ${size} Tf ${x} ${yy} Td (${esc(text)}) Tj ET`).join('\n');
    const content = add(`<< /Length ${Buffer.byteLength(stream, 'latin1')} >>\nstream\n${stream}\nendstream`);
    return add(`<< /Type /Page /Parent ${pagesObj} 0 R /MediaBox [0 0 612 792] /Resources << /Font << /F1 ${font} 0 R >> >> /Contents ${content} 0 R >>`);
  });
  objs[catalog - 1] = `<< /Type /Catalog /Pages ${pagesObj} 0 R >>`;
  objs[pagesObj - 1] = `<< /Type /Pages /Kids [${kids.map((k) => `${k} 0 R`).join(' ')}] /Count ${kids.length} >>`;
  let out = '%PDF-1.4\n';
  const offsets = objs.map((body, i) => {
    const at = Buffer.byteLength(out, 'latin1');
    out += `${i + 1} 0 obj\n${body}\nendobj\n`;
    return at;
  });
  const xref = Buffer.byteLength(out, 'latin1');
  out += `xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offsets.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`;
  out += `trailer\n<< /Size ${objs.length + 1} /Root ${catalog} 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(out, 'latin1');
}

const pdf = makePdf(pages);
writeFileSync(join(here, 'neo-statement.pdf'), pdf);

// The same reading the app does (src/lib/pdf-text.ts), so the tests see what pdf.js really returns.
const doc = await getDocument({ data: new Uint8Array(pdf), verbosity: 0 }).promise;
const text = [];
for (let p = 1; p <= doc.numPages; p++) {
  const content = await (await doc.getPage(p)).getTextContent();
  text.push(content.items.filter((i) => 'str' in i).map((i) => ({ str: i.str, x: i.transform[4], y: i.transform[5] })));
}
writeFileSync(join(here, 'neo-statement.json'), `${JSON.stringify(text, null, 1)}\n`);
console.log(`Wrote neo-statement.pdf (${doc.numPages} pages) and neo-statement.json`);
