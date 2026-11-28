import { PAIR_TOLERANCE_CENTS, sameVendor, type ReceiptScan, type ScanFlag, type ScanReading } from './receipt-scan';

/**
 * Receipts of more than one file (docs/receipt-scanning.md, "Receipts of several files"). A big purchase can come
 * with an invoice of several pages, several invoices, and one card slip from the terminal that paid for them all.
 * Those scans are one receipt here, a unit: paired with the log as one, confirmed onto one logged receipt that names
 * them all (ReceiptLogEntry.scanId and linkedScanIds), with what they say put together:
 *
 * - Pages: an invoice's pages go together by their number and "Page 2 of 3". The amounts come from the page that
 *   prints the total (the last), everything else from the first page that prints it.
 * - Several invoices: their amounts add up.
 * - The card slip: put with the invoices or receipts it paid for when its amount is their total (with or without a
 *   tip the slip prints), from the same vendor, dated with them. Its card goes on the receipt.
 * - Another photo of the same paper (sameReceipt: its vendor, date, time and total): kept on the receipt as a file,
 *   counted once. What one photo couldn't read is taken from the other.
 *
 * Pure: pairScans (receipt-scan.ts) runs it over the scans waiting each time the log or the scans change, and Review
 * puts any scans the person links together with combine.
 */

/** A receipt: one scan, or the scans that are one receipt. */
export interface Unit {
  /** The scan it's known by: its first document's first page (or the slip, with no document). */
  lead: string;
  /** Every scan in it, lead first: each document's pages in order, then the card slips. */
  scanIds: string[];
  /** Its documents (invoices, receipts), each its pages' scans in order. */
  documents: string[][];
  /** Its card slips. */
  slips: string[];
  /** Other photos of its documents' pages and slips (sameReceipt), each by the one it's a photo of: in scanIds, not counted. */
  copies: Record<string, string>;
  /**
   * The receipt as one: the lead scan with the reading put together from all of them, their flags (less those the
   * others answer: a page with no total, two files of one receipt taken for duplicates) and their cost. The lead
   * scan itself when it's the only one.
   */
  scan: ReceiptScan;
  /** What each document and slip says it's for (its total), for telling how a logged amount relates to it. */
  parts: Part[];
  /** Things to know that aren't wrong (a slip that paid for more than this). */
  notes: string[];
}

export interface Part {
  scanIds: string[];
  /** "Invoice 1043", "Card slip". */
  label: string;
  cents: number | null;
  slip: boolean;
}

/** The most documents one card slip is matched with, and of how many nearest to it. */
const MAX_SLIP_DOCUMENTS = 6;
const MAX_SLIP_CANDIDATES = 12;
/** How long before its slip an invoice can be dated (billed, then paid), and after (a slip printed past midnight). */
const SLIP_DAYS_BEFORE = 60;
const SLIP_DAYS_AFTER = 1;

const isSlip = (s: ReceiptScan) => s.extracted?.documentType === 'payment_slip';
const numberKey = (n: string | null | undefined) => (n ?? '').toLowerCase().replace(/[^a-z0-9]/g, '');
const vendorsAgree = (a: string | null, b: string | null) => !a || !b || sameVendor(a, b);

/** Words too common in business names to say two are the same business. */
const GENERIC = new Set(['the', 'and', 'inc', 'ltd', 'llc', 'corp', 'company', 'store', 'stores', 'shop', 'supply', 'supplies', 'building', 'bldg', 'home', 'market', 'canadian', 'canada', 'ontario', 'centre', 'center', 'services', 'service', 'restaurant', 'cafe', 'bistro', 'group', 'limited']);
const nameWords = (s: string) =>
  s
    .toLowerCase()
    // A card processor's prefix on the slip: "SQ *CORNER BISTRO", "TST* ...".
    .replace(/^\s*(sq|tst|sp|py|pp|ppl)\s*\*\s*/, '')
    .split(/[^a-z]+/)
    .filter((w) => w.length >= 4 && !GENERIC.has(w));

/**
 * Whether a card slip's merchant is the invoice's vendor. The terminal prints the name short ("LAKESHORE BLDG SUPPLY"
 * for Lakeshore Building Supply), so a word they share that isn't a common one will do; so will no name on either.
 */
export function slipVendorAgrees(slipName: string | null, vendor: string | null): boolean {
  if (vendorsAgree(slipName, vendor)) return true;
  const theirs = new Set(nameWords(vendor!));
  return nameWords(slipName!).some((w) => theirs.has(w));
}
const datesAgree = (a: string | null, b: string | null) => !a || !b || a === b;
const hintsAgree = (a: ReceiptScan, b: ReceiptScan) => !a.hint?.categoryId || !b.hint?.categoryId || a.hint.categoryId === b.hint.categoryId;
const currencyOf = (r: ScanReading) => (r.currency ?? 'CAD').toUpperCase();
const days = (a: string, b: string) => Math.round((Date.parse(`${a}T00:00:00Z`) - Date.parse(`${b}T00:00:00Z`)) / 86_400_000);
const dollars = (c: number) => `$${(Math.abs(c) / 100).toFixed(2)}`;

/**
 * Whether two scans are pages of one document: not slips, the same kind, vendor and currency, and either the same
 * number (unless both look whole, a total on each and no page printed: the same receipt scanned twice) or, with no
 * number, "Page 1 of 3" and "Page 2 of 3" of the same day and vendor. The same page twice is a duplicate, not a page.
 */
export function samePages(a: ReceiptScan, b: ReceiptScan): boolean {
  const x = a.extracted;
  const y = b.extracted;
  if (!x || !y || isSlip(a) || isSlip(b) || x.kind !== y.kind || currencyOf(x) !== currencyOf(y) || !hintsAgree(a, b)) return false;
  if (!vendorsAgree(x.vendorName, y.vendorName)) return false;
  const paged = x.page > 0 && y.page > 0;
  if (paged && x.page === y.page) return false;
  const nx = numberKey(x.documentNumber);
  const ny = numberKey(y.documentNumber);
  if (nx && ny) return nx === ny && (paged || x.totalCents == null || y.totalCents == null);
  if (nx || ny) {
    // One page prints the number and the other doesn't: a continuation page, when the page numbers say so.
    return paged && x.pageCount > 1 && x.pageCount === y.pageCount && datesAgree(x.date, y.date);
  }
  return paged && x.pageCount > 1 && x.pageCount === y.pageCount && datesAgree(x.date, y.date) && !!(x.vendorName && y.vendorName) && sameVendor(x.vendorName, y.vendorName);
}

/**
 * A long transaction ID as compared: digits only, each run of zeros as one and none leading. A model miscounts the
 * zeros of "0042526083142337000000010053" from one reading to the next, never the digits between them.
 */
export const transactionKey = (id: string | null | undefined) => (id ?? '').replace(/\D/g, '').replace(/0+/g, '0').replace(/^0/, '');
/** The fewest digits (transactionKey) a transaction ID needs to say which sale it is. */
export const TRANSACTION_KEY_DIGITS = 10;
/**
 * The least total the same card tells one paper by: the owner pays nearly everything with one or two cards, so below
 * it two sales at one price the same day (the same coffee twice) share a card too. SiteOne's $4,423.22 is over it.
 */
export const CARD_TELLS_CENTS = 100_000;

/** Whether two readings print the same receipt number or transaction ID (sameReceipt): that settles it's one paper. */
export function sameNumberRead(x: ScanReading, y: ScanReading): boolean {
  const [nx, ny] = [numberKey(x.documentNumber), numberKey(y.documentNumber)];
  const [ix, iy] = [transactionKey(x.transactionId), transactionKey(y.transactionId)];
  return (!!nx && nx === ny) || (ix.length >= TRANSACTION_KEY_DIGITS && ix === iy);
}

/**
 * Whether two scans are photos of the same paper: the same kind of paper (a card slip or not), kind, currency, vendor,
 * page, date and total, and then:
 * - the same number or transaction ID printed: that settles it, whatever times or cards are read (a weigh ticket
 *   prints its time in and out, and its card slip its own; a faded 3 reads as an 8);
 * - else no two times or numbers, and the same time printed on both (to the minute), whatever cards or transaction
 *   IDs are read (a long ID misread), or with no two IDs the same card on a total of CARD_TELLS_CENTS or more.
 *   Same-priced sales of one day at one place print different times; with nothing printed to tell them apart,
 *   they're two.
 * `loose`: no two times, but nothing printed to tell, or two numbers read, they may be one (for offering, not
 * deciding), unless they're paid with two cards and no time says otherwise.
 */
export function sameReceipt(a: ReceiptScan, b: ReceiptScan, loose = false): boolean {
  const x = a.extracted;
  const y = b.extracted;
  // A name misread on one ("Sittone Landscape Supply") still shares a word that isn't a common one with the other.
  if (!x || !y || isSlip(a) !== isSlip(b) || x.kind !== y.kind || currencyOf(x) !== currencyOf(y) || !hintsAgree(a, b) || !slipVendorAgrees(x.vendorName, y.vendorName)) return false;
  if (!x.date || x.date !== y.date || x.totalCents == null || x.totalCents !== y.totalCents || x.page !== y.page) return false;
  const [tx, ty] = [x.time, y.time];
  const [nx, ny] = [numberKey(x.documentNumber), numberKey(y.documentNumber)];
  const [ix, iy] = [transactionKey(x.transactionId), transactionKey(y.transactionId)];
  if (sameNumberRead(x, y)) return true;
  if (tx && ty && tx !== ty) return false;
  const sameTime = !!tx && tx === ty;
  // Two cards read: a digit of the mask misread (1233 for 1238) when the time says it's one paper, else two sales.
  const twoCards = !!x.cardLast4 && !!y.cardLast4 && x.cardLast4 !== y.cardLast4;
  // A receipt prints several numbers (ticket, invoice, reference), and two readings may each take another.
  if (loose) return sameTime || !twoCards;
  if (nx && ny && nx !== ny) return false;
  if (sameTime) return true;
  // Two transaction IDs tell sales apart only where no time says it's one paper: a faded digit of the 28 (a 3 read as
  // an 8), or the ID cut short at the photo's edge, reads one paper's ID as two.
  if (ix && iy && ix !== iy) return false;
  return (!!x.cardLast4 && x.cardLast4 === y.cardLast4 && Math.abs(x.totalCents) >= CARD_TELLS_CENTS);
}

const CONFIDENCE = ['low', 'medium', 'high'] as const;

/**
 * The scans that are another photo of one of the others (sameReceipt), each by the one it's a photo of: the best read
 * of them (the surest, then the first scanned), which the receipt is read from.
 */
export function copiesOf(scans: ReceiptScan[]): Map<string, string> {
  const best = [...scans.filter((s) => s.extracted)].sort(
    (a, b) => CONFIDENCE.indexOf(b.extracted!.confidence) - CONFIDENCE.indexOf(a.extracted!.confidence) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1)
  );
  const originals: ReceiptScan[] = [];
  const copies = new Map<string, string>();
  for (const s of best) {
    const of = originals.find((o) => sameReceipt(o, s));
    if (of) copies.set(s.id, of.id);
    else originals.push(s);
  }
  return copies;
}

/** Fields of a scan's reading it couldn't read, filled from its other photos' readings (copiesOf). */
function withCopies(scan: ReceiptScan, others: ReceiptScan[]): ReceiptScan {
  if (!others.length || !scan.extracted) return scan;
  const r = { ...scan.extracted } as Record<string, unknown>;
  for (const o of others) for (const [k, v] of Object.entries(o.extracted ?? {})) if ((r[k] == null || r[k] === '') && v != null && v !== '') r[k] = v;
  return { ...scan, extracted: r as unknown as ScanReading };
}

/** Whether pages can be one document: no two numbers, no page twice and (`dated`) no two dates. */
function oneDocument(pages: ReceiptScan[], dated: boolean): boolean {
  const numbers = new Set(pages.map((p) => numberKey(p.extracted!.documentNumber)).filter(Boolean));
  const paged = pages.map((p) => p.extracted!.page).filter((n) => n > 0);
  const dates = new Set(pages.map((p) => p.extracted!.date).filter(Boolean));
  return numbers.size <= 1 && new Set(paged).size === paged.length && (!dated || dates.size <= 1);
}

/**
 * Documents of the scans given (slips left out): pages of one together (samePages), each in page order. Pages that
 * print the number go together first. A page without one then goes with the pages it fits only when they can all be
 * one document: a continuation page that fits page 1 of two invoices (no number, no date on it) goes with neither,
 * and the person links it.
 */
export function documentsOf(scans: ReceiptScan[]): ReceiptScan[][] {
  const docs = scans.filter((s) => s.extracted && !isSlip(s));
  const parent = docs.map((_, i) => i);
  const root = (i: number): number => (parent[i] === i ? i : (parent[i] = root(parent[i])));
  const members = (r: number) => docs.filter((_, k) => root(k) === r);
  const join = (i: number, j: number, dated: boolean) => {
    const [a, b] = [root(i), root(j)];
    if (a !== b && oneDocument([...members(a), ...members(b)], dated)) parent[b] = a;
  };
  const numbered = docs.map((s) => !!numberKey(s.extracted!.documentNumber));
  const fits = docs.map((s, i) => docs.flatMap((t, j) => (i !== j && samePages(s, t) ? [j] : [])));
  for (let i = 0; i < docs.length; i++) for (const j of fits[i]) if (j > i && numbered[i] && numbered[j]) join(i, j, false);
  const clear = docs.map((s, i) => numbered[i] || oneDocument([s, ...new Set(fits[i].flatMap((j) => members(root(j))))], true));
  for (let i = 0; i < docs.length; i++) for (const j of fits[i]) if (j > i && !(numbered[i] && numbered[j]) && clear[i] && clear[j]) join(i, j, true);
  const groups = new Map<number, ReceiptScan[]>();
  docs.forEach((s, i) => groups.set(root(i), [...(groups.get(root(i)) ?? []), s]));
  const order = (s: ReceiptScan) => s.extracted!.page || Number.MAX_SAFE_INTEGER;
  const inOrder = (pages: ReceiptScan[]) => [...pages].sort((a, b) => order(a) - order(b) || a.createdAt - b.createdAt || (a.id < b.id ? -1 : 1));
  // The earliest dated first, then as scanned: the first is the receipt's lead.
  const firstOf = (d: ReceiptScan[]) => ({ date: d.map((s) => s.extracted!.date ?? '~').sort()[0], at: Math.min(...d.map((s) => s.createdAt)) });
  return [...groups.values()].map(inOrder).sort((x, y) => {
    const a = firstOf(x);
    const b = firstOf(y);
    return a.date.localeCompare(b.date) || a.at - b.at || (x[0].id < y[0].id ? -1 : 1);
  });
}

const worst = (rs: ScanReading[]) => CONFIDENCE[Math.min(...rs.map((r) => CONFIDENCE.indexOf(r.confidence)))] ?? 'low';
const first = <K extends keyof ScanReading>(rs: ScanReading[], k: K): ScanReading[K] | null => rs.find((r) => r[k] != null && r[k] !== '')?.[k] ?? null;
const joined = (values: (string | null)[], sep: string, max: number) => {
  const unique = [...new Set(values.filter((v): v is string => !!v))];
  return unique.length ? unique.join(sep).slice(0, max) : null;
};
const sumOf = (rs: ScanReading[], k: 'subtotalCents' | 'taxCents' | 'otherTaxCents' | 'tipCents' | 'totalCents' | 'redeemedCents') => (rs.some((r) => r[k] != null) ? rs.reduce((s, r) => s + (r[k] ?? 0), 0) : null);

/** One document's pages as one reading: the amounts off the page that prints the total (the last such), the rest off the first page that has it. */
export function mergePages(pages: ReceiptScan[]): ScanReading {
  const rs = pages.map((p) => p.extracted!);
  if (rs.length === 1) return rs[0];
  const totals = rs.filter((r) => r.totalCents != null);
  const main = totals.length ? totals.reduce((best, r) => (r.page >= best.page ? r : best)) : rs[0];
  return {
    ...rs[0],
    date: first(rs, 'date'),
    dateText: first(rs, 'dateText'),
    vendorName: first(rs, 'vendorName'),
    vendorAddress: first(rs, 'vendorAddress'),
    description: first(rs, 'description'),
    subtotalCents: main.subtotalCents,
    taxCents: main.taxCents,
    otherTaxCents: main.otherTaxCents,
    tipCents: main.tipCents,
    totalCents: main.totalCents,
    redeemedCents: main.redeemedCents ?? null,
    gstNumber: first(rs, 'gstNumber'),
    recipientName: first(rs, 'recipientName'),
    paymentMethod: first(rs, 'paymentMethod'),
    cardType: first(rs, 'cardType'),
    cardLast4: first(rs, 'cardLast4'),
    documentNumber: first(rs, 'documentNumber'),
    originalReference: first(rs, 'originalReference'),
    originalDate: first(rs, 'originalDate'),
    confidence: worst(rs),
    confidenceNote: joined(rs.map((r) => r.confidenceNote), '; ', 300),
    handwriting: joined(rs.map((r) => r.handwriting), '; ', 200),
    page: 0,
    pageCount: rs.length,
  };
}

const TYPE_LABELS = { receipt: 'Receipt', invoice: 'Invoice', payment_slip: 'Card slip' } as const;

/** A document's name for the person: "Invoice 1043", "Receipt". */
function documentLabel(r: ScanReading): string {
  return `${TYPE_LABELS[r.documentType] ?? 'Receipt'}${r.documentNumber ? ` ${r.documentNumber}` : ''}`;
}

/** What each scan of a unit is, for showing beside its image: "Invoice 1043 · page 2 of 3", "Card slip · Visa …1234". */
export function roleOf(unit: Pick<Unit, 'documents' | 'slips'> & { copies?: Record<string, string> }, scanId: string, byId: ReadonlyMap<string, ReceiptScan>): string {
  const original = unit.copies?.[scanId];
  if (original) return `${roleOf(unit, original, byId)} · another photo`;
  const r = byId.get(scanId)?.extracted;
  if (!r) return 'Receipt';
  if (unit.slips.includes(scanId)) return [TYPE_LABELS.payment_slip, r.cardType || r.cardLast4 ? `${r.cardType ?? 'card'}${r.cardLast4 ? ` …${r.cardLast4}` : ''}` : null].filter(Boolean).join(' · ');
  const doc = unit.documents.find((d) => d.includes(scanId)) ?? [scanId];
  const head = byId.get(doc[0])?.extracted ?? r;
  const label = documentLabel({ ...r, documentNumber: r.documentNumber ?? head.documentNumber, documentType: head.documentType });
  return doc.length > 1 ? `${label} · page ${doc.indexOf(scanId) + 1} of ${doc.length}` : label;
}

/**
 * The scans given as one receipt. A single scan is itself. Otherwise each document's pages are merged (mergePages)
 * and the documents added up. Card slips set how it was paid, and what was: their amount when it's the documents'
 * total (or that and the tip the slip prints), the documents' total when the slip paid for more than these (other
 * invoices besides: noted), and the documents' total, flagged, when the slip is for less. Another photo of a page or
 * slip (copiesOf) is one of its files, counted once.
 */
export function combine(scans: ReceiptScan[]): Unit {
  const copyOf = copiesOf(scans);
  const copies = Object.fromEntries(copyOf);
  const photosOf = (id: string) => scans.filter((s) => copyOf.get(s.id) === id);
  const read = scans.filter((s) => s.extracted && !copyOf.has(s.id)).map((s) => withCopies(s, photosOf(s.id)));
  const docs = documentsOf(read);
  const slips = read.filter(isSlip);
  const docReadings = docs.map(mergePages);
  const slipReadings = slips.map((s) => s.extracted!);
  const leadScan = docs[0]?.[0] ?? slips[0] ?? scans[0];
  const scanIds = [...docs.flat(), ...slips].flatMap((s) => [s.id, ...photosOf(s.id).map((c) => c.id)]);
  const parts: Part[] = [
    ...docs.map((pages, i) => ({ scanIds: pages.map((p) => p.id), label: documentLabel(docReadings[i]), cents: docReadings[i].totalCents, slip: false })),
    ...slips.map((s) => ({ scanIds: [s.id], label: TYPE_LABELS.payment_slip, cents: s.extracted!.totalCents, slip: true })),
  ];
  const documents = docs.map((d) => d.map((s) => s.id));
  const slipIds = slips.map((s) => s.id);
  if (scans.length === 1 || (read.length <= 1 && !copyOf.size)) return { lead: leadScan.id, scanIds: scanIds.length ? scanIds : [leadScan.id], documents, slips: slipIds, copies, scan: leadScan, parts, notes: [] };

  const amounts = docReadings.length ? docReadings : slipReadings;
  const docTotal = sumOf(docReadings, 'totalCents');
  const slipTotal = sumOf(slipReadings, 'totalCents');
  const slipTip = sumOf(slipReadings, 'tipCents');
  let total = docReadings.length ? docTotal : slipTotal;
  let tip = sumOf(amounts, 'tipCents');
  let paidTogether = !docReadings.length;
  const notes: string[] = [];
  const own: ScanFlag[] = [];
  if (docReadings.length && slipTotal != null) {
    if (docTotal == null || Math.abs(Math.abs(slipTotal) - Math.abs(docTotal)) <= PAIR_TOLERANCE_CENTS) {
      total = slipTotal;
      paidTogether = true;
    } else if (slipTip && Math.abs(Math.abs(slipTotal) - Math.abs(slipTip) - Math.abs(docTotal)) <= PAIR_TOLERANCE_CENTS) {
      total = slipTotal;
      tip = (tip ?? 0) + slipTip;
      paidTogether = true;
    } else if (Math.abs(slipTotal) > Math.abs(docTotal)) {
      notes.push(`The card slip is for ${dollars(slipTotal)}, more than ${docs.length > 1 ? 'these' : 'this'} (${dollars(docTotal)}): it paid for other receipts too, or a tip. Logged at ${dollars(docTotal)}.`);
    } else {
      own.push({ code: 'slip_amount', message: `The card slip is for ${dollars(slipTotal)}, less than the ${dollars(docTotal)} on ${docs.length > 1 ? 'these' : 'this'}. Check what was paid.` });
    }
  }
  const docDates = docReadings.map((r) => r.date).filter((d): d is string => !!d).sort();
  const slipDate = first(slipReadings, 'date');
  const date = (paidTogether ? slipDate : null) ?? docDates[docDates.length - 1] ?? slipDate;
  const all = [...docReadings, ...slipReadings];
  const textFrom = [...docReadings, ...slipReadings];
  const payFrom = [...slipReadings, ...docReadings];
  const reading: ScanReading = {
    ...(docReadings[0] ?? slipReadings[0]),
    date,
    dateText: all.find((r) => r.date === date)?.dateText ?? null,
    vendorName: first(textFrom, 'vendorName'),
    vendorAddress: first(textFrom, 'vendorAddress'),
    description: joined(docReadings.map((r) => r.description), '; ', 200) ?? first(slipReadings, 'description'),
    subtotalCents: sumOf(amounts, 'subtotalCents'),
    taxCents: sumOf(amounts, 'taxCents'),
    otherTaxCents: sumOf(amounts, 'otherTaxCents'),
    tipCents: tip,
    totalCents: total,
    redeemedCents: sumOf(docReadings, 'redeemedCents'),
    gstNumber: first(textFrom, 'gstNumber'),
    recipientName: first(textFrom, 'recipientName'),
    paymentMethod: first(payFrom, 'paymentMethod'),
    cardType: first(payFrom, 'cardType'),
    cardLast4: first(payFrom, 'cardLast4'),
    documentNumber: joined(docReadings.map((r) => r.documentNumber), ', ', 80) ?? first(slipReadings, 'documentNumber'),
    originalReference: first(textFrom, 'originalReference'),
    originalDate: first(textFrom, 'originalDate'),
    confidence: worst(all),
    confidenceNote: joined(all.map((r) => r.confidenceNote), '; ', 300),
    handwriting: joined(all.map((r) => r.handwriting), '; ', 200),
    page: 0,
    pageCount: 0,
  };
  // The flags of its scans, less what the others answer, then its own.
  const inUnit = new Set(scanIds);
  const answered = (f: ScanFlag) =>
    (f.code === 'possible_duplicate' && !!f.scanId && inUnit.has(f.scanId)) ||
    (f.code === 'missing_total' && reading.totalCents != null) ||
    (f.code === 'missing_date' && !!reading.date) ||
    (f.code === 'no_gst_number' && !!reading.gstNumber) ||
    (f.code === 'large_purchase_details' && !!reading.recipientName);
  const seen = new Set<string>();
  // Every photo's: those of a page's other photos too, and what reading them cost.
  const photos = scans.filter((s) => s.extracted);
  const flags = [...photos.flatMap((s) => s.flags.filter((f) => !answered(f))), ...own].filter((f) => {
    const key = `${f.code}:${f.message}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const calls = photos.flatMap((s) => s.calls);
  return {
    lead: leadScan.id,
    scanIds,
    documents,
    slips: slipIds,
    copies,
    scan: { ...leadScan, extracted: reading, flags, calls, costMicros: photos.reduce((s, x) => s + x.costMicros, 0) },
    parts,
    notes,
  };
}

/** Sets of up to `max` of the candidates whose totals come to `target` (within PAIR_TOLERANCE_CENTS), at most `limit` of them. */
export function subsetsSumming(totals: number[], target: number, max: number, limit: number): number[][] {
  const found: number[][] = [];
  const walk = (start: number, picked: number[], sum: number) => {
    if (found.length >= limit) return;
    if (picked.length && Math.abs(sum - target) <= PAIR_TOLERANCE_CENTS) found.push([...picked]);
    if (picked.length >= max) return;
    for (let i = start; i < totals.length; i++) {
      // Amounts are all one sign: past the target (and the tolerance) adding more only goes further.
      if (Math.abs(sum + totals[i]) > Math.abs(target) + PAIR_TOLERANCE_CENTS) continue;
      walk(i + 1, [...picked, i], sum + totals[i]);
    }
  };
  walk(0, [], 0);
  return found;
}

/**
 * The scans waiting, as receipts: pages of one document together, then each card slip with the documents it paid
 * for when exactly one set of them (the nearest dozen in date, of the slip's vendor and kind, dated up to
 * SLIP_DAYS_BEFORE before it) comes to its amount, or that less the tip it prints. When two sets fit, the one dated the
 * slip's own day is taken if it's alone in that; otherwise the slip waits on its own for the person to link it.
 * `paidSlips`: slips already on a logged receipt that paid for more, with what's left of their amount.
 */
export function bundleScans(waiting: ReceiptScan[], paidSlips: { scan: ReceiptScan; remainingCents: number }[] = []): Unit[] {
  // Another photo of a page or slip goes where that one goes.
  const copyOf = copiesOf(waiting);
  const withPhotos = (scans: ReceiptScan[]) => [...scans, ...waiting.filter((c) => scans.some((s) => copyOf.get(c.id) === s.id))];
  const read = waiting.filter((s) => s.extracted && !copyOf.has(s.id));
  const docs = documentsOf(read).map((pages) => ({ pages, r: mergePages(pages) }));
  const used = new Set<number>();
  const units: Unit[] = [];
  const slips = [
    ...read.filter(isSlip).map((scan) => ({ scan, target: scan.extracted!.totalCents, paid: false })),
    ...paidSlips.map(({ scan, remainingCents }) => ({ scan, target: remainingCents, paid: true })),
  ].sort((a, b) => (a.scan.extracted!.date ?? '~').localeCompare(b.scan.extracted!.date ?? '~') || (a.scan.id < b.scan.id ? -1 : 1));
  for (const slip of slips) {
    const s = slip.scan.extracted!;
    const matched = slip.target == null || slip.target === 0 ? null : slipDocuments(slip.target, s, slip.scan, docs, used);
    if (matched) {
      matched.forEach((i) => used.add(i));
      units.push(combine(withPhotos([...matched.flatMap((i) => docs[i].pages), slip.scan])));
    } else if (!slip.paid) units.push(combine(withPhotos([slip.scan])));
  }
  docs.forEach((d, i) => {
    if (!used.has(i)) units.push(combine(withPhotos(d.pages)));
  });
  return units;
}

function slipDocuments(target: number, s: ScanReading, slipScan: ReceiptScan, docs: { pages: ReceiptScan[]; r: ScanReading }[], used: Set<number>): number[] | null {
  const candidates = docs
    .map((d, i) => ({ ...d, i }))
    .filter(({ r, pages, i }) => {
      if (used.has(i) || r.totalCents == null || r.kind !== s.kind || currencyOf(r) !== currencyOf(s) || !slipVendorAgrees(s.vendorName, r.vendorName) || !hintsAgree(pages[0], slipScan)) return false;
      // Unnamed on both sides says nothing: a slip goes with what names its vendor, or what's dated its day.
      if (!(r.vendorName && s.vendorName) && !(r.date && s.date && r.date === s.date)) return false;
      if (r.date && s.date) {
        const before = days(s.date, r.date);
        if (before > SLIP_DAYS_BEFORE || before < -SLIP_DAYS_AFTER) return false;
      }
      return true;
    })
    .sort((a, b) => (s.date && a.r.date && b.r.date ? Math.abs(days(s.date, a.r.date)) - Math.abs(days(s.date, b.r.date)) : 0) || a.i - b.i)
    .slice(0, MAX_SLIP_CANDIDATES);
  const totals = candidates.map((c) => c.r.totalCents!);
  const targets = [target, ...(s.tipCents ? [target - s.tipCents] : [])];
  const sets = targets.flatMap((t) => subsetsSumming(totals, t, MAX_SLIP_DOCUMENTS, 4));
  const unique = [...new Map(sets.map((set) => [set.join(','), set])).values()];
  if (unique.length === 1) return unique[0].map((k) => candidates[k].i);
  const sameDay = unique.filter((set) => !!s.date && set.every((k) => candidates[k].r.date === s.date));
  return sameDay.length === 1 ? sameDay[0].map((k) => candidates[k].i) : null;
}

/**
 * A unit paid for by one card slip and logged one invoice at a time: each document as its own receipt, with the slip
 * on it (combine notes the slip paid for more).
 */
export function splitUnit(unit: Pick<Unit, 'documents' | 'slips' | 'copies'>, byId: ReadonlyMap<string, ReceiptScan>): Unit[] {
  const photos = (ids: string[]) => [...ids, ...Object.keys(unit.copies).filter((c) => ids.includes(unit.copies[c]))].flatMap((id) => byId.get(id) ?? []);
  const slips = photos(unit.slips);
  return unit.documents.map((d) => combine([...photos(d), ...slips]));
}

// ——— What a logged amount may be instead of a total ———

export interface AmountRelation {
  score: number;
  /** In words, after "You logged $X: " — "its subtotal, before tax". */
  why: string;
}

/** The score of the logged amount being the total after all (pairing turned it down for its month or category). */
export const SAME_TOTAL_SCORE = 100;
/** The score of "close to its total": anything else says more. */
export const CLOSE_SCORE = 30;
/** How far off "close" may be. */
const CLOSE_SHARE = 0.05;

const digitsOf = (c: number) => String(Math.abs(c));

/**
 * How an amount logged for a receipt relates to the receipt when it isn't its total, or null when nothing says it's
 * that receipt: its subtotal, its total before the tip, one of its documents or slips (or a few of them together),
 * its digits in another order, a decimal place or one digit off, or close to it. Signs aside: a refund's are negative
 * on both sides.
 */
export function amountRelation(cents: number, unit: { scan: { extracted: (Pick<ScanReading, 'totalCents' | 'subtotalCents' | 'tipCents' | 'taxCents' | 'otherTaxCents'> & { redeemedCents?: number | null }) | null }; parts: Pick<Part, 'label' | 'cents' | 'slip'>[] }): AmountRelation | null {
  const r = unit.scan.extracted;
  if (!r || r.totalCents == null || cents === 0) return null;
  const amount = Math.abs(cents);
  const total = Math.abs(r.totalCents);
  const near = (x: number | null | undefined) => x != null && Math.abs(amount - Math.abs(x)) <= PAIR_TOLERANCE_CENTS;
  if (near(total)) return { score: SAME_TOTAL_SCORE, why: 'its total' };
  if (near(r.subtotalCents)) return { score: 80, why: 'its subtotal, before tax' };
  if (r.tipCents && near(total - Math.abs(r.tipCents))) return { score: 75, why: 'its total before the tip' };
  if (r.redeemedCents && near(total + Math.abs(r.redeemedCents))) return { score: 75, why: 'its total before the store money or gift card' };
  if (r.taxCents != null && near(total - Math.abs(r.taxCents) - Math.abs(r.otherTaxCents ?? 0) - Math.abs(r.tipCents ?? 0))) return { score: 75, why: 'its amount before tax' };
  const parts = unit.parts.filter((p) => p.cents != null);
  const part = parts.find((p) => near(p.cents));
  if (part && parts.length > 1) return { score: 70, why: part.slip ? 'what its card slip shows' : `the total of ${part.label}, one of the ${parts.filter((p) => !p.slip).length} on it` };
  const docs = parts.filter((p) => !p.slip);
  if (docs.length > 2) {
    const [set] = subsetsSumming(docs.map((p) => Math.abs(p.cents!)), amount, MAX_SLIP_DOCUMENTS, 1);
    if (set && set.length < docs.length) return { score: 65, why: `${set.map((k) => docs[k].label).join(' and ')} together, ${set.length} of the ${docs.length} on it` };
  }
  const a = digitsOf(amount);
  const t = digitsOf(total);
  if (a.length === t.length && a !== t && [...a].sort().join('') === [...t].sort().join('')) return { score: 50, why: 'its total’s digits in another order' };
  if (amount * 10 === total || amount === total * 10) return { score: 50, why: 'a decimal place off its total' };
  if (a.length === t.length && [...a].filter((d, i) => d !== t[i]).length === 1) return { score: 45, why: 'one digit off its total' };
  if (Math.abs(amount - total) <= total * CLOSE_SHARE) return { score: CLOSE_SCORE, why: 'close to its total' };
  return null;
}
