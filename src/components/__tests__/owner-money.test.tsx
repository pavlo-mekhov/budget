import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { Text, TextInput } from 'react-native';

import type { OwnerMoney, SafeToTakeOut } from '@/lib/owner-money';
import type { BusinessAccess } from '@/lib/types';

import { OwnerMoneyCard } from '../owner-money';

jest.mock('@/global.css', () => ({}));

const business: BusinessAccess = { id: 'acme', name: 'Acme', role: 'owner', ownerUid: 'u1', ownerName: 'Pat', hst: null, shared: false };
const allTime: OwnerMoney = {
  putInCents: 2600000,
  takenOutCents: 3000000,
  netCents: -400000,
  before: { putInCents: 2000000, takenOutCents: 0 },
  rows: { contributionsCents: 600000, drawsCents: 3000000, paidPersonallyCents: 0, receivedPersonallyCents: 0, otherCurrencies: [] },
};
const safe: SafeToTakeOut = {
  cashCents: 300000,
  byBusiness: [{ businessId: 'acme', cents: 300000 }],
  hstCents: 200000,
  incomeTaxCents: 250000,
  savedCents: 0,
  availableCents: 0,
  shortCents: 150000,
  otherCurrencies: [],
};

/** Everything the card says, as one string. */
const text = (r: ReactTestRenderer) =>
  r.root
    .findAllByType(Text)
    .map((n) => [n.props.children].flat(Infinity).join(''))
    .join(' | ');

function render(props: Partial<Parameters<typeof OwnerMoneyCard>[0]> = {}) {
  let r!: ReactTestRenderer;
  act(() => {
    r = create(
      <OwnerMoneyCard
        business={business}
        year="2026"
        yearTotals={{ contributionsCents: 100000, drawsCents: 750000, paidPersonallyCents: 0, receivedPersonallyCents: 0 }}
        allTime={allTime}
        safe={safe}
        several={false}
        businessName={() => 'Acme'}
        savingsName={null}
        registered
        {...props}
      />
    );
  });
  return r;
}

describe('OwnerMoneyCard', () => {
  it('shows the year and all time, says profit taken out adds no tax, and shows $0 with the shortfall', () => {
    const shown = text(render());
    expect(shown).toContain('$26,000.00');
    expect(shown).toContain('-$4,000.00');
    expect(shown).toContain('adds no tax');
    expect(shown).toContain('includes $20,000.00 put in and $0.00 taken out before you started using the app');
    expect(shown).toContain('Safe to take out now');
    expect(shown).toContain('Short by $1,500.00');
    expect(shown).toContain('GST/HST not yet due');
  });

  it('shows a bookkeeper or accountant the owner’s money, without what’s safe to take out or a way to change it', () => {
    const r = render({ business: { ...business, role: 'viewer', shared: true }, safe: undefined, onSaveBefore: undefined });
    const shown = text(r);
    expect(shown).toContain('Pat’s money in the business');
    expect(shown).toContain('Pat has taken out');
    expect(shown).not.toContain('Safe to take out');
    expect(r.root.findAll((n) => n.props.label === 'Change')).toHaveLength(0);
  });

  it('lets the owner save what they put in and took out before the app, in cents', async () => {
    const onSaveBefore = jest.fn(() => Promise.resolve());
    const r = render({ onSaveBefore });
    act(() => r.root.findAll((n) => n.props.label === 'Change' && typeof n.props.onPress === 'function')[0].props.onPress());
    const [putIn, takenOut] = r.root.findAllByType(TextInput);
    act(() => putIn.props.onChangeText('12,500.50'));
    act(() => takenOut.props.onChangeText(''));
    await act(async () => r.root.findAll((n) => n.props.label === 'Save' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(onSaveBefore).toHaveBeenCalledWith({ putInBeforeCents: 1250050, takenOutBeforeCents: 0 });
  });

  it('refuses an amount that isn’t a number, and saves nothing', async () => {
    const onSaveBefore = jest.fn(() => Promise.resolve());
    const r = render({ onSaveBefore });
    act(() => r.root.findAll((n) => n.props.label === 'Change' && typeof n.props.onPress === 'function')[0].props.onPress());
    act(() => r.root.findAllByType(TextInput)[0].props.onChangeText('lots'));
    await act(async () => r.root.findAll((n) => n.props.label === 'Save' && typeof n.props.onPress === 'function')[0].props.onPress());
    expect(onSaveBefore).not.toHaveBeenCalled();
    expect(text(r)).toContain('Type each amount as a number');
  });
});
