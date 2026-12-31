import { describe, it, expect } from 'vitest';
import { sortMonthsNewestFirst, pickMonth, monthForDate, saveMonthNote } from '../monthList.js';

const m = (name) => ({ name, sheetId: `id-${name}` });
const MONTHS = [m('December 2026'), m('November 2026'), m('January 2026')];

describe('sortMonthsNewestFirst', () => {
  it('orders by calendar date, not name or insertion order', () => {
    const shuffled = [m('January 2026'), m('December 2026'), m('January 2027'), m('April 2026')];
    expect(sortMonthsNewestFirst(shuffled).map(x => x.name))
      .toEqual(['January 2027', 'December 2026', 'April 2026', 'January 2026']);
  });

  it('puts unreadable names last', () => {
    expect(sortMonthsNewestFirst([m('Scratch'), m('April 2026')])[0].name).toBe('April 2026');
  });
});

describe('pickMonth', () => {
  it('opens the current month when it exists', () => {
    expect(pickMonth({ months: MONTHS, currentLabel: 'november 2026' })).toBe('id-November 2026');
  });

  it('opens the NEWEST month, not the oldest, when the current one is missing', () => {
    expect(pickMonth({ months: MONTHS, currentLabel: 'January 2027' })).toBe('id-December 2026');
  });

  it('keeps a month the user chose when the list reloads', () => {
    expect(pickMonth({
      months: MONTHS, currentLabel: 'December 2026', selectedId: 'id-January 2026', userPicked: true,
    })).toBe('id-January 2026');
  });

  it('re-picks when the chosen month has been removed', () => {
    expect(pickMonth({
      months: MONTHS, currentLabel: 'December 2026', selectedId: 'gone', userPicked: true,
    })).toBe('id-December 2026');
  });

  it('does not treat the env fallback sheet as a choice', () => {
    expect(pickMonth({
      months: MONTHS, currentLabel: 'December 2026', selectedId: 'id-January 2026', userPicked: false,
    })).toBe('id-December 2026');
  });
});

describe('monthForDate', () => {
  const open = m('December 2026');

  it('finds the sheet for the purchase month', () => {
    expect(monthForDate(MONTHS, '2026-11-30', open)).toEqual(m('November 2026'));
  });

  it('falls back to the open month when that month has no sheet', () => {
    expect(monthForDate(MONTHS, '2026-06-02', open)).toBe(open);
  });

  it('falls back to the open month without a usable date', () => {
    expect(monthForDate(MONTHS, null, open)).toBe(open);
    expect(monthForDate(MONTHS, 'garbage', open)).toBe(open);
  });
});

describe('saveMonthNote', () => {
  const open = m('December 2026');

  it('says nothing for a purchase from the open month, or one without a date', () => {
    expect(saveMonthNote(MONTHS, '2026-12-05', open)).toBe('');
    expect(saveMonthNote([], '2026-12-05', open)).toBe('');
    expect(saveMonthNote(MONTHS, null, open)).toBe('');
  });

  it('names the other month it will be saved to', () => {
    expect(saveMonthNote(MONTHS, '2026-11-30', open)).toBe('Will be saved to November 2026');
  });

  it('says so when that month has no sheet', () => {
    expect(saveMonthNote(MONTHS, '2026-06-02', open))
      .toBe('No sheet for June 2026, so this will be saved to December 2026');
  });
});
