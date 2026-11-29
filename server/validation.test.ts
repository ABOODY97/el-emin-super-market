import test from 'node:test';
import assert from 'node:assert/strict';
import {
  normalizeArabic,
  escapeSqlLike,
  toMinorUnits,
  fromMinorUnits,
  validateDateOnly,
  validateOccurredAt,
  getLocalDateKey,
  addDebtSchema,
} from './validation.ts';

test('normalizeArabic unifies alef, ta marbuta, alif maqsura, and strips tashkeel', () => {
  assert.equal(normalizeArabic('أَحْمَد المُحَمَّد'), normalizeArabic('احمد المحمد'));
  assert.equal(normalizeArabic('إبراهيم'), normalizeArabic('ابراهيم'));
  assert.equal(normalizeArabic('آمنة'), normalizeArabic('امنه'));
  assert.equal(normalizeArabic('مصطفى'), normalizeArabic('مصطفي'));
  assert.equal(normalizeArabic('مـحـمـد   علـي'), normalizeArabic('محمد علي'));
});

test('escapeSqlLike neutralizes SQL LIKE wildcards and preserves SQLi payloads literally', () => {
  assert.equal(escapeSqlLike('100%_test\\x'), '100\\%\\_test\\\\x');
  assert.equal(escapeSqlLike("' OR 1=1--"), "' OR 1=1--");
});

test('toMinorUnits converts monetary values with zero floating point drift', () => {
  assert.equal(toMinorUnits('0.1'), 10);
  assert.equal(toMinorUnits('0.2'), 20);
  assert.equal(fromMinorUnits(toMinorUnits('0.1') + toMinorUnits('0.2')), 0.3);
  assert.equal(toMinorUnits('250.75'), 25075);
  assert.equal(toMinorUnits('١٥٠٫٥٠'), 15050);

  assert.throws(() => toMinorUnits(0));
  assert.throws(() => toMinorUnits(-50));
  assert.throws(() => toMinorUnits('12.345'));
  assert.throws(() => toMinorUnits('1e5'));
  assert.throws(() => toMinorUnits(99_999_999));
});

test('validateDateOnly accepts valid dates and rejects impossible calendar dates', () => {
  assert.equal(validateDateOnly('2026-11-29'), '2026-11-29');
  assert.equal(validateDateOnly('2024-02-29'), '2024-02-29'); // leap year
  assert.equal(validateDateOnly('2026-02-29'), null); // non-leap year
  assert.equal(validateDateOnly("2026-11-29' OR 1=1--"), null);
  assert.equal(validateDateOnly('29-11-2026'), null);
});

test('validateOccurredAt rejects future dates and converts valid timestamps to UTC ISO', () => {
  const fixedNow = Date.parse('2026-11-29T12:00:00.000Z');

  const pastRes = validateOccurredAt('2026-11-28T10:15:00+03:00', fixedNow);
  assert.equal(pastRes.ok, true);
  if (pastRes.ok) {
    assert.equal(pastRes.isoUtc, '2026-11-28T07:15:00.000Z');
  }

  const futureRes = validateOccurredAt('2026-11-29T12:30:00.000Z', fixedNow);
  assert.equal(futureRes.ok, false);

  const invalidRes = validateOccurredAt('not-a-date', fixedNow);
  assert.equal(invalidRes.ok, false);
});

test('getLocalDateKey converts UTC timestamps into Europe/Istanbul local day correctly', () => {
  // 2026-11-28T22:30:00Z is 2026-11-29 01:30 in Europe/Istanbul (UTC+3)
  assert.equal(getLocalDateKey('2026-11-28T22:30:00.000Z', 'Europe/Istanbul'), '2026-11-29');
  assert.equal(getLocalDateKey('2026-11-28T22:30:00.000Z', 'UTC'), '2026-11-28');
});

test('addDebtSchema enforces name length (2-60) and note length (<= 300)', () => {
  const ok = addDebtSchema.safeParse({
    customerName: 'أحمد علي',
    amount: 200,
    note: 'خبز وحليب',
  });
  assert.equal(ok.success, true);

  const tooShort = addDebtSchema.safeParse({
    customerName: 'أ',
    amount: 50,
  });
  assert.equal(tooShort.success, false);

  const tooLongNote = addDebtSchema.safeParse({
    customerName: 'أحمد علي',
    amount: 50,
    note: 'أ'.repeat(301),
  });
  assert.equal(tooLongNote.success, false);
});
