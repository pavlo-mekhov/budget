import { act, create, type ReactTestRenderer } from 'react-test-renderer';

import { defaultCategories } from '@/lib/defaults';
import type { Assignment } from '@/lib/projects';
import type { Category } from '@/lib/types';

import { AssignmentFields } from '../projects';

const categories = defaultCategories();
const mockFinance = {
  // The user's only business is gone: none left to pick.
  businesses: [] as { id: string; name: string }[],
  categoriesById: new Map(categories.map((c) => [c.id, c])),
  categoriesOf: (_id: string | null): Category[] => categories,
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

  it('drops a category of one business on moving to another, which hasn’t it', () => {
    // Studio has a category of its own; Consulting doesn't.
    const lumber: Category = { id: 'lumber', name: 'Lumber', group: 'business', monthlyLimitCents: null, order: 0 };
    const meals: Category = { id: 'meals', name: 'Meals', group: 'business', monthlyLimitCents: null, order: 1 };
    const saved = { ...mockFinance };
    Object.assign(mockFinance, {
      businesses: [
        { id: 'studio', name: 'Studio' },
        { id: 'consulting', name: 'Consulting' },
      ],
      categoriesById: new Map([...categories, lumber, meals].map((c) => [c.id, c])),
      categoriesOf: (id: string | null) => (id === 'studio' ? [...categories, lumber, meals] : id === 'consulting' ? [...categories, meals] : categories),
    });
    try {
      const pick = (value: Assignment, businessId: string) => {
        const onChange = jest.fn();
        let r!: ReactTestRenderer;
        act(() => {
          r = create(<AssignmentFields value={value} onChange={onChange} />);
        });
        const group = r.root.findAll((n) => n.props.label === 'Business' && Array.isArray(n.props.options))[0];
        act(() => group.props.onChange(businessId));
        return onChange.mock.calls[0][0];
      };
      expect(pick({ businessId: 'studio', categoryId: 'lumber' }, 'consulting')).toEqual({ businessId: 'consulting', categoryId: null });
      // One both have stays.
      expect(pick({ businessId: 'studio', categoryId: 'meals' }, 'consulting')).toEqual({ businessId: 'consulting', categoryId: 'meals' });
    } finally {
      Object.assign(mockFinance, saved);
    }
  });
});
