import { describe, it, expect } from 'vitest';
import { isCardIssuer, storeFromNotification, isStoreMissing } from '../../functions/lib/_store-name.mjs';

describe('isCardIssuer', () => {
  it.each([
    ['American Express', ''], ['AMEX', ''], ['Capital One', ''],
    ['Quicksilver Credit Card', 'Quicksilver Credit Card…1234'],
  ])('%j with title %j is the issuer', (n, t) => expect(isCardIssuer(n, t)).toBe(true));
  it.each(['American Express Travel', 'Capital One Cafe', 'Corner Market', 'Bilt', 'Apple', '', null])('%j is not', (n) =>
    expect(isCardIssuer(n, 'American Express')).toBe(false));
});

describe('storeFromNotification', () => {
  const T = 'American Express';
  it.each([
    [`${T}\nCorner Market, Portland, OR\n$23.45`, 'Corner Market'],
    [`${T}\n\nCorner Market, Portland, OR\n$23.45`, 'Corner Market'],
    [`${T}\nCorner Market, Portland, OR $23.45`, 'Corner Market'],
    [`${T} Corner Market, Portland, OR $23.45`, 'Corner Market'],
    [`${T}\nMcdonalds\n$1,204.10`, 'Mcdonalds'],
    [`${T}\nXt Network Sas\n€16.00`, 'Xt Network Sas'],
  ])('%j → %j', (text, store) => expect(storeFromNotification(text, T)).toBe(store));
  it.each([
    `${T}\n$23.45`, `${T}\n\n$23.45`, `${T}\n${T}\n$23.45`, '',
    `${T}\nYour purchase at Corner Market was approved.`, `${T}\nOne\nTwo\n$3.00`,
  ])('%j names no single store', (text) => expect(storeFromNotification(text, T)).toBeNull());
});

it('isStoreMissing also covers charges parked before the fix', () => {
  expect(isStoreMissing({ vendor: 'American Express' })).toBe(true);
  expect(isStoreMissing({ vendor: 'Unknown store' })).toBe(true);
  expect(isStoreMissing({ vendor: 'Corner Market' })).toBe(false);
});
