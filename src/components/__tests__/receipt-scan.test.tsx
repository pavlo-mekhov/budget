import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import type { ReceiptLogCategory, ReceiptLogEntry } from '@/lib/receipt-log';
import { pairScans, type ReceiptScan, type ScanReading } from '@/lib/receipt-scan';

import { LedgerPanel, ReviewPanel } from '../receipt-scan';

const mockFinance = { store: { scanUrl: () => Promise.resolve(null), scanReceipts: jest.fn() }, businesses: [] };
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance }));
jest.mock('../receipt', () => ({ PICK_TYPES: [], prepare: jest.fn() }));
jest.mock('../save-csv', () => ({ saveCsv: jest.fn() }));
// Deleting a scan asks first, in a sheet: nothing here deletes.
jest.mock('../confirm', () => ({ useConfirm: () => [null, jest.fn()] }));
jest.mock('@/global.css', () => ({}));

const reading = (over: Partial<ScanReading> = {}): ScanReading => ({
  kind: 'purchase',
  date: '2026-03-14',
  dateText: null,
  vendorName: 'Northway Fuels',
  vendorAddress: null,
  description: null,
  subtotalCents: null,
  taxCents: null,
  otherTaxCents: null,
  tipCents: null,
  totalCents: 4500,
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

async function render(s: ReceiptScan) {
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(panel(s));
  });
  return r;
}

describe('reviewing a scan that is read again', () => {
  it('shows a stuck scan’s first reading, paired with the logged receipt, once it is read', async () => {
    const r = await render(scan({ status: 'uploaded', extracted: null, model: null }));
    expect(field(r, 'Total').props.value).toBe('');
    expect(choice(r, 'This is')).toBe('__new__');
    await act(async () => r.update(panel(scan())));
    expect(field(r, 'Total').props.value).toBe('45.00');
    expect(choice(r, 'This is')).toBe('gas-1');
  });

  it('shows Sonnet’s reading in place of Haiku’s', async () => {
    const r = await render(scan({ extracted: reading({ totalCents: 5400 }) }));
    expect(field(r, 'Total').props.value).toBe('54.00');
    await act(async () => r.update(panel(scan({ model: 'claude-sonnet-5-5' }))));
    expect(field(r, 'Total').props.value).toBe('45.00');
  });

  it('keeps what’s typed when the same reading arrives again', async () => {
    const r = await render(scan());
    await act(async () => field(r, 'Vendor').props.onChangeText('Northway Fuels #12'));
    await act(async () => r.update(panel(scan({ rotation: 90, extracted: reading() }))));
    expect(field(r, 'Vendor').props.value).toBe('Northway Fuels #12');
  });

  it('keeps a confirmed scan’s form on what was confirmed', async () => {
    const confirmed = scan({ review: 'confirmed', entryId: 'gas-1' });
    const { confidence: _c, confidenceNote: _n, dateText: _d, handwriting: _h, ...receipt } = reading();
    const logged = [{ ...entries[0], scanId: confirmed.id, receipt }];
    const view = (s: ReceiptScan) => <ReviewPanel entries={logged} categories={categories} scans={[s]} pairing={pairScans(logged, [s])} focus={s.id} canScan />;
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(view(confirmed));
    });
    await act(async () => field(r, 'Vendor').props.onChangeText('Northway Fuels #12'));
    await act(async () => r.update(view({ ...confirmed, model: 'claude-sonnet-5-5', extracted: reading({ totalCents: 5400 }) })));
    expect(field(r, 'Vendor').props.value).toBe('Northway Fuels #12');
    expect(field(r, 'Total').props.value).toBe('45.00');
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
    const { confidence: _c, confidenceNote: _n, dateText: _d, handwriting: _h, ...receipt } = reading({ currency: 'USD', date: `${year}-03-14`, taxCents: 300 });
    const logged: ReceiptLogEntry[] = [{ id: 'gas-1', year, month: 3, categoryId: 'gas', cents: 6150, createdAt: 0, scanId: 'a'.repeat(64), receipt }];
    let r!: ReactTestRenderer;
    await act(async () => {
      r = create(<LedgerPanel entries={logged} categories={categories} scans={[]} pairing={pairScans(logged, [])} onOpenScan={jest.fn()} />);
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
