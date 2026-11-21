import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { defaultCategories } from '@/lib/defaults';
import type { Assignment } from '@/lib/projects';

import { AssignmentFields } from '../projects';

const categories = defaultCategories();
const mockFinance = {
  // The user's only business is gone: none left to pick.
  businesses: [],
  categoriesById: new Map(categories.map((c) => [c.id, c])),
  categoriesOf: () => categories,
};
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance }));
jest.mock('@/global.css', () => ({}));

describe('AssignmentFields', () => {
  it('offers "No business" on a removed business, even with no businesses left', () => {
    const onChange = jest.fn();
    const value: Assignment = { businessId: 'studio', categoryId: null };
    let r!: ReactTestRenderer;
    act(() => {
      r = create(<AssignmentFields value={value} onChange={onChange} />);
    });
    const group = r.root.findAll((n) => n.props.label === 'Business' && Array.isArray(n.props.options))[0];
    expect(group?.props.options.map((o: { label: string }) => o.label)).toEqual(['No business', 'Removed business']);
    act(() => group.props.onChange(''));
    expect(onChange).toHaveBeenCalledWith({ businessId: null, categoryId: null });
  });

  it('shows no business row for someone with no businesses', () => {
    let r!: ReactTestRenderer;
    act(() => {
      r = create(<AssignmentFields value={{ businessId: null, categoryId: null }} onChange={jest.fn()} />);
    });
    expect(r.root.findAll((n) => n.props.label === 'Business')).toHaveLength(0);
  });
});
