import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { ReceiptLogCategory, ReceiptLogEntry } from '@/lib/receipt-log';
import { fieldsOf, pairScans, type ReceiptScan, type ScanReading } from '@/lib/receipt-scan';

import { LedgerPanel, ReviewPanel, reviewQueue } from '../receipt-scan';

const mockFinance = {
  store: {
    scanUrl: () => Promise.resolve(null),
    scanReceipts: jest.fn(),
    confirmScan: jest.fn(() => Promise.resolve('gas-1')),
    unconfirmScan: jest.fn(() => Promise.resolve()),
    deleteScan: jest.fn(() => Promise.resolve()),
  },
  businesses: [],
};
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance }));
jest.mock('../receipt', () => ({ PICK_TYPES: [], prepare: jest.fn() }));
jest.mock('../save-csv', () => ({ saveCsv: jest.fn() }));
// Deleting a scan asks first, in a sheet: nothing here deletes unless a test says yes.
const mockAsk = jest.fn();
jest.mock('../confirm', () => ({ useConfirm: () => [null, mockAsk], useSheetConfirm: () => [null, jest.fn()] }));
jest.mock('@/global.css', () => ({}));

const reading = (over: Partial<ScanReading> = {}): ScanReading => ({
  kind: 'purchase',
  date: '2026-03-14',
  dateText: null,
  time: null,
  vendorName: 'Northway Fuels',
  vendorAddress: null,
  description: null,
  subtotalCents: null,
  taxCents: null,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 4500,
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
  ...over,
});

const scan = (over: Partial<ReceiptScan> = {}): ReceiptScan => ({
  id: 'a'.repeat(64),
  fileName: 'IMG.jpg',
  path: '',
  contentType: 'image/jpeg',
  bytes: 1,
  status: 'read',
  error: null,
  hint: { year: 2026, month: 3, categoryId: null },
  extracted: reading(),
  flags: [],
  model: 'claude-haiku-5-5',
  calls: [],
  costMicros: 0,
  review: 'needs_review',
  entryId: null,
  rotation: 0,
  kept: false,
  createdAt: 0,
  claimedAt: null,
  batchId: null,
  ...over,
});

const categories: ReceiptLogCategory[] = [{ id: 'gas', label: 'Gas', key: 'g' }];
const entries: ReceiptLogEntry[] = [{ id: 'gas-1', year: 2026, month: 3, categoryId: 'gas', cents: 4500, createdAt: 0 }];

const panel = (s: ReceiptScan) => <ReviewPanel entries={entries} categories={categories} scans={[s]} pairing={pairScans(entries, [s])} focus={s.id} canScan />;
const field = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onChangeText === 'function')[0];
const choice = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onChange === 'function')[0].props.value as string;

// Every renderer is unmounted after its test. One left mounted keeps its timers running (a scan being read ticks the
// panel's clock) and renders again after the file's environment is torn down, failing the run.
const mounted: ReactTestRenderer[] = [];
function mount(element: Parameters<typeof create>[0]) {
  const r = create(element);
  mounted.push(r);
  return r;
}
afterEach(async () => {
  await act(async () => mounted.splice(0).forEach((r) => r.unmount()));
});

async function render(s: ReceiptScan) {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = mount(panel(s));
  });
  return r;
}

describe('reviewing a scan that is read again', () => {
  it('shows a stuck scan’s first reading, paired with the logged receipt, once it is read', async () => {
    const r = await render(scan({ status: 'uploaded', extracted: null, model: null }));
    expect(field(r, 'Total paid').props.value).toBe('');
    // Unread, it's most likely logged already: the person picks.
    expect(choice(r, 'This is')).toBe('');
    await act(async () => r.update(panel(scan())));
    expect(field(r, 'Total paid').props.value).toBe('45.00');
    expect(choice(r, 'This is')).toBe('gas-1');
  });

  it('shows Sonnet’s reading in place of Haiku’s', async () => {
    const r = await render(scan({ extracted: reading({ totalCents: 5400 }) }));
    expect(field(r, 'Total paid').props.value).toBe('54.00');
    await act(async () => r.update(panel(scan({ model: 'claude-sonnet-5-5' }))));
    expect(field(r, 'Total paid').props.value).toBe('45.00');
  });

  it('keeps what’s typed when the same reading arrives again', async () => {
    const r = await render(scan());
    await act(async () => field(r, 'Vendor').props.onChangeText('Northway Fuels #12'));
    await act(async () => r.update(panel(scan({ rotation: 90, extracted: reading() }))));
    expect(field(r, 'Vendor').props.value).toBe('Northway Fuels #12');
  });

  it('keeps a confirmed scan’s form on what was confirmed', async () => {
    const confirmed = scan({ review: 'confirmed', entryId: 'gas-1' });
    const { confidence: _c, confidenceNote: _n, dateText: _d, time: _t, handwriting: _h, ...receipt } = reading();
    const logged = [{ ...entries[0], scanId: confirmed.id, receipt }];
    const view = (s: ReceiptScan) => <ReviewPanel entries={logged} categories={categories} scans={[s]} pairing={pairScans(logged, [s])} focus={s.id} canScan />;
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view(confirmed));
    });
    await act(async () => field(r, 'Vendor').props.onChangeText('Northway Fuels #12'));
    await act(async () => r.update(view({ ...confirmed, model: 'claude-sonnet-5-5', extracted: reading({ totalCents: 5400 }) })));
    expect(field(r, 'Vendor').props.value).toBe('Northway Fuels #12');
    expect(field(r, 'Total paid').props.value).toBe('45.00');
  });
});

describe('a photo with a problem', () => {
  const buttons = (r: ReactTestRenderer) => [...new Set(r.root.findAll((n) => typeof n.props.label === 'string' && typeof n.props.onPress === 'function').map((n) => n.props.label as string))];
  const press = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onPress === 'function')[0].props.onPress();

  it('that isn’t a receipt is said so, first in the queue, with Delete, never paired or offered a form', async () => {
    const mug = scan({ extracted: reading({ photoProblem: 'not_a_receipt', totalCents: null, date: null, confidenceNote: 'A photo of a mug.' }), flags: [{ code: 'not_a_receipt', message: 'This doesn’t look like a receipt: a photo of a mug.' }] });
    const pairing = pairScans(entries, [mug]);
    expect(pairing.unmatched).toEqual([]);
    expect(reviewQueue([mug], pairing).map((q) => q.kind)).toEqual(['problem']);
    const r = await render(mug);
    expect(field(r, 'Total paid')).toBeUndefined();
    expect(buttons(r)).toEqual(expect.arrayContaining(['Delete it']));
    expect(r.root.findAll((n) => n.props.children === 'A photo of a mug.').length).toBeGreaterThan(0);
  });

  it('that’s blurry offers a new photo, a second read, keeping it, or deleting it; kept, it’s paired as any other', async () => {
    const keepScan = jest.fn();
    Object.assign(mockFinance.store, { keepScan });
    const blurry = scan({ extracted: reading({ photoProblem: 'blurry' }), flags: [{ code: 'photo_problem', message: 'The photo is blurry, so parts of it may be misread.' }] });
    const r = await render(blurry);
    expect(buttons(r)).toEqual(expect.arrayContaining(['Replace with a new photo', 'Read again with Sonnet', 'Keep it and check what was read', 'Delete']));
    await act(async () => press(r, 'Keep it and check what was read'));
    expect(keepScan).toHaveBeenCalledWith(blurry.id);
    const kept = { ...blurry, kept: true };
    expect(pairScans(entries, [kept]).pairs.get(kept.id)?.entryId).toBe('gas-1');
    await act(async () => r.update(panel(kept)));
    expect(field(r, 'Total paid').props.value).toBe('45.00');
  });

  it('that isn’t a receipt, kept and typed in, is offered the receipt logged for it, not added again', async () => {
    mockFinance.store.confirmScan.mockClear();
    Object.assign(mockFinance.store, { keepScan: jest.fn() });
    // Filed under no month: nothing is offered until a date is typed.
    const mug = scan({ hint: null, kept: true, extracted: reading({ photoProblem: 'not_a_receipt', totalCents: null, date: null }), flags: [{ code: 'not_a_receipt', message: 'This doesn’t look like a receipt.' }] });
    const r = await render(mug);
    await act(async () => field(r, 'Date').props.onChangeText('2026-03-14'));
    await act(async () => field(r, 'Total paid').props.onChangeText('45.00'));
    const options = r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.options as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(['gas-1', '__new__']);
    // Most likely logged already: the person picks.
    expect(choice(r, 'This is')).toBe('');
    await act(async () => press(r, 'Confirm'));
    expect(mockFinance.store.confirmScan).not.toHaveBeenCalled();
  });
});

describe('a scan that couldn’t be read', () => {
  it('is confirmed onto the receipt logged for it, typed by hand, not added to the log again', async () => {
    const r = await render(scan({ status: 'failed', extracted: null, model: null, error: 'It couldn’t be read.' }));
    const options = r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.options as { value: string }[];
    expect(options.map((o) => o.value)).toEqual(['gas-1', '__new__']);
    await act(async () => field(r, 'Date').props.onChangeText('2026-03-14'));
    await act(async () => field(r, 'Total paid').props.onChangeText('45.00'));
    await act(async () => r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.onChange('gas-1'));
    await act(async () => r.root.findAll((n) => n.props.label === 'Confirm' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith('a'.repeat(64), 'gas-1', expect.objectContaining({ year: 2026, month: 3, categoryId: 'gas', cents: 4500 }));
  });
});

describe('a scan paired with a logged sale', () => {
  const options = (r: ReactTestRenderer) => (r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.options as { value: string }[]).map((o) => o.value);
  const press = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onPress === 'function')[0].props.onPress();

  it('turned into a refund, is offered the refund logged for it, never the sale', async () => {
    mockFinance.store.confirmScan.mockClear();
    // A return slip printing its amounts as positive, read as a purchase of $45.00.
    const logged: ReceiptLogEntry[] = [...entries, { id: 'back-1', year: 2026, month: 3, categoryId: 'gas', cents: -4500, createdAt: 0 }];
    const s = scan();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<ReviewPanel entries={logged} categories={categories} scans={[s]} pairing={pairScans(logged, [s])} focus={s.id} canScan />);
    });
    expect(choice(r, 'This is')).toBe('gas-1');
    await act(async () => r.root.findAll((n) => n.props.label === 'It’s a' && typeof n.props.onChange === 'function')[0].props.onChange('refund'));
    expect(options(r)).toEqual(['back-1', '__new__']);
    expect(choice(r, 'This is')).toBe('');
    // Picked before, the sale is refused.
    await act(async () => r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.onChange('gas-1'));
    await act(async () => press(r, 'Confirm'));
    expect(mockFinance.store.confirmScan).not.toHaveBeenCalled();
    await act(async () => r.root.findAll((n) => n.props.label === 'This is' && typeof n.props.onChange === 'function')[0].props.onChange('back-1'));
    await act(async () => press(r, 'Confirm'));
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(s.id, 'back-1', expect.objectContaining({ cents: -4500 }));
  });

  it('can’t be confirmed while it’s read again', async () => {
    mockFinance.store.confirmScan.mockClear();
    const r = await render(scan());
    await act(async () => r.update(panel(scan({ status: 'reading', claimedAt: Date.now() }))));
    const confirm = r.root.findAll((n) => n.props.label === 'Confirm' && typeof n.props.onPress === 'function')[0];
    expect(confirm.props.disabled).toBe(true);
    await act(async () => confirm.props.onPress());
    expect(mockFinance.store.confirmScan).not.toHaveBeenCalled();
  });

  it('stays in the form when a reading lands first in the queue', async () => {
    const two: ReceiptLogEntry[] = [...entries, { id: 'gas-2', year: 2026, month: 3, categoryId: 'gas', cents: 6000, createdAt: 0, note: 'Northway' }];
    const first = scan();
    const view = (scans: ReceiptScan[]) => <ReviewPanel entries={two} categories={categories} scans={scans} pairing={pairScans(two, scans)} focus={null} canScan />;
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view([first]));
    });
    await act(async () => field(r, 'Vendor').props.onChangeText('Northway Fuels #12'));
    // Read since, and a stronger pair (its note names the vendor): it sorts first.
    const second = scan({ id: 'b'.repeat(64), extracted: reading({ totalCents: 6000 }) });
    await act(async () => r.update(view([first, second])));
    expect(field(r, 'Vendor').props.value).toBe('Northway Fuels #12');
    expect(field(r, 'Total paid').props.value).toBe('45.00');
  });
});

describe('a receipt of several files', () => {
  it('shows the receipt a page became part of once its other page is read', async () => {
    mockFinance.store.confirmScan.mockClear();
    const view = (scans: ReceiptScan[]) => <ReviewPanel entries={entries} categories={categories} scans={scans} pairing={pairScans(entries, scans)} focus={null} canScan />;
    // Page 2, with the total, read first: shown on its own.
    const p2 = scan({ id: 'b'.repeat(64), extracted: reading({ documentType: 'invoice', documentNumber: 'INV-9', page: 2, pageCount: 2 }) });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view([p2]));
    });
    const p1 = scan({ id: 'c'.repeat(64), extracted: reading({ documentType: 'invoice', documentNumber: 'INV-9', page: 1, pageCount: 2, totalCents: null }) });
    await act(async () => r.update(view([p2, p1])));
    await act(async () => r.root.findAll((n) => n.props.label === 'Confirm' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(p1.id, 'gas-1', expect.objectContaining({ linkedScanIds: [p2.id] }));
  });

  it('stays on its other files when the one it opened on is deleted', async () => {
    mockFinance.store.confirmScan.mockClear();
    const p1 = scan({ id: 'c'.repeat(64), extracted: reading({ documentType: 'invoice', documentNumber: 'INV-9', page: 1, pageCount: 2, totalCents: null }) });
    const p2 = scan({ id: 'b'.repeat(64), extracted: reading({ documentType: 'invoice', documentNumber: 'INV-9', page: 2, pageCount: 2 }) });
    const view = (scans: ReceiptScan[]) => <ReviewPanel entries={entries} categories={categories} scans={scans} pairing={pairScans(entries, scans)} focus={p1.id} canScan />;
    // Another receipt, first in the queue.
    const blurry = scan({ id: 'd'.repeat(64), extracted: reading({ vendorName: 'Rona', totalCents: 999, photoProblem: 'blurry' }) });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view([p1, p2, blurry]));
    });
    mockAsk.mockResolvedValueOnce(true);
    await act(async () => r.root.findAll((n) => n.props.label === 'Delete scan' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.deleteScan).toHaveBeenCalledWith(p1.id);
    await act(async () => r.update(view([p2, blurry])));
    await act(async () => r.root.findAll((n) => n.props.label === 'Confirm' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(p2.id, 'gas-1', expect.anything());
  });
});

describe('a confirmed receipt sharing its card slip', () => {
  const year = new Date().getFullYear();
  const { confidence: _c, confidenceNote: _n, dateText: _d, time: _t, handwriting: _h, ...receipt } = reading({ date: `${year}-03-14` });
  const a = scan({ id: 'a'.repeat(64), review: 'confirmed', entryId: 'x' });
  const slip = scan({ id: 'e'.repeat(64), review: 'confirmed', entryId: 'x', extracted: reading({ documentType: 'payment_slip', totalCents: 9000 }) });
  // Paid for both by one slip; y's own file deleted since.
  const logged: ReceiptLogEntry[] = [
    { id: 'x', year, month: 3, categoryId: 'gas', cents: 4500, createdAt: 0, scanId: a.id, linkedScanIds: [slip.id], receipt },
    { id: 'y', year, month: 3, categoryId: 'gas', cents: 4500, createdAt: 1, scanId: null, linkedScanIds: [slip.id], receipt: { ...receipt, vendorName: 'Rona' } },
  ];

  it('opens from its ledger row as its own logged receipt', async () => {
    const onOpenScan = jest.fn();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<LedgerPanel entries={logged} categories={categories} scans={[a, slip]} pairing={pairScans(logged, [a, slip])} onOpenScan={onOpenScan} />);
    });
    await act(async () => r.root.findAll((n) => typeof n.props.accessibilityLabel === 'string' && n.props.accessibilityLabel.startsWith('Rona') && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(onOpenScan).toHaveBeenCalledWith(slip.id, 'y');
  });

  it('unpairs that one, not the other the slip is on', async () => {
    mockFinance.store.unconfirmScan.mockClear();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<ReviewPanel entries={logged} categories={categories} scans={[a, slip]} pairing={pairScans(logged, [a, slip])} focus={slip.id} focusEntry="y" canScan />);
    });
    expect(field(r, 'Vendor').props.value).toBe('Rona');
    await act(async () => r.root.findAll((n) => n.props.label === 'Unpair' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.unconfirmScan).toHaveBeenCalledWith(slip.id, 'y');
  });

  it('saves that one with the slip still only linked, so it stays on the other too', async () => {
    mockFinance.store.confirmScan.mockClear();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<ReviewPanel entries={logged} categories={categories} scans={[a, slip]} pairing={pairScans(logged, [a, slip])} focus={slip.id} focusEntry="y" canScan />);
    });
    await act(async () => field(r, 'Vendor').props.onChangeText('Rona #12'));
    await act(async () => r.root.findAll((n) => n.props.label === 'Save changes' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(null, 'y', expect.objectContaining({ scanId: null, linkedScanIds: [slip.id] }));
  });
});

describe('a scan not in the log', () => {
  const view = (logged: ReceiptLogEntry[], s: ReceiptScan, cats = categories) => <ReviewPanel entries={logged} categories={cats} scans={[s]} pairing={pairScans(logged, [s])} focus={s.id} canScan />;
  const press = (r: ReactTestRenderer, label: string) => r.root.findAll((n) => n.props.label === label && typeof n.props.onPress === 'function')[0].props.onPress();

  it('is added under the category picked, not the one it was uploaded with', async () => {
    mockFinance.store.confirmScan.mockClear();
    const s = scan({ hint: { year: 2026, month: 3, categoryId: 'gas' } });
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view([], s, [...categories, { id: 'meals', label: 'Meals', key: 'm' }]));
    });
    expect(choice(r, 'This is')).toBe('__new__');
    expect(choice(r, 'Category')).toBe('gas');
    await act(async () => r.root.findAll((n) => n.props.label === 'Category' && typeof n.props.onChange === 'function')[0].props.onChange('meals'));
    await act(async () => press(r, 'Confirm'));
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(s.id, null, expect.objectContaining({ categoryId: 'meals' }));
  });

  it('starts with nothing picked when its total is logged under another month', async () => {
    // Logged from the Log with the month on December; the receipt is from March.
    const logged: ReceiptLogEntry[] = [{ ...entries[0], month: 12 }];
    const s = scan();
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(view(logged, s));
    });
    expect(reviewQueue([s], pairScans(logged, [s])).map((q) => q.kind)).toEqual(['unmatched']);
    expect(choice(r, 'This is')).toBe('');
    // Logged at another total, it's a new one.
    const other: ReceiptLogEntry[] = [{ ...entries[0], month: 12, cents: 6000 }];
    await act(async () => r.update(view(other, s)));
    expect(choice(r, 'This is')).toBe('__new__');
  });

  it('lists another photo of a logged receipt, added to it in one tap', async () => {
    mockFinance.store.confirmScan.mockClear();
    const a = scan({ extracted: reading({ time: '08:14' }) });
    const b = scan({ id: 'b'.repeat(64), extracted: reading({ time: '08:14' }), createdAt: 2 });
    const logged: ReceiptLogEntry[] = [{ id: 'gas', year: 2026, month: 3, categoryId: 'vehicle', cents: 4500, createdAt: 0, scanId: a.id, receipt: fieldsOf(a.extracted) }];
    expect(reviewQueue([a, b], pairScans(logged, [a, b])).map((q) => [q.kind, q.scan.id])).toEqual([['photo', b.id]]);
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<ReviewPanel entries={logged} categories={categories} scans={[a, b]} pairing={pairScans(logged, [a, b])} focus={null} canScan />);
    });
    await act(async () => press(r, 'Add to that receipt'));
    expect(mockFinance.store.confirmScan).toHaveBeenCalledWith(a.id, 'gas', expect.objectContaining({ scanId: a.id, linkedScanIds: [b.id], cents: 4500 }));
  });
});

describe('the review queue', () => {
  const queue = (logged: ReceiptLogEntry[], s: ReceiptScan) => reviewQueue([s], pairScans(logged, [s])).map((q) => q.kind);
  const naming = (s: ReceiptScan): ReceiptLogEntry[] => [{ ...entries[0], scanId: s.id }];

  it('puts a scan confirmed by hand back when its receipt is deleted from the log', () => {
    // Typed by hand and confirmed onto gas-1, then gas-1 deleted: the scan still says confirmed.
    const failed = scan({ status: 'failed', extracted: null, model: null, review: 'confirmed', entryId: 'gas-1' });
    expect(queue(naming(failed), failed)).toEqual([]);
    expect(queue([], failed)).toEqual(['failed']);
    const unread = scan({ status: 'uploaded', extracted: null, model: null, review: 'confirmed', entryId: 'gas-1' });
    expect(queue(naming(unread), unread)).toEqual([]);
    expect(queue([], unread)).toEqual(['unread']);
  });

  it('takes a scan off as soon as the log names it, before its own review comes back', () => {
    const failed = scan({ status: 'failed', extracted: null, model: null });
    expect(queue(entries, failed)).toEqual(['failed']);
    expect(queue(naming(failed), failed)).toEqual([]);
  });

  it('puts a read scan back the same way', () => {
    const read = scan({ review: 'confirmed', entryId: 'gas-1' });
    expect(queue(naming(read), read)).toEqual([]);
    expect(queue(entries, read)).toEqual(['paired']);
    expect(queue([], read)).toEqual(['unmatched']);
  });

  it('leaves out a scan still being read', () => {
    expect(queue([], scan({ status: 'reading', extracted: null, claimedAt: Date.now() }))).toEqual([]);
  });
});

describe('a receipt in another currency', () => {
  it('shows its total in its own currency in the queue', async () => {
    const r = await render(scan({ extracted: reading({ currency: 'USD' }) }));
    const chip = r.root.findAll((n) => n.props.accessibilityRole === 'tab' && typeof n.props.accessibilityLabel === 'string')[0];
    expect(chip.props.accessibilityLabel).toContain('US$45.00');
  });

  it('shows its own amounts in its currency in the ledger, the log’s in CAD', async () => {
    const year = new Date().getFullYear();
    const { confidence: _c, confidenceNote: _n, dateText: _d, time: _t, handwriting: _h, ...receipt } = reading({ currency: 'USD', date: `${year}-03-14`, taxCents: 300 });
    const logged: ReceiptLogEntry[] = [{ id: 'gas-1', year, month: 3, categoryId: 'gas', cents: 6150, createdAt: 0, scanId: 'a'.repeat(64), receipt }];
    let r!: ReactTestRenderer;
    await act(async () => {
      r = mount(<LedgerPanel entries={logged} categories={categories} scans={[]} pairing={pairScans(logged, [])} onOpenScan={jest.fn()} />);
    });
    const row = r.root.findAll((n) => typeof n.props.accessibilityLabel === 'string' && n.props.accessibilityLabel.startsWith('Northway Fuels'))[0];
    expect(row.props.accessibilityLabel).toContain('US$45.00');
    const texts = r.root.findAll((n) => typeof n.props.children === 'string' || Array.isArray(n.props.children)).map((n) => [n.props.children].flat().join(''));
    expect(texts).toContain('US$45.00');
    expect(texts).toContain('GST/HST US$3.00');
    expect(texts).not.toContain('$45.00');
    expect(texts).toContain('$61.50');
  });
});
