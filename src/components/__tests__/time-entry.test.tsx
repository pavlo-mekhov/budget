import { act, create, type ReactTestRenderer } from 'react-test-renderer';
import { TextInput } from 'react-native';

import { defaultCategories } from '@/lib/defaults';
import type { Project, TimeEntry } from '@/lib/projects';

import { TimeEntrySheet } from '../projects';

const mockWrite = jest.fn();
const categories = defaultCategories();
const mockFinance = {
  store: { writeProjectDocs: mockWrite },
  businesses: [],
  categoriesById: new Map(categories.map((c) => [c.id, c])),
  categoriesOf: () => categories,
};
jest.mock('@/data/finance', () => ({ useFinance: () => mockFinance }));
jest.mock('../undo-toast', () => ({ useUndo: () => jest.fn(), useUndoShowing: () => false }));
// The sheet is a Modal: only its contents and footer matter here.
jest.mock('../ui', () => {
  const actual = jest.requireActual('../ui');
  const { createElement, Fragment } = jest.requireActual('react');
  return { ...actual, Sheet: ({ children, footer }: { children: unknown; footer: unknown }) => createElement(Fragment, null, children, footer) };
});
jest.mock('@/global.css', () => ({}));

const project: Project = { id: 'p1', name: 'Kitchen', businessId: null, categoryId: null, hourlyRateCents: null, archived: false, createdAt: 0 };
const at = (d: number, h: number, m: number, s = 0) => new Date(2025, 10, d, h, m, s).getTime();

/** Opens the entry, changes only its note, saves, and returns what was written. */
async function saveWithNote(entry: TimeEntry) {
  mockWrite.mockReset().mockResolvedValue(undefined);
  let r!: ReactTestRenderer;
  await act(async () => {
    r = create(<TimeEntrySheet visible entry={entry} project={project} onClose={jest.fn()} />);
  });
  const note = r.root.findAllByType(TextInput).find((n) => n.props.placeholder === 'Optional')!;
  await act(async () => note.props.onChangeText('Wrong project'));
  const save = r.root.findAll((n) => n.props.label === 'Save' && typeof n.props.onPress === 'function')[0].props.onPress as () => Promise<void>;
  await act(() => save());
  return mockWrite.mock.calls[0]?.[0][0].put;
}

describe('editing a time entry', () => {
  it('keeps the times of one clocked out in the minute it started', async () => {
    const entry: TimeEntry = { id: 't1', projectId: 'p1', start: at(20, 9, 5, 10), end: at(20, 9, 5, 50), note: '', assign: null, createdAt: 0 };
    expect(await saveWithNote(entry)).toMatchObject({ start: entry.start, end: entry.end, note: 'Wrong project' });
  });

  it('keeps the times of a clock left running over the weekend', async () => {
    const entry: TimeEntry = { id: 't2', projectId: 'p1', start: at(20, 17, 0), end: at(23, 9, 0, 30), note: '', assign: null, createdAt: 0 };
    expect(await saveWithNote(entry)).toMatchObject({ start: entry.start, end: entry.end });
  });

  it('keeps a running clock’s start to the second', async () => {
    const entry: TimeEntry = { id: 't3', projectId: 'p1', start: at(20, 9, 5, 10), end: null, note: '', assign: null, createdAt: 0 };
    expect(await saveWithNote(entry)).toMatchObject({ start: entry.start, end: null });
  });
});
