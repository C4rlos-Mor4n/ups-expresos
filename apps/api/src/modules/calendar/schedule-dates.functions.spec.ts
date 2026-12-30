import { chunkRange, nextValidUntil, renewalYearEnd, shiftCivilDate } from './schedule-dates.functions';

const calendar = (id: string, validFrom: string, validUntil: string) => ({ id, validFrom, validUntil });

describe('schedule dates', () => {
  it('shifts civil dates across year ends and leap days', () => {
    expect(shiftCivilDate('2026-12-31', 1)).toBe('2027-01-01');
    expect(shiftCivilDate('2028-02-28', 1)).toBe('2028-02-29');
    expect(shiftCivilDate('2027-02-28', 1)).toBe('2027-03-01');
    expect(shiftCivilDate('2027-01-01', -1)).toBe('2026-12-31');
  });

  it('splits long ranges without gaps or overlaps', () => {
    expect(chunkRange('2026-12-31', '2027-03-01')).toEqual([
      ['2026-12-31', '2027-01-30'],
      ['2027-01-31', '2027-03-01'],
    ]);
  });

  it.each([
    ['2026-09-12', '2026-12-31'],
    ['2026-10-31', '2026-12-31'],
    ['2026-11-01', '2027-12-31'],
    ['2026-12-31', '2027-12-31'],
    ['2027-01-01', '2027-12-31'],
    ['2027-12-20', '2028-12-31'],
  ])('renews from %s to %s', (today, expected) => {
    expect(renewalYearEnd(today)).toBe(expected);
  });

  describe('nextValidUntil', () => {
    const current = calendar('a', '2026-09-01', '2026-12-31');

    it.each([
      ['far from the end', '2026-10-31', null],
      ['inside the margin', '2026-11-01', '2027-12-31'],
      ['on the last day', '2026-12-31', '2027-12-31'],
      ['the day after', '2027-01-01', '2027-12-31'],
      ['long expired', '2027-03-02', null],
    ])('%s', (_label, today, expected) => {
      expect(nextValidUntil(current, [current], today)).toBe(expected);
    });

    it('stops the day before a published successor', () => {
      expect(nextValidUntil(current, [current, calendar('b', '2027-02-01', '2027-06-30')], '2026-12-31')).toBe('2027-01-31');
    });

    it.each([
      ['starts right after', calendar('b', '2027-01-01', '2027-06-30'), '2026-12-31'],
      ['already overlaps', calendar('b', '2026-12-01', '2027-06-30'), '2026-12-31'],
      ['already started', calendar('b', '2027-01-05', '2027-06-30'), '2027-01-10'],
    ])('does not extend when the successor %s', (_label, successor, today) => {
      expect(nextValidUntil(current, [current, successor], today)).toBeNull();
    });
  });
});
