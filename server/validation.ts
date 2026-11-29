import { z } from 'zod';

export const MAX_AMOUNT = 10_000_000; // 10 million currency units ceiling
export const DEFAULT_TIMEZONE = 'Europe/Istanbul';
export const DEFAULT_CURRENCY = 'TRY';
export const DEFAULT_OVERDUE_DAYS = 30;
export const UNDO_WINDOW_MS = 10 * 60 * 1000; // 10 minutes
export const FUTURE_SKEW_TOLERANCE_MS = 2 * 60 * 1000; // 2 minutes clock skew

export const SUPPORTED_CURRENCIES = {
  TRY: { code: 'TRY', symbol: '₺', nameAr: 'ليرة تركية' },
  USD: { code: 'USD', symbol: '$', nameAr: 'دولار أمريكي' },
  SAR: { code: 'SAR', symbol: 'ر.س', nameAr: 'ريال سعودي' },
  JOD: { code: 'JOD', symbol: 'د.أ', nameAr: 'دينار أردني' },
  IQD: { code: 'IQD', symbol: 'د.ع', nameAr: 'دينار عراقي' },
  EGP: { code: 'EGP', symbol: 'ج.م', nameAr: 'جنيه مصري' },
  EUR: { code: 'EUR', symbol: '€', nameAr: 'يورو' },
} as const;

export type CurrencyCode = keyof typeof SUPPORTED_CURRENCIES;

export const SUPPORTED_TIMEZONES = [
  'Europe/Istanbul',
  'Asia/Riyadh',
  'Asia/Amman',
  'Asia/Baghdad',
  'Africa/Cairo',
  'Asia/Dubai',
  'Asia/Damascus',
  'Asia/Beirut',
  'UTC',
] as const;

/**
 * Strips dangerous ASCII control characters and normalizes spaces without mangling legitimate Arabic text.
 */
export function sanitizeText(raw: string): string {
  return raw
    .replace(/\u0000/g, '')
    .replace(/[\x01-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Normalizes Arabic text for accent/variant-insensitive search & deduplication:
 * - Removes Tashkeel (diacritics) and Tatweel
 * - Unifies Alef variants (أ / إ / آ / ٱ -> ا)
 * - Unifies Ta Marbuta (ة -> ه)
 * - Unifies Alef Maqsura (ى -> ي)
 * - Unifies Hamza on Waw/Ya (ؤ -> و, ئ -> ي)
 */
export function normalizeArabic(input: string): string {
  return sanitizeText(input)
    .normalize('NFKC')
    .replace(/[\u064B-\u065F\u0670\u06D6-\u06ED]/g, '')
    .replace(/\u0640/g, '')
    .replace(/[أإآٱ]/g, 'ا')
    .replace(/ة/g, 'ه')
    .replace(/ى/g, 'ي')
    .replace(/ؤ/g, 'و')
    .replace(/ئ/g, 'ي')
    .toLowerCase();
}

/**
 * Converts Arabic-Indic or Extended Arabic-Indic numerals to ASCII digits for safe numeric parsing.
 */
export function normalizeDigits(input: string): string {
  return input
    .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
    .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[٫,]/g, '.');
}

/**
 * Escapes SQL LIKE metacharacters (\, %, _) for safe use with `LIKE ? ESCAPE '\'`.
 */
export function escapeSqlLike(term: string): string {
  return term.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

/**
 * Converts a monetary amount into exact integer minor units (e.g., 12.50 -> 1250).
 * Prevents IEEE-754 floating point drift in financial balances.
 */
export function toMinorUnits(rawAmount: number | string): number {
  const str = typeof rawAmount === 'number'
    ? String(rawAmount)
    : normalizeDigits(String(rawAmount).trim());

  if (!/^\d+(?:\.\d{1,2})?$/.test(str)) {
    throw new Error('المبلغ يجب أن يكون رقمًا موجبًا بصيغة صحيحة (بحد أقصى خانتين عشريتين)');
  }

  const [wholePart, fracPart = ''] = str.split('.');
  const paddedFrac = (fracPart + '00').slice(0, 2);
  const whole = Number.parseInt(wholePart, 10);
  const frac = Number.parseInt(paddedFrac, 10);
  const minor = whole * 100 + frac;

  if (!Number.isSafeInteger(minor) || minor <= 0) {
    throw new Error('المبلغ يجب أن يكون أكبر من صفر');
  }
  if (minor > MAX_AMOUNT * 100) {
    throw new Error(`المبلغ يتجاوز الحد الأقصى المسموح به (${MAX_AMOUNT.toLocaleString('en-US')})`);
  }
  return minor;
}

export function fromMinorUnits(minor: number): number {
  return Math.round(minor) / 100;
}

/**
 * Validates a YYYY-MM-DD date strictly (including real calendar bounds like rejecting 2026-02-30).
 */
export function validateDateOnly(value: string): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(trimmed);
  if (!match) return null;

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (year < 2000 || year > 2100 || month < 1 || month > 12 || day < 1 || day > 31) {
    return null;
  }

  const date = new Date(Date.UTC(year, month - 1, day));
  if (
    date.getUTCFullYear() !== year ||
    date.getUTCMonth() + 1 !== month ||
    date.getUTCDate() !== day
  ) {
    return null;
  }
  return trimmed;
}

/**
 * Validates an IANA timezone string safely.
 */
export function validateTimezone(tz?: string): string {
  if (!tz || typeof tz !== 'string') return DEFAULT_TIMEZONE;
  const trimmed = tz.trim();
  if (trimmed.length > 64 || !/^[A-Za-z0-9_\/+-]+$/.test(trimmed)) {
    return DEFAULT_TIMEZONE;
  }
  try {
    new Intl.DateTimeFormat('en-CA', { timeZone: trimmed }).format(new Date());
    return trimmed;
  } catch {
    return DEFAULT_TIMEZONE;
  }
}

/**
 * Validates an ISO 8601 timestamp (UTC or offset) and rejects future timestamps.
 */
export function validateOccurredAt(
  isoInput: string | undefined,
  nowMs: number = Date.now()
): { ok: true; isoUtc: string } | { ok: false; error: string } {
  if (!isoInput || isoInput.trim() === '') {
    return { ok: true, isoUtc: new Date(nowMs).toISOString() };
  }

  const trimmed = isoInput.trim();
  const isoPattern =
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
  if (!isoPattern.test(trimmed)) {
    return { ok: false, error: 'صيغة التاريخ والوقت غير صالحة (يجب أن تكون بصيغة ISO 8601)' };
  }

  const datePart = trimmed.slice(0, 10);
  if (!validateDateOnly(datePart)) {
    return { ok: false, error: 'التاريخ المُدخل غير موجود في التقويم' };
  }

  const parsedMs = Date.parse(trimmed);
  if (Number.isNaN(parsedMs)) {
    return { ok: false, error: 'تعذر قراءة التاريخ والوقت المُدخلين' };
  }

  const minMs = Date.UTC(2000, 0, 1);
  if (parsedMs < minMs) {
    return { ok: false, error: 'التاريخ قديم جدًا (قبل عام 2000)' };
  }

  if (parsedMs > nowMs + FUTURE_SKEW_TOLERANCE_MS) {
    return { ok: false, error: 'لا يُسمح بإدخال تاريخ أو وقت في المستقبل' };
  }

  return { ok: true, isoUtc: new Date(parsedMs).toISOString() };
}

/**
 * Converts a UTC ISO timestamp to YYYY-MM-DD in the given timezone.
 */
export function getLocalDateKey(isoUtc: string, timeZone: string = DEFAULT_TIMEZONE): string {
  const safeTz = validateTimezone(timeZone);
  const date = new Date(isoUtc);
  const parts = new Intl.DateTimeFormat('en-CA', {
    timeZone: safeTz,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
  }).formatToParts(date);
  const y = parts.find((p) => p.type === 'year')?.value ?? '2026';
  const m = parts.find((p) => p.type === 'month')?.value ?? '01';
  const d = parts.find((p) => p.type === 'day')?.value ?? '01';
  return `${y}-${m}-${d}`;
}

export function validatePhone(raw?: string | null): string | null {
  if (!raw) return null;
  const cleaned = normalizeDigits(sanitizeText(raw));
  if (!cleaned) return null;
  if (!/^[+\d][\d\s\-()]{5,22}$/.test(cleaned)) {
    throw new Error('رقم الهاتف غير صالح (يجب أن يحتوي على 6 إلى 20 رقمًا)');
  }
  return cleaned;
}

export const addDebtSchema = z.object({
  customerName: z
    .string({ error: 'اسم الزبون مطلوب' })
    .transform(sanitizeText)
    .refine((v) => v.length >= 2 && v.length <= 60, {
      message: 'اسم الزبون يجب أن يكون بين حرفين و60 حرفًا',
    }),
  amount: z.union([z.number(), z.string()]),
  note: z
    .string()
    .optional()
    .default('')
    .transform(sanitizeText)
    .refine((v) => v.length <= 300, {
      message: 'الملاحظة يجب ألا تتجاوز 300 حرف',
    }),
  phone: z.string().optional().nullable(),
  creditLimit: z.union([z.number(), z.string()]).optional().nullable(),
  occurredAt: z.string().optional(),
});

export const addPaymentSchema = z.object({
  amount: z.union([z.number(), z.string()]),
  note: z
    .string()
    .optional()
    .default('')
    .transform(sanitizeText)
    .refine((v) => v.length <= 300, {
      message: 'الملاحظة يجب ألا تتجاوز 300 حرف',
    }),
  occurredAt: z.string().optional(),
  fullSettlement: z.boolean().optional().default(false),
});

export const updateCustomerSchema = z.object({
  name: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 2 && v.length <= 60, {
      message: 'اسم الزبون يجب أن يكون بين حرفين و60 حرفًا',
    })
    .optional(),
  phone: z.string().optional().nullable(),
  creditLimit: z.union([z.number(), z.string()]).optional().nullable(),
});

export const updateSettingsSchema = z.object({
  storeName: z
    .string()
    .transform(sanitizeText)
    .refine((v) => v.length >= 2 && v.length <= 60, {
      message: 'اسم المتجر يجب أن يكون بين حرفين و60 حرفًا',
    })
    .optional(),
  currency: z
    .enum(['TRY', 'USD', 'SAR', 'JOD', 'IQD', 'EGP', 'EUR'])
    .optional(),
  digitMode: z.enum(['en', 'ar']).optional(),
  timezone: z.string().optional(),
  overdueDays: z.number().int().min(1).max(365).optional(),
});

export const aiAnalyzeSchema = z.object({
  question: z
    .string()
    .optional()
    .default('')
    .transform(sanitizeText)
    .refine((v) => v.length <= 500, {
      message: 'السؤال يجب ألا يتجاوز 500 حرف',
    }),
  mode: z.enum(['deep_analysis', 'quick_parse']).optional().default('deep_analysis'),
  rawText: z
    .string()
    .optional()
    .default('')
    .transform(sanitizeText)
    .refine((v) => v.length <= 400, {
      message: 'النص يجب ألا يتجاوز 400 حرف',
    }),
});
