import { categoryOfName, dateOfFileName, dateOfFolder, hintFromPath } from '../scan/folders';

const categories = [
  { id: 'gas', label: 'Gas' },
  { id: 'food', label: 'Food' },
  { id: 'materials', label: 'Materials' },
  { id: 'personal', label: 'Personal' },
];

describe('hintFromPath', () => {
  test.each([
    ['2025/03 March/Gas/IMG_0001.jpg', { year: 2025, month: 3, categoryId: 'gas' }],
    ['2025/March/Food/lunch.jpg', { year: 2025, month: 3, categoryId: 'food' }],
    ['2025-03/Materials/lumber.pdf', { year: 2025, month: 3, categoryId: 'materials' }],
    ['Receipts 2025\\04 - April\\Gas\\scan.jpeg', { year: 2025, month: 4, categoryId: 'gas' }],
    ['2025/12/Personal/a.png', { year: 2025, month: 12, categoryId: 'personal' }],
    ['03-2025/gas/a.jpg', { year: 2025, month: 3, categoryId: 'gas' }],
    ['2025/Sept/materials/a.jpg', { year: 2025, month: 9, categoryId: 'materials' }],
  ])('%s', (path, hint) => {
    expect(hintFromPath(path, categories)).toEqual(hint);
  });

  it('takes the category from the file’s name when no folder gives one', () => {
    expect(hintFromPath('2025/03/Gas - Northway.jpg', categories)).toEqual({ year: 2025, month: 3, categoryId: 'gas' });
  });

  it('takes the month from a date in the file’s name when no folder gives one', () => {
    expect(hintFromPath('2025/Gas/IMG_20250314_101500.jpg', categories)).toEqual({ year: 2025, month: 3, categoryId: 'gas' });
    expect(hintFromPath('Gas/2025-03-14 northway.pdf', categories)).toEqual({ year: 2025, month: 3, categoryId: 'gas' });
  });

  it('prefers the folder’s month to a date in the name', () => {
    expect(hintFromPath('2025/04 April/Gas/IMG_20250331.jpg', categories)).toMatchObject({ month: 4 });
  });

  it('maps other names to categories through aliases', () => {
    expect(hintFromPath('2025/03/Fuel/a.jpg', categories, { fuel: 'gas', meals: 'food' })).toMatchObject({ categoryId: 'gas' });
  });

  it('leaves what it can’t tell as null', () => {
    expect(hintFromPath('misc/a.jpg', categories)).toEqual({ year: null, month: null, categoryId: null });
  });
});

describe('dateOfFolder', () => {
  it('reads the year and month a folder is named for', () => {
    expect(dateOfFolder('2025-03')).toEqual({ year: 2025, month: 3 });
    expect(dateOfFolder('2025_11 receipts')).toEqual({ year: 2025, month: 11 });
    expect(dateOfFolder('March 2025')).toEqual({ year: 2025, month: 3 });
    expect(dateOfFolder('03 March')).toEqual({ year: null, month: 3 });
    expect(dateOfFolder('2025')).toEqual({ year: 2025, month: null });
    expect(dateOfFolder('Materials')).toEqual({ year: null, month: null });
  });

  it('doesn’t take an invalid month, or a word that only starts like one', () => {
    expect(dateOfFolder('2025-13')).toEqual({ year: 2025, month: null });
    expect(dateOfFolder('Marketing')).toEqual({ year: null, month: null });
  });
});

describe('dateOfFileName', () => {
  it('reads the dates phones and scanners put in names', () => {
    expect(dateOfFileName('IMG_20250314_101500')).toEqual({ year: 2025, month: 3 });
    expect(dateOfFileName('Scan 2025-03-14')).toEqual({ year: 2025, month: 3 });
    expect(dateOfFileName('IMG_0001')).toBeNull();
  });
});

describe('categoryOfName', () => {
  it('matches a label or ID, ignoring case and punctuation', () => {
    expect(categoryOfName('GAS', categories)).toBe('gas');
    expect(categoryOfName('materials-2025', categories)).toBe('materials');
  });

  it('gives none when two categories are named', () => {
    expect(categoryOfName('gas and food', categories)).toBeNull();
  });
});
