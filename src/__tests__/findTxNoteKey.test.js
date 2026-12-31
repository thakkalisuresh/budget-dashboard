import { describe, it, expect } from 'vitest';
import { txNoteKey } from '../transactionNotes.js';
import { findTxNoteKey } from '../findTxNoteKey.js';

const key = (category) => txNoteKey('s', category, 'Power Co', 50);
const find = (notes, category = 'Utilities') => findTxNoteKey(notes, 's', category, 'Power Co', 50);

describe('findTxNoteKey', () => {
  it('finds a note saved under the other name for the tab, either way round', () => {
    expect(find({ [key('Utilties')]: { note: 'hi', tags: [] } })).toBe(key('Utilties'));
    expect(find({ [key('Utilities')]: { note: '', tags: ['bill'] } }, 'Utilties')).toBe(key('Utilities'));
  });

  it('prefers its own name, and uses it for a new note', () => {
    expect(find({ [key('Utilities')]: { note: 'a' }, [key('Utilties')]: { note: 'b' } })).toBe(key('Utilities'));
    expect(find({})).toBe(key('Utilities'));
  });

  it('passes over a cleared note', () => {
    expect(find({ [key('Utilities')]: { note: '', tags: [] }, [key('Utilties')]: { note: 'b' } })).toBe(key('Utilties'));
  });

  it('never finds another category’s note', () => {
    expect(find({ [key('Grocery')]: { note: 'x' } })).toBe(key('Utilities'));
    expect(find({ [key('Grocery')]: { note: 'x' } }, 'Unknown')).toBe(key('Unknown'));
  });
});
