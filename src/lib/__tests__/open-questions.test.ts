import { OPEN_QUESTION_GROUPS, OPEN_QUESTIONS } from '../open-questions';

describe('OPEN_QUESTIONS', () => {
  it('has unique ids, each in a known group, with a title and a detail', () => {
    const ids = OPEN_QUESTIONS.map((q) => q.id);
    expect(new Set(ids).size).toBe(ids.length);
    const groups = new Set(OPEN_QUESTION_GROUPS.map((g) => g.id));
    for (const q of OPEN_QUESTIONS) {
      expect(groups.has(q.group)).toBe(true);
      expect(q.title.trim()).not.toBe('');
      expect(q.detail.trim()).not.toBe('');
    }
  });

  it('lists each group once', () => {
    const ids = OPEN_QUESTION_GROUPS.map((g) => g.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
});
