import 'dotenv/config';
import path from 'node:path';
import express, { type NextFunction, type Request, type Response } from 'express';
import { DebtDatabase } from './server/db.ts';
import {
  addDebtSchema,
  addPaymentSchema,
  aiAnalyzeSchema,
  fromMinorUnits,
  toMinorUnits,
  updateCustomerSchema,
  updateSettingsSchema,
  validateDateOnly,
  validateOccurredAt,
  validatePhone,
} from './server/validation.ts';
import {
  aiRateLimiter,
  buildCorsMiddleware,
  buildHelmetMiddleware,
  csrfProtection,
  generalRateLimiter,
  isAccessGateEnabled,
  issueAccessSessionToken,
  issueCsrfToken,
  optionalAccessGate,
  unlockRateLimiter,
  verifyAccessCredential,
  writeRateLimiter,
} from './server/security.ts';
import { generatePythonReport } from './server/pythonBridge.ts';
import { analyzeLedgerWithGemini, parseArabicDebtText } from './server/gemini.ts';

const app = express();
app.set('trust proxy', 1);

const db = new DebtDatabase();
await db.init();

// 1. Security Headers (Helmet CSP, X-Content-Type-Options, Referrer-Policy, optional X-Frame-Options)
app.use(buildHelmetMiddleware());

// 2. Strict Same-Origin CORS
app.use(buildCorsMiddleware());

// 3. Body size limit (prevents payload DoS)
app.use(express.json({ limit: '100kb', strict: true }));

// 4. Health check endpoint for Render (no auth, no secrets)
app.get('/health', async (_req: Request, res: Response) => {
  try {
    const status = await db.healthCheck();
    res.status(200).json({
      status: 'ok',
      database: status.engine,
      timestamp: new Date().toISOString(),
    });
  } catch {
    res.status(503).json({ status: 'error' });
  }
});

// 5. Security bootstrap & optional Secret Token / PIN unlock
app.get('/api/security/session', generalRateLimiter, (_req: Request, res: Response) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    csrfToken: issueCsrfToken(),
    accessGateEnabled: isAccessGateEnabled(),
    hasToken: Boolean((process.env.ACCESS_TOKEN || '').trim()),
    hasPin: Boolean((process.env.ACCESS_PIN || '').trim()),
  });
});

app.post('/api/security/unlock', unlockRateLimiter, csrfProtection, (req: Request, res: Response) => {
  if (!isAccessGateEnabled()) {
    return res.json({ unlocked: true, accessToken: null });
  }
  const token = typeof req.body?.token === 'string' ? req.body.token : undefined;
  const pin = typeof req.body?.pin === 'string' ? req.body.pin : undefined;
  if (!verifyAccessCredential({ token, pin })) {
    return res.status(401).json({ error: 'رمز الوصول أو الرقم السري غير صحيح.' });
  }
  return res.json({
    unlocked: true,
    accessToken: issueAccessSessionToken(),
  });
});

// 6. Rate limiting, optional access gate & CSRF protection for all API routes
app.use('/api', generalRateLimiter, optionalAccessGate, csrfProtection);

function parsePositiveIntId(raw: string): number | null {
  if (!/^\d+$/.test(raw)) return null;
  const id = Number.parseInt(raw, 10);
  return Number.isSafeInteger(id) && id > 0 ? id : null;
}

// --- Settings ---
app.get('/api/settings', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const settings = await db.getSettings();
    res.json({
      settings,
      meta: {
        dbEngine: db.mode,
        accessGateEnabled: isAccessGateEnabled(),
        pythonMode: process.env.PYTHON_SERVICE_URL ? 'microservice' : 'local-cli',
      },
    });
  } catch (err) {
    next(err);
  }
});

app.patch('/api/settings', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = updateSettingsSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الإعدادات غير صالحة.' });
    }
    const updated = await db.updateSettings(parsed.data);
    res.json({ settings: updated });
  } catch (err) {
    next(err);
  }
});

// --- Dashboard Stats ---
app.get('/api/stats', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const stats = await db.getDashboardStats();
    res.json(stats);
  } catch (err) {
    next(err);
  }
});

// --- Customers ---
app.get('/api/customers', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 80) : '';
    const sort = typeof req.query.sort === 'string' ? req.query.sort : 'balance_desc';
    const filter = typeof req.query.filter === 'string' ? req.query.filter : 'all';
    const customers = await db.searchCustomers({ q, sort, filter });
    res.json({ customers, count: customers.length });
  } catch (err) {
    next(err);
  }
});

app.get('/api/customers/suggestions', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const q = typeof req.query.q === 'string' ? req.query.q.slice(0, 60) : '';
    const suggestions = await db.listCustomerSuggestions(q);
    res.json({ suggestions });
  } catch (err) {
    next(err);
  }
});

app.get('/api/customers/:id', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = parsePositiveIntId(String(req.params.id || ''));
    if (!id) return res.status(400).json({ error: 'معرّف الزبون غير صالح.' });
    const detail = await db.getCustomerDetail(id);
    if (!detail) return res.status(404).json({ error: 'لم يتم العثور على هذا الزبون.' });
    res.json(detail);
  } catch (err) {
    next(err);
  }
});

app.patch('/api/customers/:id', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = parsePositiveIntId(String(req.params.id || ''));
    if (!id) return res.status(400).json({ error: 'معرّف الزبون غير صالح.' });

    const parsed = updateCustomerSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الزبون غير صالحة.' });
    }

    let phone: string | null | undefined = undefined;
    if (parsed.data.phone !== undefined) {
      phone = validatePhone(parsed.data.phone);
    }

    let creditLimitCents: number | null | undefined = undefined;
    if (parsed.data.creditLimit !== undefined) {
      if (parsed.data.creditLimit === null || String(parsed.data.creditLimit).trim() === '') {
        creditLimitCents = null;
      } else {
        creditLimitCents = toMinorUnits(parsed.data.creditLimit);
      }
    }

    const customer = await db.updateCustomer(id, {
      name: parsed.data.name,
      phone,
      creditLimitCents,
    });
    res.json({ customer });
  } catch (err) {
    if (err instanceof Error && !err.message.includes('SQL')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

app.delete('/api/customers/:id', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = parsePositiveIntId(String(req.params.id || ''));
    if (!id) return res.status(400).json({ error: 'معرّف الزبون غير صالح.' });
    await db.softDeleteCustomer(id);
    res.json({ archived: true, id });
  } catch (err) {
    if (err instanceof Error && !err.message.includes('SQL')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

// --- Debts & Payments ---
app.post('/api/debts', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const parsed = addDebtSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الدين غير صالحة.' });
    }

    const amountCents = toMinorUnits(parsed.data.amount);
    const phone = parsed.data.phone ? validatePhone(parsed.data.phone) : null;
    const creditLimitCents =
      parsed.data.creditLimit !== undefined &&
      parsed.data.creditLimit !== null &&
      String(parsed.data.creditLimit).trim() !== ''
        ? toMinorUnits(parsed.data.creditLimit)
        : null;

    const occurredCheck = validateOccurredAt(parsed.data.occurredAt);
    if (!occurredCheck.ok) {
      return res.status(400).json({ error: occurredCheck.error });
    }

    const result = await db.addDebt({
      customerName: parsed.data.customerName,
      amountCents,
      note: parsed.data.note,
      phone,
      creditLimitCents,
      occurredAt: occurredCheck.isoUtc,
    });

    res.status(201).json(result);
  } catch (err) {
    if (err instanceof Error && !err.message.includes('SQL')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

app.post('/api/customers/:id/payments', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = parsePositiveIntId(String(req.params.id || ''));
    if (!id) return res.status(400).json({ error: 'معرّف الزبون غير صالح.' });

    const parsed = addPaymentSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'بيانات الدفعة غير صالحة.' });
    }

    const amountCents = parsed.data.fullSettlement ? 1 : toMinorUnits(parsed.data.amount);
    const occurredCheck = validateOccurredAt(parsed.data.occurredAt);
    if (!occurredCheck.ok) {
      return res.status(400).json({ error: occurredCheck.error });
    }

    const result = await db.addPayment({
      customerId: id,
      amountCents,
      note: parsed.data.note,
      occurredAt: occurredCheck.isoUtc,
      fullSettlement: parsed.data.fullSettlement,
    });

    res.status(201).json(result);
  } catch (err) {
    if (err instanceof Error && !err.message.includes('SQL')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

app.post('/api/transactions/:id/undo', writeRateLimiter, async (req: Request, res: Response, next: NextFunction) => {
  try {
    const id = parsePositiveIntId(String(req.params.id || ''));
    if (!id) return res.status(400).json({ error: 'معرّف العملية غير صالح.' });
    const result = await db.undoTransaction(id);
    res.json(result);
  } catch (err) {
    if (err instanceof Error && !err.message.includes('SQL')) {
      return res.status(400).json({ error: err.message });
    }
    next(err);
  }
});

// --- Day-by-Day Debts & End-of-Day Report ---
app.get('/api/debts/by-day', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    const rawFrom = typeof req.query.from === 'string' ? req.query.from.trim() : '';
    const rawTo = typeof req.query.to === 'string' ? req.query.to.trim() : '';
    const page = Number.parseInt(String(req.query.page || '1'), 10) || 1;
    const limit = Number.parseInt(String(req.query.limit || '7'), 10) || 7;

    let date: string | undefined;
    let from: string | undefined;
    let to: string | undefined;

    if (rawDate) {
      const valid = validateDateOnly(rawDate);
      if (!valid) {
        return res.status(400).json({ error: 'صيغة التاريخ غير صالحة (المطلوب YYYY-MM-DD).' });
      }
      date = valid;
    } else if (rawFrom || rawTo) {
      const validFrom = validateDateOnly(rawFrom);
      const validTo = validateDateOnly(rawTo);
      if (!validFrom || !validTo) {
        return res.status(400).json({ error: 'صيغة نطاق التاريخ غير صالحة (المطلوب YYYY-MM-DD).' });
      }
      if (validFrom > validTo) {
        return res.status(400).json({ error: 'تاريخ البداية يجب أن يكون قبل أو مساويًا لتاريخ النهاية.' });
      }
      from = validFrom;
      to = validTo;
    }

    const result = await db.getDebtsByDay({ date, from, to, page, limit });
    res.json(result);
  } catch (err) {
    next(err);
  }
});

app.get('/api/reports/end-of-day', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const rawDate = typeof req.query.date === 'string' ? req.query.date.trim() : '';
    let date: string | undefined;
    if (rawDate) {
      const valid = validateDateOnly(rawDate);
      if (!valid) {
        return res.status(400).json({ error: 'صيغة التاريخ غير صالحة (YYYY-MM-DD).' });
      }
      date = valid;
    }
    const report = await db.getEndOfDayReport(date);
    res.json(report);
  } catch (err) {
    next(err);
  }
});

// --- Audit Logs ---
app.get('/api/audit-logs', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const logs = await db.getAuditLogs(50);
    res.json({ logs });
  } catch (err) {
    next(err);
  }
});

// --- Python Reporting, Exports & Backup ---
function parseExportRange(req: Request): { from?: string; to?: string; error?: string } {
  const rawFrom = typeof req.query.from === 'string' ? req.query.from.trim() : '';
  const rawTo = typeof req.query.to === 'string' ? req.query.to.trim() : '';
  if (!rawFrom && !rawTo) return {};
  const from = validateDateOnly(rawFrom);
  const to = validateDateOnly(rawTo);
  if (!from || !to) return { error: 'صيغة فترة التصدير غير صالحة (YYYY-MM-DD).' };
  if (from > to) return { error: 'تاريخ البداية يجب أن يكون قبل تاريخ النهاية.' };
  return { from, to };
}

app.get('/api/analytics/python', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const payload = await db.getExportPayload({});
    const buf = await generatePythonReport('analytics', payload);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

app.get('/api/export/csv', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const range = parseExportRange(req);
    if (range.error) return res.status(400).json({ error: range.error });
    const payload = await db.getExportPayload(range);
    const buf = await generatePythonReport('csv', payload);
    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', 'attachment; filename="debts-report.csv"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

app.get('/api/export/excel', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const range = parseExportRange(req);
    if (range.error) return res.status(400).json({ error: range.error });
    const payload = await db.getExportPayload(range);
    const buf = await generatePythonReport('excel', payload);
    res.setHeader(
      'Content-Type',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
    );
    res.setHeader('Content-Disposition', 'attachment; filename="debts-report.xlsx"');
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

app.get('/api/export/pdf/:customerId', async (req: Request, res: Response, next: NextFunction) => {
  try {
    const customerId = parsePositiveIntId(String(req.params.customerId || ''));
    if (!customerId) return res.status(400).json({ error: 'معرّف الزبون غير صالح.' });
    const range = parseExportRange(req);
    if (range.error) return res.status(400).json({ error: range.error });

    const payload = await db.getExportPayload({ customerId, ...range });
    if (!payload) return res.status(404).json({ error: 'الزبون غير موجود.' });
    const buf = await generatePythonReport('pdf', payload);
    res.setHeader('Content-Type', 'application/pdf');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="statement-customer-${customerId}.pdf"`
    );
    res.send(buf);
  } catch (err) {
    next(err);
  }
});

app.get('/api/backup/json', async (_req: Request, res: Response, next: NextFunction) => {
  try {
    const backup = await db.exportFullBackupJson();
    const stamp = new Date().toISOString().slice(0, 10);
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.setHeader(
      'Content-Disposition',
      `attachment; filename="daftar-backup-${stamp}.json"`
    );
    res.send(JSON.stringify(backup, null, 2));
  } catch (err) {
    next(err);
  }
});

// --- Server-Side Gemini AI Endpoints ---
app.post('/api/ai/analyze', aiRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = aiAnalyzeSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: parsed.error.issues[0]?.message || 'السؤال غير صالح.' });
    }
    const [settings, stats] = await Promise.all([db.getSettings(), db.getDashboardStats()]);
    const result = await analyzeLedgerWithGemini({
      question: parsed.data.question,
      storeName: settings.storeName,
      currency: settings.currency,
      statsSummary: {
        totalMarketDebt: fromMinorUnits(stats.totalMarketDebtCents),
        activeDebtorsCount: stats.activeDebtorsCount,
        overdueCount: stats.overdueCount,
        overLimitCount: stats.overLimitCount,
        todayDebt: fromMinorUnits(stats.todayDebtCents),
        todayPayment: fromMinorUnits(stats.todayPaymentCents),
        topDebtors: stats.topDebtors.map((c) => ({
          name: c.name,
          balance: fromMinorUnits(c.balanceCents),
          creditLimit: c.creditLimitCents !== null ? fromMinorUnits(c.creditLimitCents) : null,
          isOverdue: c.isOverdue,
          daysSinceLastPayment: c.daysSinceLastPayment,
        })),
      },
    });
    res.json(result);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'تعذر الاتصال بالمساعد الذكي حاليًا.';
    const safeMsg = msg.includes('API_KEY') || msg.includes('PERMISSION_DENIED')
      ? 'يرجى التحقق من مفتاح Gemini API في إعدادات الخادم.'
      : msg;
    res.status(502).json({ error: safeMsg });
  }
});

app.post('/api/ai/parse-debt', aiRateLimiter, async (req: Request, res: Response) => {
  try {
    const parsed = aiAnalyzeSchema.safeParse(req.body);
    if (!parsed.success || !parsed.data.rawText) {
      return res.status(400).json({ error: 'يرجى كتابة نص العملية لتحليله.' });
    }
    const extracted = await parseArabicDebtText(parsed.data.rawText);
    res.json(extracted);
  } catch (err) {
    const msg = err instanceof Error ? err.message : 'تعذر تحليل النص حاليًا.';
    res.status(502).json({ error: msg });
  }
});

// 7. Static Vanilla HTML/CSS/JS Frontend + PWA assets
const publicDir = path.resolve(process.cwd(), 'public');
app.use(
  express.static(publicDir, {
    etag: true,
    setHeaders: (res, filePath) => {
      if (filePath.endsWith('sw.js') || filePath.endsWith('index.html')) {
        res.setHeader('Cache-Control', 'no-cache');
      } else if (filePath.endsWith('.webmanifest')) {
        res.setHeader('Content-Type', 'application/manifest+json; charset=utf-8');
        res.setHeader('Cache-Control', 'no-cache');
      } else {
        res.setHeader('Cache-Control', 'public, max-age=3600');
      }
    },
  })
);

// SPA fallback for root navigation (never catches /api/*)
app.get(/^\/(?!api\/|health$).*/, (_req: Request, res: Response) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});

// 8. Global Error Handler (never leaks stack traces or internal SQL details)
app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
  const errObj = err as { type?: string; status?: number };
  if (errObj?.type === 'entity.too.large') {
    return res.status(413).json({ error: 'حجم البيانات المرسلة أكبر من الحد المسموح.' });
  }
  if (errObj?.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'صيغة JSON المرسلة غير صالحة.' });
  }
  console.error('[Server Error]', err instanceof Error ? err.message : 'Unknown error');
  res.status(500).json({ error: 'حدث خطأ غير متوقع في الخادم، يرجى المحاولة لاحقًا.' });
});

const PORT = Number.parseInt(process.env.PORT || '3000', 10) || 3000;
app.listen(PORT, '0.0.0.0', () => {
  console.log(`Daftar Al-Duyun server listening on http://0.0.0.0:${PORT} (DB: ${db.mode})`);
});
