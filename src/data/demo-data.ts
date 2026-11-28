import { businessSpaceCategories, missingOwnerCategories } from '@/lib/business';
import { categorize } from '@/lib/categorize';
import { addMonths, daysInMonth, monthKey, toISODate, todayISO } from '@/lib/dates';
import { defaultCategories } from '@/lib/defaults';
import type { ReceiptLogEntry } from '@/lib/receipt-log';
import type { ReceiptScan, ScanFlag, ScanReading } from '@/lib/receipt-scan';
import type { Account, Category, Rule, Transaction } from '@/lib/types';

import type { Seed, SeedBusiness } from './memory-store';

/** Deterministic pseudo-random numbers so the demo looks the same every time. */
function rng(seed: number) {
  let s = seed;
  return () => {
    s = (s * 1664525 + 1013904223) % 4294967296;
    return s / 4294967296;
  };
}

/** Four months of realistic Canadian spending, ending today, and a small business with its own account. */
export function buildDemoData(now: Date = new Date()): Seed {
  const rand = rng(42);
  const between = (min: number, max: number) => Math.round((min + rand() * (max - min)) * 100);
  const pick = <T,>(xs: T[]) => xs[Math.floor(rand() * xs.length)];
  const today = todayISO(now);
  const created = now.getTime();

  const accounts: Account[] = [
    { id: 'demo-chq', name: 'Everyday Chequing', institution: 'Demo Bank', type: 'chequing', currency: 'CAD', balanceCents: 421055, balanceUpdatedAt: created, createdAt: created },
    { id: 'demo-visa', name: 'Cash Back Visa', institution: 'Demo Bank', type: 'credit', currency: 'CAD', balanceCents: 128430, balanceUpdatedAt: created, createdAt: created + 1 },
    { id: 'demo-tfsa', name: 'TFSA', institution: 'Demo Brokerage', type: 'tfsa', currency: 'CAD', balanceCents: 1850000, balanceUpdatedAt: created, createdAt: created + 2 },
  ];
  const categories: Category[] = defaultCategories().map((c) => (c.id === 'dining' ? { ...c, monthlyLimitCents: 30000 } : c));
  const rules: Rule[] = [{ id: 'e-transfer-sent-jordan-lee', pattern: 'E TRANSFER SENT JORDAN', categoryId: 'housing', createdAt: created }];
  const validIds = new Set(categories.map((c) => c.id));

  const transactions: Transaction[] = [];
  let n = 0;
  const add = (accountId: string, date: string | null, amountCents: number, description: string) => {
    if (!date || date > today) return;
    transactions.push({
      id: `demo-${n++}`,
      accountId,
      date,
      amountCents,
      description,
      categoryId: categorize(description, amountCents, rules, validIds).categoryId,
      notes: '',
      source: 'demo',
      createdAt: created,
    });
  };

  const current = monthKey(today);
  for (let i = 3; i >= 0; i--) {
    const month = addMonths(current, -i);
    const [y, m] = month.split('-').map(Number);
    const day = (d: number) => toISODate(y, m, Math.min(d, daysInMonth(month)));

    add('demo-chq', day(1), -185000, 'E-TRANSFER SENT JORDAN LEE');
    add('demo-chq', day(8), -between(85, 130), 'HYDRO ONE NETWORKS');
    add('demo-chq', day(12), -between(60, 110), 'ENBRIDGE GAS');
    add('demo-chq', day(16), -50000, 'TFSA CONTRIBUTION');
    add('demo-chq', day(20), -9500, 'ROGERS ******4421');
    add('demo-chq', day(22), -between(900, 1300), 'VISA PAYMENT');
    add('demo-visa', day(23), between(900, 1300), 'PAYMENT - THANK YOU');
    add('demo-chq', day(28), between(2, 5), 'INTEREST PAID');

    add('demo-visa', day(3), -1649, 'NETFLIX.COM');
    add('demo-visa', day(9), -1199, 'SPOTIFY P1A2B3');
    add('demo-visa', day(15), -2999, 'GOODLIFE FITNESS CLUBS');
    add('demo-visa', day(2), -5000, 'PRESTO AUTOLOAD');
    add('demo-visa', day(17), -5000, 'PRESTO AUTOLOAD');

    for (const d of [2, 9, 16, 23, 30]) add('demo-visa', day(d), -between(60, 160), pick(['LOBLAWS #1029', 'NO FRILLS #3321', 'METRO #155', 'FARM BOY #12']));
    for (let k = 0; k < 10; k++) add('demo-visa', day(1 + Math.floor(rand() * 28)), -between(2.1, 8.5), 'TIM HORTONS #2231');
    // Dining creeps up in the current month so the trend insight has something to say.
    const diningCount = i === 0 ? 7 : 4;
    for (let k = 0; k < diningCount; k++) {
      add('demo-visa', day(1 + Math.floor(rand() * 27)), -between(18, 75), pick(['PIZZA PIZZA #45', 'SUSHI GO', 'UBER EATS TORONTO', 'OSMOWS SHAWARMA', 'THE ROYAL PUB']));
    }
    for (let k = 0; k < 2; k++) add('demo-visa', day(5 + k * 12), -between(45, 70), 'PETRO-CANADA GAS BAR');
    add('demo-visa', day(11), -between(15, 90), 'AMZN MKTP CA*2K3');
    add('demo-visa', day(19), -between(12, 40), 'SHOPPERS DRUG MART #0821');
    if (i % 2 === 0) add('demo-visa', day(25), -between(25, 45), 'CINEPLEX ENTERTAINMENT');
  }

  // Payroll every second Friday.
  const firstPay = new Date(Date.UTC(Number(addMonths(current, -3).slice(0, 4)), Number(addMonths(current, -3).slice(5, 7)) - 1, 1));
  while (firstPay.getUTCDay() !== 5) firstPay.setUTCDate(firstPay.getUTCDate() + 1);
  for (let d = new Date(firstPay); ; d.setUTCDate(d.getUTCDate() + 14)) {
    const iso = d.toISOString().slice(0, 10);
    if (iso > today) break;
    add('demo-chq', iso, 245000, 'PAYROLL DEPOSIT ACME CORP');
  }

  // An accidental double charge this month.
  const dupDay = Math.min(Number(today.slice(8, 10)), 6);
  if (dupDay >= 2) {
    const [y, m] = current.split('-').map(Number);
    add('demo-visa', toISODate(y, m, dupDay - 1), -4999, 'BEST BUY #924');
    add('demo-visa', toISODate(y, m, dupDay), -4999, 'BEST BUY #924');
  }

  // One the categorizer can't place, to show the "needs a category" flow.
  add('demo-chq', toISODate(Number(current.slice(0, 4)), Number(current.slice(5, 7)), 1), -6000, 'E-TRANSFER SENT ALEX P');

  // A few paper receipts in the log, this year and last, so the Receipts screen has totals to show: some for the
  // demo's business, the rest not assigned yet.
  const year = Number(today.slice(0, 4));
  const receiptLog: ReceiptLogEntry[] = [];
  const logged: [number, string, number, number, string?][] = [
    [year - 1, 'gas', 40, 90, 'demo-studio'],
    [year - 1, 'materials', 25, 180, 'demo-studio'],
    [year - 1, 'food', 12, 45],
    [year, 'gas', 40, 95, 'demo-studio'],
    [year, 'gas', 40, 95],
    [year, 'materials', 20, 240, 'demo-studio'],
    [year, 'food', 10, 40],
    [year, 'personal', 15, 80],
  ];
  const thisMonth = Number(today.slice(5, 7));
  for (const [y, categoryId, min, max, businessId] of logged) {
    // This year's are logged under this month, as the log does now; last year's by year only, as Tracktable did.
    receiptLog.push({ id: `demo-receipt-${receiptLog.length}`, year: y, ...(y === year ? { month: thisMonth } : {}), categoryId, cents: between(min, max), ...(businessId ? { businessId } : {}), createdAt: created + receiptLog.length });
  }
  // A purchase paid at once for two invoices (demoScans), and the bakery's $32.90 logged with two digits swapped, which
  // the ledger suggests it could be.
  receiptLog.push({ id: 'demo-receipt-deck', year, month: thisMonth, categoryId: 'materials', cents: BUNDLE_CENTS, note: 'Deck lumber', businessId: 'demo-studio', createdAt: created + receiptLog.length });
  receiptLog.push({ id: 'demo-receipt-bakery', year, month: thisMonth, categoryId: 'food', cents: 2390, createdAt: created + receiptLog.length });
  const receiptScans = demoScans(receiptLog, year, thisMonth, created);

  const business = demoBusiness(now, created);
  // Pay from the business lands in personal chequing, linked to its side in the business.
  for (const draw of business.transactions.filter((t) => t.transferId)) {
    transactions.push({ ...draw, id: draw.transferId!, accountId: 'demo-chq', amountCents: -draw.amountCents, description: 'E-TRANSFER RECEIVED DEMO STUDIO', categoryId: 'owner-draw', transferId: draw.id, transferOwner: business.id });
  }
  return {
    accounts,
    categories: [...categories, ...missingOwnerCategories(categories)],
    rules,
    transactions,
    receiptLog,
    receiptScans,
    businesses: [business],
    projectDocs: demoProjects(now, created, business.id),
  };
}

/**
 * Two projects, so the Projects screen has something to show: a client job for the demo's business, at a rate, with a
 * few days' time and a cost; and a personal one, under a category, with a cost.
 */
function demoProjects(now: Date, created: number, businessId: string): NonNullable<Seed['projectDocs']> {
  const at = (daysAgo: number, hour: number, minute = 0) => new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo, hour, minute).getTime();
  const day = (daysAgo: number) => todayISO(new Date(now.getFullYear(), now.getMonth(), now.getDate() - daysAgo));
  const projects = [
    { id: 'demo-project-site', name: 'Client website', businessId, categoryId: 'biz-sales', hourlyRateCents: 8500, archived: false, createdAt: created },
    { id: 'demo-project-deck', name: 'Back deck', businessId: null, categoryId: 'shopping', hourlyRateCents: null, archived: false, createdAt: created + 1 },
  ];
  const timeEntries = [
    { id: 'demo-time-0', projectId: 'demo-project-site', start: at(6, 9), end: at(6, 12, 30), note: 'Design', assign: null, createdAt: created },
    { id: 'demo-time-1', projectId: 'demo-project-site', start: at(5, 13), end: at(5, 17, 15), note: 'Build', assign: null, createdAt: created },
    { id: 'demo-time-2', projectId: 'demo-project-site', start: at(2, 10), end: at(2, 11, 45), note: 'Fixes', assign: null, createdAt: created },
    { id: 'demo-time-3', projectId: 'demo-project-deck', start: at(3, 8), end: at(3, 14), note: 'Framing', assign: null, createdAt: created },
  ];
  const projectCosts = [
    { id: 'demo-cost-0', projectId: 'demo-project-site', date: day(5), cents: 2400, description: 'Stock photos', assign: { businessId, categoryId: 'biz-advertising' }, createdAt: created },
    { id: 'demo-cost-1', projectId: 'demo-project-deck', date: day(3), cents: 18650, description: 'Lumber (cash)', assign: null, createdAt: created },
  ];
  return { projects, timeEntries, projectCosts };
}

/**
 * The demo's business, in a space of its own (shared businesses): a chequing account with clients' payments, a few
 * costs and a monthly draw. Its own random numbers, so the personal data above stays as it was.
 */
function demoBusiness(now: Date, created: number): SeedBusiness {
  const rand = rng(7);
  const between = (min: number, max: number) => Math.round((min + rand() * (max - min)) * 100);
  const today = todayISO(now);
  const id = 'demo-studio';
  const accountId = 'demo-studio-chq';
  const transactions: Transaction[] = [];
  const add = (date: string | null, amountCents: number, description: string, categoryId: string, extra: Partial<Transaction> = {}) => {
    if (!date || date > today) return;
    transactions.push({ id: `demo-studio-${transactions.length}`, accountId, date, amountCents, description, categoryId, notes: '', source: 'demo', createdAt: created, ...extra });
  };
  const current = monthKey(today);
  for (let i = 3; i >= 0; i--) {
    const month = addMonths(current, -i);
    const [y, m] = month.split('-').map(Number);
    const day = (d: number) => toISODate(y, m, Math.min(d, daysInMonth(month)));
    add(day(4), between(1200, 2400), 'E-TRANSFER RECEIVED NORTHWIND LTD', 'biz-sales');
    add(day(18), between(800, 1600), 'MOBILE DEPOSIT CHEQUE', 'biz-sales');
    add(day(6), -2999, 'ADOBE CREATIVE CLD', 'biz-licences');
    add(day(12), -between(40, 120), 'STAPLES #224', 'biz-office');
    add(day(27), -1500, 'MONTHLY ACCOUNT FEE', 'biz-interest');
    add(day(25), -150000, 'E-TRANSFER SENT DEMO', 'transfer', { transferId: `demo-draw-${i}`, transferOwner: null });
  }
  const accounts: Account[] = [{ id: accountId, name: 'Studio Chequing', institution: 'Demo Bank', type: 'chequing', currency: 'CAD', balanceCents: 640000, balanceUpdatedAt: created, createdAt: created + 3 }];
  return { id, name: 'Demo Studio', accounts, categories: businessSpaceCategories(defaultCategories()), transactions };
}

/**
 * A few scanned receipts as if read already, so Review and Ledger have something to show: one paired with a logged
 * gas receipt with nothing to check, one paired but missing the vendor's GST/HST number, one not in the log with an
 * unusual tax rate, and a partial refund of the building supplies that names their sale. The demo can't upload or
 * read (that's on the server); confirming works.
 */
function demoScans(log: ReceiptLogEntry[], year: number, month: number, created: number): ReceiptScan[] {
  const day = (d: number) => `${year}-${String(month).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const gas = log.find((e) => e.year === year && e.categoryId === 'gas')!;
  const materials = log.find((e) => e.year === year && e.categoryId === 'materials')!;
  const split = (total: number) => {
    const subtotal = Math.round(total / 1.13);
    return { subtotalCents: subtotal, taxCents: total - subtotal, totalCents: total };
  };
  const call = (input: number, output: number) => ({ model: 'claude-haiku-5-5', batch: false, inputTokens: input, outputTokens: output, costMicros: input * 0.1 + output * 0.5, at: created });
  const scan = (n: number, fileName: string, reading: Partial<ScanReading>, flags: ScanFlag[], calls: ReturnType<typeof call>[]): ReceiptScan => ({
    id: String(n).repeat(64).slice(0, 64),
    fileName,
    path: '',
    contentType: 'image/jpeg',
    bytes: 240_000,
    status: 'read',
    error: null,
    hint: null,
    extracted: {
      kind: 'purchase',
      date: null,
      dateText: null,
      time: null,
      vendorName: null,
      vendorAddress: null,
      description: null,
      subtotalCents: null,
      taxCents: null,
      otherTaxCents: null,
      tipCents: null,
      totalCents: null,
      redeemedCents: null,
      gstNumber: null,
      recipientName: null,
      paymentMethod: null,
      cardType: null,
      cardLast4: null,
      currency: 'CAD',
      documentNumber: null,
      originalReference: null,
      originalDate: null,
      handwriting: null,
      confidence: 'high',
      confidenceNote: null,
      documentType: 'receipt',
      page: 0,
      pageCount: 0,
      photoProblem: 'none',
      ...reading,
    },
    flags,
    model: 'claude-haiku-5-5',
    calls,
    costMicros: calls.reduce((s, c) => s + c.costMicros, 0),
    review: 'needs_review',
    entryId: null,
    rotation: 0,
    kept: false,
    createdAt: created + n,
    claimedAt: null,
    batchId: null,
  });
  const returned = Math.min(1130, Math.floor(materials.cents / 2));
  return [
    scan(1, 'IMG_0412.jpg', { date: day(3), vendorName: 'Northway Fuels', vendorAddress: '88 King St, Kingston ON', description: 'Regular gas', ...split(gas.cents), gstNumber: '812345678 RT0001', paymentMethod: 'card', cardType: 'Visa', cardLast4: '4242' }, [], [call(2210, 540)]),
    scan(2, 'IMG_0413.jpg', { date: day(5), vendorName: 'Lakeshore Building Supply', description: 'Deck screws, 2x4 lumber', ...split(materials.cents), documentNumber: '0005 4471', paymentMethod: 'debit', cardType: 'Interac' }, materials.cents >= 10000 ? [{ code: 'no_gst_number', message: 'No GST/HST number was read. CRA needs the vendor’s number to allow the HST on a purchase of $100 or more as a credit.' }] : [], [call(2380, 610)]),
    scan(
      4,
      'IMG_0421.jpg',
      {
        kind: 'refund',
        date: day(9),
        vendorName: 'Lakeshore Building Supply',
        description: 'Return: deck screws',
        subtotalCents: -split(returned).subtotalCents,
        taxCents: -split(returned).taxCents,
        totalCents: -returned,
        documentNumber: 'R 0912',
        originalReference: 'Orig Trx 4471',
        originalDate: day(5),
        paymentMethod: 'debit',
        cardType: 'Interac',
        handwriting: 'R1',
      },
      [],
      [call(2290, 620)]
    ),
    scan(3, 'IMG_0418.jpg', { date: day(8), vendorName: 'Corner Bakery', description: 'Bread, coffee, sandwiches', subtotalCents: 3150, taxCents: 140, totalCents: 3290, paymentMethod: 'cash', confidence: 'medium', confidenceNote: 'The tax line is faint.' }, [{ code: 'tax_rate', message: 'GST/HST is 4.4% of the subtotal, not 13% or 5%. Some items may be exempt or zero-rated: check before claiming it.' }], [call(2150, 590)]),
    // One purchase of several files (BUNDLE_CENTS logged for it): an invoice of two pages, another invoice, and the
    // card slip that paid for both. Review shows them as one receipt.
    scan(5, 'Invoice 8812 p1.jpg', { ...timber, date: day(6), documentNumber: 'INV-8812', description: 'Deck boards, joists', page: 1, pageCount: 2 }, [], [call(2600, 640)]),
    scan(6, 'Invoice 8812 p2.jpg', { ...timber, date: day(6), documentNumber: 'INV-8812', page: 2, pageCount: 2, subtotalCents: 20000, taxCents: 2600, totalCents: 22600 }, [], [call(2500, 600)]),
    scan(7, 'Invoice 8813.jpg', { ...timber, date: day(6), documentNumber: 'INV-8813', description: 'Post anchors', subtotalCents: 10000, taxCents: 1300, totalCents: 11300 }, [], [call(2450, 610)]),
    scan(8, 'Card slip.jpg', { documentType: 'payment_slip', date: day(6), vendorName: 'KINGSTON TIMBER MART', totalCents: BUNDLE_CENTS, paymentMethod: 'card', cardType: 'Visa', cardLast4: '4242', documentNumber: 'AUTH 071144' }, [], [call(1900, 420)]),
    // A photo picked by mistake: Review says so first, with Delete.
    scan(9, 'IMG_0430.jpg', { documentType: 'receipt', photoProblem: 'not_a_receipt', confidence: 'low', confidenceNote: 'A photo of a coffee mug on a desk.', currency: 'CAD' }, [{ code: 'not_a_receipt', message: 'This doesn’t look like a receipt: a photo of a coffee mug on a desk.' }], [call(1800, 300)]),
  ];
}

/** What the demo's purchase of several files came to, as logged (demoScans). */
const BUNDLE_CENTS = 33900;
const timber: Partial<ScanReading> = { documentType: 'invoice', vendorName: 'Kingston Timber Mart', vendorAddress: '400 Princess St, Kingston ON', gstNumber: '123456782 RT0001' };
