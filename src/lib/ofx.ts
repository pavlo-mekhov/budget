import { categorize } from './categorize';
import { daysBetween } from './dates';
import { stableHash } from './hash';
import { parseAmountToCents } from './money';
import { MAX_DESCRIPTION_LENGTH, type Account, type NewTransaction, type Rule } from './types';

/**
 * OFX bank downloads (also sold as QFX for Quicken and QBO for QuickBooks: the same format with an
 * Intuit header). Version 1.x is SGML, where a value's closing tag is usually left out
 * ("<TRNAMT>-12.34" then the next tag); 2.x is XML, where every tag closes. Both are read the same way.
 */

export interface OfxTransaction {
  /** "YYYY-MM-DD", or null when DTPOSTED can't be read. */
  date: string | null;
  amountCents: number | null;
  fitId: string;
  name: string;
  memo: string;
}

export interface OfxStatement {
  /** ACCTID as the bank sends it (a full account or card number: don't store it). */
  accountId: string;
  /** Credit card statements come from CCSTMTRS, bank accounts from STMTRS. */
  kind: 'bank' | 'credit';
  /** CURDEF, e.g. "CAD". */
  currency: string | null;
  transactions: OfxTransaction[];
  /** LEDGERBAL: the balance as of a date, signed as the bank sends it. */
  ledgerBalance: { cents: number; date: string } | null;
}

interface OfxNode {
  tag: string;
  value: string | null;
  children: OfxNode[];
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function decode(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') return String.fromCodePoint(e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : Number(e.slice(1)));
    return ENTITIES[e.toLowerCase()] ?? m;
  });
}

/** Does this text look like an OFX/QFX/QBO file? */
export function looksLikeOfx(text: string): boolean {
  return /OFXHEADER\s*[:=]|<OFX>/i.test(text.slice(0, 4096));
}

// Windows-1252's 0x80–0x9F; the other bytes are the same code points as in Latin-1.
const CP1252_80 = '€\x81‚ƒ„…†‡ˆ‰Š‹Œ\x8DŽ\x8F\x90‘’“”•–—˜™š›œ\x9DžŸ';

/** By hand: Expo's TextDecoder outside a browser (native, jest) knows only UTF-8. */
function decodeCp1252(data: Uint8Array): string {
  let s = '';
  for (const b of data) s += b >= 0x80 && b <= 0x9f ? CP1252_80[b - 0x80] : String.fromCharCode(b);
  return s;
}

/**
 * The text of a downloaded file (OFX or CSV). OFX 1.x names its encoding in the header ("CHARSET:1252"),
 * 2.x in the XML declaration. Anything else is read as UTF-8, falling back to Windows-1252 (what
 * exports made on Windows often are) when it isn't valid UTF-8. A UTF-8 BOM is dropped.
 */
export function decodeBankFile(bytes: ArrayBuffer | Uint8Array): string {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  if (data[0] === 0xef && data[1] === 0xbb && data[2] === 0xbf) return new TextDecoder('utf-8').decode(data);
  const head = decodeCp1252(data.subarray(0, 1024));
  if (looksLikeOfx(head)) {
    const xml = /<\?xml[^>]*\bencoding\s*=\s*["']([^"']+)/i.exec(head)?.[1];
    const charset = /^\s*ENCODING\s*:\s*UTF-?8\s*$/im.test(head) ? null : /^\s*CHARSET\s*:\s*(\S+)/im.exec(head)?.[1];
    const label = (xml ?? (charset && charset.toUpperCase() !== 'NONE' ? charset : '')).trim();
    // Latin-1 is decoded as 1252 too, as browsers do: banks label 1252 files that way.
    if (/^(?:windows-?1252|x?-?cp-?1252|1252|iso[-_]?8859-1|8859-1|latin-?1|l1)$/i.test(label)) return decodeCp1252(data);
    if (label && !/^utf-?8$/i.test(label)) {
      try {
        return new TextDecoder(label).decode(data);
      } catch {
        // A label TextDecoder doesn't know: read it as UTF-8 below.
      }
    }
  }
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(data);
  } catch {
    return decodeCp1252(data);
  }
}

/**
 * A file that isn't valid UTF-8 as `.text()` read it before decodeBankFile: as UTF-8 regardless, each
 * broken sequence becoming U+FFFD. CSV rows imported then hashed that text into their IDs. Null for
 * valid UTF-8, which both read the same.
 */
export function lossyUtf8Text(bytes: ArrayBuffer | Uint8Array): string | null {
  const data = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  try {
    new TextDecoder('utf-8', { fatal: true }).decode(data);
    return null;
  } catch {
    return new TextDecoder('utf-8').decode(data);
  }
}

/**
 * Build a tree from either version. A tag followed by text is a value; a tag followed by another tag
 * opens an aggregate. A closing tag pops back to its aggregate, or is a value's own close (XML), which
 * is skipped. An SGML value that's empty ("<MEMO>" then the next tag) opens a stray aggregate, so the
 * lookups below search descendants rather than direct children.
 */
function parseTree(text: string): OfxNode {
  const root: OfxNode = { tag: '', value: null, children: [] };
  const stack = [root];
  const start = text.search(/<OFX>/i);
  const body = start >= 0 ? text.slice(start) : text;
  const tag = /<(\/?)([A-Za-z0-9._]+)[^>]*?(\/?)>([^<]*)/g;
  for (let m = tag.exec(body); m; m = tag.exec(body)) {
    const [, closing, rawName, selfClosing, rawText] = m;
    const name = rawName.toUpperCase();
    if (closing) {
      const at = stack.map((n) => n.tag).lastIndexOf(name);
      if (at > 0) stack.length = at;
      continue;
    }
    const value = decode(rawText).trim();
    const parent = stack[stack.length - 1];
    if (value || selfClosing) {
      parent.children.push({ tag: name, value, children: [] });
    } else {
      const node: OfxNode = { tag: name, value: null, children: [] };
      parent.children.push(node);
      stack.push(node);
    }
  }
  return root;
}

function findAll(node: OfxNode, tag: string, out: OfxNode[] = []): OfxNode[] {
  for (const c of node.children) {
    if (c.tag === tag) out.push(c);
    else findAll(c, tag, out);
  }
  return out;
}

/** The first value of `tag` under `node`, nearest first, so a statement's own field wins over a nested one. */
function valueOf(node: OfxNode, tag: string): string | null {
  const direct = node.children.find((c) => c.tag === tag && c.value != null);
  if (direct) return direct.value;
  for (const c of node.children) {
    const v = c.children.length ? valueOf(c, tag) : null;
    if (v != null) return v;
  }
  return null;
}

/** "20260915120000.000[-5:EST]" → "2026-09-15". Only the first 8 digits, so the time zone can't move the day. */
export function parseOfxDate(s: string | null): string | null {
  const m = /^(\d{4})(\d{2})(\d{2})/.exec(s?.trim() ?? '');
  if (!m) return null;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  const date = new Date(Date.UTC(y, mo - 1, d));
  if (date.getUTCFullYear() !== y || date.getUTCMonth() !== mo - 1 || date.getUTCDate() !== d) return null;
  return `${m[1]}-${m[2]}-${m[3]}`;
}

/** Every statement in the file (a download can hold several accounts). Throws if there are none. */
export function parseOfx(text: string): OfxStatement[] {
  const tree = parseTree(text.replace(/^﻿/, ''));
  const statements = [...findAll(tree, 'STMTRS').map((n) => ({ n, kind: 'bank' as const })), ...findAll(tree, 'CCSTMTRS').map((n) => ({ n, kind: 'credit' as const }))];
  if (statements.length === 0) {
    if (findAll(tree, 'INVSTMTRS').length) throw new Error('This is an investment statement. Only bank and credit card statements can be imported.');
    throw new Error('No bank or credit card statement found in this file.');
  }
  return statements.map(({ n, kind }) => {
    const from = findAll(n, kind === 'bank' ? 'BANKACCTFROM' : 'CCACCTFROM')[0];
    const ledger = findAll(n, 'LEDGERBAL')[0];
    const balance = ledger ? parseAmountToCents(valueOf(ledger, 'BALAMT')) : null;
    const balanceDate = ledger ? parseOfxDate(valueOf(ledger, 'DTASOF')) : null;
    return {
      accountId: (from && valueOf(from, 'ACCTID')) ?? '',
      kind,
      currency: valueOf(n, 'CURDEF'),
      transactions: findAll(n, 'STMTTRN').map((t) => ({
        date: parseOfxDate(valueOf(t, 'DTPOSTED')),
        amountCents: parseAmountToCents(valueOf(t, 'TRNAMT')),
        fitId: valueOf(t, 'FITID') ?? '',
        name: valueOf(t, 'NAME') ?? '',
        memo: valueOf(t, 'MEMO') ?? '',
      })),
      ledgerBalance: balance != null && balanceDate ? { cents: balance, date: balanceDate } : null,
    };
  });
}

/** The last 4 digits of an account or card number, the only part the app keeps. */
export function accountLast4(acctId: string): string | null {
  const digits = acctId.replace(/\D/g, '');
  return digits.length >= 4 ? digits.slice(-4) : null;
}

/** The one account whose saved last 4 digits match the statement's; null when none or several do. */
export function accountFor(statement: OfxStatement, accounts: Pick<Account, 'id' | 'accountNumberLast4'>[]): string | null {
  const last4 = accountLast4(statement.accountId);
  const matches = last4 ? accounts.filter((a) => a.accountNumberLast4 === last4) : [];
  return matches.length === 1 ? matches[0].id : null;
}

/** NAME, plus MEMO when it adds something. Banks often cut NAME at 32 characters and repeat it in MEMO. */
function describe(t: OfxTransaction): string {
  const name = t.name.replace(/\s+/g, ' ').trim();
  const memo = t.memo.replace(/\s+/g, ' ').trim();
  let s = name;
  if (memo && !name.toUpperCase().includes(memo.toUpperCase())) s = memo.toUpperCase().startsWith(name.toUpperCase()) ? memo : `${name} ${memo}`.trim();
  return s.length <= MAX_DESCRIPTION_LENGTH ? s : s.slice(0, MAX_DESCRIPTION_LENGTH).replace(/[\uD800-\uDBFF]$/, '').trimEnd();
}

export interface OfxRowError {
  /** 0-based position of the STMTTRN in the statement. */
  index: number;
  error: string;
}

/**
 * Transactions with IDs from the bank's own FITID, so re-downloading an overlapping range adds only the
 * new ones. A FITID repeated in one file (some banks reuse them) adds the date and amount to all its
 * rows, so an ID doesn't depend on where the download starts; a counter tells exact repeats apart.
 *
 * `reuseIds` has, for each row keyed by its FITID alone, the ID it gets with the date and amount added,
 * as a FITID repeated in the file would: rekeyReusedFitIds gives it that one when an earlier file used
 * its FITID for another transaction.
 */
export function buildOfxTransactions(
  statement: OfxStatement,
  accountId: string,
  rules: Rule[],
  validCategoryIds: Set<string>,
  invertAmounts: boolean,
  ownNames: string[] = []
): { transactions: NewTransaction[]; errors: OfxRowError[]; reuseIds: Map<string, string> } {
  const seen = new Map<string, number>();
  const fitIdCount = new Map<string, number>();
  for (const t of statement.transactions) if (t.fitId) fitIdCount.set(t.fitId, (fitIdCount.get(t.fitId) ?? 0) + 1);
  const transactions: NewTransaction[] = [];
  const errors: OfxRowError[] = [];
  const reuseIds = new Map<string, string>();
  statement.transactions.forEach((t, index) => {
    const description = describe(t);
    if (!t.date) return errors.push({ index, error: 'Can’t read the date' });
    if (t.amountCents == null) return errors.push({ index, error: 'Missing amount' });
    if (!description) return errors.push({ index, error: 'Missing description' });
    // `|| 0`: flipping $0.00 gives -0, which Firestore stores as a double and the rules reject.
    const amountCents = invertAmounts ? -t.amountCents || 0 : t.amountCents;
    const key = !t.fitId
      ? `${accountId}|${t.date}|${t.amountCents}|${description.toUpperCase()}`
      : fitIdCount.get(t.fitId)! > 1
        ? `${accountId}|${t.fitId}|${t.date}|${t.amountCents}`
        : `${accountId}|${t.fitId}`;
    const occurrence = seen.get(key) ?? 0;
    seen.set(key, occurrence + 1);
    const id = `ofx-${stableHash(occurrence ? `${key}|${occurrence}` : key)}`;
    if (t.fitId && fitIdCount.get(t.fitId) === 1) reuseIds.set(id, `ofx-${stableHash(`${accountId}|${t.fitId}|${t.date}|${t.amountCents}`)}`);
    transactions.push({
      id,
      accountId,
      date: t.date,
      amountCents,
      description,
      categoryId: categorize(description, amountCents, rules, validCategoryIds, ownNames).categoryId,
      notes: '',
      source: 'ofx',
    });
  });
  return { transactions, errors, reuseIds };
}

/** How far a user may have moved an imported row's date for it to still be the same bank row. */
const EDITED_DATE_DAYS = 7;

/**
 * The file's rows with a new ID for each whose FITID an earlier file used for another transaction: some
 * banks reuse FITIDs across downloads, and the row would otherwise look already imported and be dropped.
 * `stored` are the rows already stored under the file's IDs and their reuseIds; a row is re-keyed when the
 * one stored under its ID is on another day or for another amount. The new ID is stable, so importing the
 * file again skips it (and `rekeyed`, the new IDs not stored yet, leaves it out), and existing IDs never change.
 *
 * Not when the stored row looks like this one edited since: the same day and amount with signs flipped
 * (a file imported again with "Flip signs" changed), or with the bank's description kept, only its date
 * moved up to EDITED_DATE_DAYS or only its amount changed. Adding that row again would be a duplicate.
 */
export function rekeyReusedFitIds(
  transactions: NewTransaction[],
  reuseIds: Map<string, string>,
  stored: Pick<NewTransaction, 'id' | 'date' | 'amountCents' | 'description'>[]
): { transactions: NewTransaction[]; rekeyed: Set<string> } {
  const byId = new Map(stored.map((s) => [s.id, s]));
  const rekeyed = new Set<string>();
  const result = transactions.map((t) => {
    const s = byId.get(t.id);
    const newId = reuseIds.get(t.id);
    if (!s || !newId) return t;
    const sameDay = s.date === t.date;
    const sameAmount = Math.abs(s.amountCents) === Math.abs(t.amountCents);
    const sameDescription = s.description.trim().toUpperCase() === t.description.trim().toUpperCase();
    const edited = sameDescription && ((sameAmount && Math.abs(daysBetween(s.date, t.date)) <= EDITED_DATE_DAYS) || sameDay);
    if ((sameDay && sameAmount) || edited) return t;
    // Already stored under the new ID too: this file was imported before, and the ID check skips it.
    if (!byId.has(newId)) rekeyed.add(newId);
    return { ...t, id: newId };
  });
  return { transactions: result, rekeyed };
}
