import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Pool, type PoolClient } from 'pg';
import {
  DEFAULT_CURRENCY,
  DEFAULT_OVERDUE_DAYS,
  DEFAULT_TIMEZONE,
  UNDO_WINDOW_MS,
  escapeSqlLike,
  getLocalDateKey,
  normalizeArabic,
  validateTimezone,
  type CurrencyCode,
} from './validation.ts';

export interface AppSettings {
  storeName: string;
  currency: CurrencyCode;
  digitMode: 'en' | 'ar';
  timezone: string;
  overdueDays: number;
}

export interface CustomerRecord {
  id: number;
  name: string;
  normalizedName: string;
  phone: string | null;
  creditLimitCents: number | null;
  balanceCents: number;
  lastTransactionAt: string | null;
  lastPaymentAt: string | null;
  createdAt: string;
  updatedAt: string;
  isOverdue: boolean;
  daysSinceLastPayment: number | null;
  isOverCreditLimit: boolean;
}

export interface TransactionRecord {
  id: number;
  customerId: number;
  customerName: string;
  type: 'debt' | 'payment';
  amountCents: number;
  balanceBeforeCents: number;
  balanceAfterCents: number;
  note: string;
  occurredAt: string;
  createdAt: string;
  localDate: string;
  canUndo: boolean;
}

export interface DayGroup {
  date: string;
  totalDebtCents: number;
  totalPaymentCents: number;
  netCents: number;
  transactionCount: number;
  uniqueCustomers: number;
  transactions: TransactionRecord[];
}

export interface AuditLogRecord {
  id: number;
  action: string;
  entityType: string;
  entityId: number | null;
  details: Record<string, unknown>;
  createdAt: string;
}

type DbMode = 'sqlite' | 'postgres';

interface QueryExecutor {
  queryAll<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  queryOne<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T | null>;
  execute(sql: string, params?: unknown[]): Promise<{ lastInsertId?: number; rowCount: number }>;
}

/**
 * Converts `?` placeholders to PostgreSQL `$1, $2, ...` safely.
 */
function toPgPlaceholders(sql: string): string {
  let idx = 0;
  return sql.replace(/\?/g, () => `$${++idx}`);
}

export class DebtDatabase {
  public readonly mode: DbMode;
  private sqlite?: DatabaseSync;
  private pgPool?: Pool;
  private initialized = false;

  constructor() {
    if (process.env.DATABASE_URL && process.env.DATABASE_URL.trim() !== '') {
      this.mode = 'postgres';
      this.pgPool = new Pool({
        connectionString: process.env.DATABASE_URL,
        ssl:
          process.env.NODE_ENV === 'production'
            ? { rejectUnauthorized: false }
            : undefined,
        max: 10,
        idleTimeoutMillis: 30_000,
      });
    } else {
      this.mode = 'sqlite';
      const sqlitePath = path.resolve(process.cwd(), process.env.SQLITE_PATH || './data/debts.sqlite');
      fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
      this.sqlite = new DatabaseSync(sqlitePath);
      this.sqlite.exec('PRAGMA journal_mode = WAL;');
      this.sqlite.exec('PRAGMA foreign_keys = ON;');
      this.sqlite.exec('PRAGMA busy_timeout = 5000;');
    }
  }

  private getSqliteExecutor(): QueryExecutor {
    const db = this.sqlite!;
    return {
      queryAll: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const stmt = db.prepare(sql);
        return stmt.all(...(params as never[])) as unknown as T[];
      },
      queryOne: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const stmt = db.prepare(sql);
        const row = stmt.get(...(params as never[])) as unknown as T | undefined;
        return row ?? null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        const stmt = db.prepare(sql);
        const info = stmt.run(...(params as never[]));
        return {
          lastInsertId: typeof info.lastInsertRowid === 'bigint'
            ? Number(info.lastInsertRowid)
            : Number(info.lastInsertRowid || 0),
          rowCount: Number(info.changes || 0),
        };
      },
    };
  }

  private getPgExecutor(client?: PoolClient): QueryExecutor {
    const target = client ?? this.pgPool!;
    return {
      queryAll: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const result = await target.query(toPgPlaceholders(sql), params);
        return result.rows as T[];
      },
      queryOne: async <T = Record<string, unknown>>(sql: string, params: unknown[] = []) => {
        const result = await target.query(toPgPlaceholders(sql), params);
        return (result.rows[0] as T | undefined) ?? null;
      },
      execute: async (sql: string, params: unknown[] = []) => {
        const result = await target.query(toPgPlaceholders(sql), params);
        const firstRow = result.rows?.[0] as { id?: number } | undefined;
        return {
          lastInsertId: firstRow?.id !== undefined ? Number(firstRow.id) : undefined,
          rowCount: result.rowCount ?? 0,
        };
      },
    };
  }

  private getExecutor(): QueryExecutor {
    return this.mode === 'sqlite' ? this.getSqliteExecutor() : this.getPgExecutor();
  }

  /**
   * Executes a callback inside an atomic transaction to protect concurrent balance mutations.
   */
  private async withTransaction<T>(fn: (tx: QueryExecutor) => Promise<T>): Promise<T> {
    if (this.mode === 'sqlite') {
      const db = this.sqlite!;
      const exec = this.getSqliteExecutor();
      db.exec('BEGIN IMMEDIATE;');
      try {
        const result = await fn(exec);
        db.exec('COMMIT;');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK;');
        } catch {
          // Ignore rollback failure
        }
        throw err;
      }
    } else {
      const client = await this.pgPool!.connect();
      const exec = this.getPgExecutor(client);
      try {
        await client.query('BEGIN');
        const result = await fn(exec);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK');
        throw err;
      } finally {
        client.release();
      }
    }
  }

  public async init(): Promise<void> {
    if (this.initialized) return;
    if (this.mode === 'sqlite') {
      this.sqlite!.exec(`
        CREATE TABLE IF NOT EXISTS customers (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL,
          phone TEXT,
          credit_limit_cents INTEGER,
          balance_cents INTEGER NOT NULL DEFAULT 0,
          last_transaction_at TEXT,
          last_payment_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS transactions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          type TEXT NOT NULL CHECK(type IN ('debt', 'payment')),
          amount_cents INTEGER NOT NULL CHECK(amount_cents > 0),
          balance_before_cents INTEGER NOT NULL,
          balance_after_cents INTEGER NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id INTEGER,
          details_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_customers_normalized_name ON customers(normalized_name);
        CREATE INDEX IF NOT EXISTS idx_customers_deleted_balance ON customers(deleted_at, balance_cents DESC);
        CREATE INDEX IF NOT EXISTS idx_transactions_occurred_at ON transactions(occurred_at DESC);
        CREATE INDEX IF NOT EXISTS idx_transactions_customer_occurred ON transactions(customer_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
      `);
    } else {
      await this.pgPool!.query(`
        CREATE TABLE IF NOT EXISTS customers (
          id SERIAL PRIMARY KEY,
          name TEXT NOT NULL,
          normalized_name TEXT NOT NULL,
          phone TEXT,
          credit_limit_cents BIGINT,
          balance_cents BIGINT NOT NULL DEFAULT 0,
          last_transaction_at TEXT,
          last_payment_at TEXT,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS transactions (
          id SERIAL PRIMARY KEY,
          customer_id INTEGER NOT NULL REFERENCES customers(id),
          type TEXT NOT NULL CHECK(type IN ('debt', 'payment')),
          amount_cents BIGINT NOT NULL CHECK(amount_cents > 0),
          balance_before_cents BIGINT NOT NULL,
          balance_after_cents BIGINT NOT NULL,
          note TEXT NOT NULL DEFAULT '',
          occurred_at TEXT NOT NULL,
          created_at TEXT NOT NULL,
          deleted_at TEXT
        );

        CREATE TABLE IF NOT EXISTS audit_logs (
          id SERIAL PRIMARY KEY,
          action TEXT NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id INTEGER,
          details_json TEXT NOT NULL DEFAULT '{}',
          created_at TEXT NOT NULL
        );

        CREATE TABLE IF NOT EXISTS app_settings (
          key TEXT PRIMARY KEY,
          value TEXT NOT NULL,
          updated_at TEXT NOT NULL
        );

        CREATE INDEX IF NOT EXISTS idx_customers_normalized_name ON customers(normalized_name);
        CREATE INDEX IF NOT EXISTS idx_customers_deleted_balance ON customers(deleted_at, balance_cents DESC);
        CREATE INDEX IF NOT EXISTS idx_transactions_occurred_at ON transactions(occurred_at DESC);
        CREATE INDEX IF NOT EXISTS idx_transactions_customer_occurred ON transactions(customer_id, occurred_at DESC);
        CREATE INDEX IF NOT EXISTS idx_audit_logs_created ON audit_logs(created_at DESC);
      `);
    }

    await this.ensureDefaultSettings();
    await this.seedIfEmpty();
    this.initialized = true;
  }

  private async ensureDefaultSettings(): Promise<void> {
    const exec = this.getExecutor();
    const now = new Date().toISOString();
    const defaults: Record<string, string> = {
      storeName: 'سوبر ماركت البركة',
      currency: DEFAULT_CURRENCY,
      digitMode: 'en',
      timezone: DEFAULT_TIMEZONE,
      overdueDays: String(DEFAULT_OVERDUE_DAYS),
    };
    for (const [key, value] of Object.entries(defaults)) {
      const existing = await exec.queryOne<{ key: string }>(
        'SELECT key FROM app_settings WHERE key = ?',
        [key]
      );
      if (!existing) {
        await exec.execute(
          'INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)',
          [key, value, now]
        );
      }
    }
  }

  /**
   * Seeds realistic initial supermarket data ONLY when the database has zero customers,
   * so the owner immediately experiences Today's ledger, Day-by-Day view, overdue warnings, and stats.
   */
  private async seedIfEmpty(): Promise<void> {
    const exec = this.getExecutor();
    const row = await exec.queryOne<{ cnt: number }>('SELECT COUNT(*) as cnt FROM customers');
    if (row && Number(row.cnt) > 0) return;

    const now = new Date();
    const hoursAgo = (h: number) => new Date(now.getTime() - h * 3600_000).toISOString();
    const daysAgo = (d: number, hourOffset = 10) => {
      const dt = new Date(now.getTime() - d * 86_400_000);
      dt.setUTCHours(hourOffset, 15, 0, 0);
      return dt.toISOString();
    };

    const sampleDebts: Array<{
      customerName: string;
      phone?: string;
      creditLimitCents?: number;
      amountCents: number;
      note: string;
      occurredAt: string;
      type?: 'debt' | 'payment';
    }> = [
      // Overdue customer (36 days ago, no payment)
      {
        customerName: 'خالد العلي',
        phone: '+90 532 411 2290',
        creditLimitCents: 100000,
        amountCents: 68500,
        note: 'مونة شهرية: أرز وسكر وزيت نباتي',
        occurredAt: daysAgo(36, 9),
      },
      // Older entries (3 days ago)
      {
        customerName: 'أحمد المحمد',
        phone: '+90 534 889 1021',
        creditLimitCents: 150000,
        amountCents: 42000,
        note: 'دجاج طازج وخضروات وفواكه',
        occurredAt: daysAgo(3, 11),
      },
      {
        customerName: 'فاطمة الحسن',
        phone: '+90 538 220 7741',
        creditLimitCents: 80000,
        amountCents: 31500,
        note: 'حليب أطفال وحفاضات ومنظفات',
        occurredAt: daysAgo(3, 14),
      },
      // Yesterday
      {
        customerName: 'محمود السعيد',
        phone: '+90 535 614 9980',
        creditLimitCents: 120000,
        amountCents: 54000,
        note: 'أجبان وألبان ومعلبات',
        occurredAt: daysAgo(1, 10),
      },
      {
        customerName: 'مصطفى النجار',
        phone: '+90 531 742 3315',
        creditLimitCents: 60000,
        amountCents: 64000,
        note: 'مشروبات ومواد تنظيف وقهوة',
        occurredAt: daysAgo(1, 15),
      },
      {
        customerName: 'أحمد المحمد',
        amountCents: 15000,
        note: 'دفعة نقدية جزئية',
        occurredAt: daysAgo(1, 17),
        type: 'payment',
      },
      // Today
      {
        customerName: 'أحمد المحمد',
        amountCents: 20000,
        note: 'خبز وحليب وبيض بلدي',
        occurredAt: hoursAgo(3),
      },
      {
        customerName: 'سارة الخالد',
        phone: '+90 539 105 4422',
        creditLimitCents: 90000,
        amountCents: 25000,
        note: 'خضار طازجة وزيت زيتون',
        occurredAt: hoursAgo(2),
      },
      {
        customerName: 'محمود السعيد',
        amountCents: 12000,
        note: 'دفعة على الحساب',
        occurredAt: hoursAgo(1),
        type: 'payment',
      },
    ];

    for (const item of sampleDebts) {
      if (item.type === 'payment') {
        const cust = await exec.queryOne<{ id: number }>(
          'SELECT id FROM customers WHERE normalized_name = ? AND deleted_at IS NULL',
          [normalizeArabic(item.customerName)]
        );
        if (cust) {
          await this.addPayment({
            customerId: Number(cust.id),
            amountCents: item.amountCents,
            note: item.note,
            occurredAt: item.occurredAt,
            createdAtOverride: item.occurredAt,
            skipAudit: true,
          });
        }
      } else {
        await this.addDebt({
          customerName: item.customerName,
          amountCents: item.amountCents,
          note: item.note,
          phone: item.phone ?? null,
          creditLimitCents: item.creditLimitCents ?? null,
          occurredAt: item.occurredAt,
          createdAtOverride: item.occurredAt,
          skipAudit: true,
        });
      }
    }
  }

  public async healthCheck(): Promise<{ ok: boolean; engine: DbMode }> {
    const exec = this.getExecutor();
    await exec.queryOne('SELECT 1 as ok');
    return { ok: true, engine: this.mode };
  }

  public async getSettings(): Promise<AppSettings> {
    const exec = this.getExecutor();
    const rows = await exec.queryAll<{ key: string; value: string }>(
      'SELECT key, value FROM app_settings'
    );
    const map = new Map(rows.map((r) => [r.key, r.value]));
    return {
      storeName: map.get('storeName') || 'سوبر ماركت البركة',
      currency: (map.get('currency') as CurrencyCode) || DEFAULT_CURRENCY,
      digitMode: map.get('digitMode') === 'ar' ? 'ar' : 'en',
      timezone: validateTimezone(map.get('timezone') || DEFAULT_TIMEZONE),
      overdueDays: Number.parseInt(map.get('overdueDays') || String(DEFAULT_OVERDUE_DAYS), 10) || DEFAULT_OVERDUE_DAYS,
    };
  }

  public async updateSettings(partial: Partial<AppSettings>): Promise<AppSettings> {
    const now = new Date().toISOString();
    await this.withTransaction(async (tx) => {
      const entries: Array<[string, string]> = [];
      if (partial.storeName !== undefined) entries.push(['storeName', partial.storeName]);
      if (partial.currency !== undefined) entries.push(['currency', partial.currency]);
      if (partial.digitMode !== undefined) entries.push(['digitMode', partial.digitMode]);
      if (partial.timezone !== undefined) entries.push(['timezone', validateTimezone(partial.timezone)]);
      if (partial.overdueDays !== undefined) entries.push(['overdueDays', String(partial.overdueDays)]);

      for (const [key, value] of entries) {
        if (this.mode === 'sqlite') {
          await tx.execute(
            `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value, updated_at = excluded.updated_at`,
            [key, value, now]
          );
        } else {
          await tx.execute(
            `INSERT INTO app_settings (key, value, updated_at) VALUES (?, ?, ?)
             ON CONFLICT(key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at`,
            [key, value, now]
          );
        }
      }

      await this.insertAudit(tx, 'settings_updated', 'settings', null, {
        keys: entries.map(([k]) => k),
      });
    });
    return this.getSettings();
  }

  private async insertAudit(
    tx: QueryExecutor,
    action: string,
    entityType: string,
    entityId: number | null,
    details: Record<string, unknown>
  ): Promise<void> {
    await tx.execute(
      `INSERT INTO audit_logs (action, entity_type, entity_id, details_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      [action, entityType, entityId, JSON.stringify(details), new Date().toISOString()]
    );
  }

  private mapCustomer(row: Record<string, unknown>, overdueDays: number): CustomerRecord {
    const balanceCents = Number(row.balance_cents || 0);
    const creditLimitCents =
      row.credit_limit_cents !== null && row.credit_limit_cents !== undefined
        ? Number(row.credit_limit_cents)
        : null;
    const lastPaymentAt = (row.last_payment_at as string | null) ?? null;
    const lastTransactionAt = (row.last_transaction_at as string | null) ?? null;
    const createdAt = String(row.created_at);

    // Reference date for overdue calculation: last payment if present, otherwise oldest activity/creation
    const refIso = lastPaymentAt || lastTransactionAt || createdAt;
    const daysSinceRef = Math.floor((Date.now() - Date.parse(refIso)) / 86_400_000);
    const isOverdue = balanceCents > 0 && daysSinceRef >= overdueDays;

    return {
      id: Number(row.id),
      name: String(row.name),
      normalizedName: String(row.normalized_name),
      phone: (row.phone as string | null) ?? null,
      creditLimitCents,
      balanceCents,
      lastTransactionAt,
      lastPaymentAt,
      createdAt,
      updatedAt: String(row.updated_at),
      isOverdue,
      daysSinceLastPayment: balanceCents > 0 ? Math.max(0, daysSinceRef) : null,
      isOverCreditLimit: creditLimitCents !== null && balanceCents > creditLimitCents,
    };
  }

  private mapTransaction(row: Record<string, unknown>, timeZone: string): TransactionRecord {
    const occurredAt = String(row.occurred_at);
    const createdAt = String(row.created_at);
    const ageMs = Date.now() - Date.parse(createdAt);
    return {
      id: Number(row.id),
      customerId: Number(row.customer_id),
      customerName: String(row.customer_name || ''),
      type: row.type === 'payment' ? 'payment' : 'debt',
      amountCents: Number(row.amount_cents),
      balanceBeforeCents: Number(row.balance_before_cents),
      balanceAfterCents: Number(row.balance_after_cents),
      note: String(row.note || ''),
      occurredAt,
      createdAt,
      localDate: getLocalDateKey(occurredAt, timeZone),
      canUndo: ageMs >= 0 && ageMs <= UNDO_WINDOW_MS,
    };
  }

  public async addDebt(input: {
    customerName: string;
    amountCents: number;
    note: string;
    phone?: string | null;
    creditLimitCents?: number | null;
    occurredAt: string;
    createdAtOverride?: string;
    skipAudit?: boolean;
  }): Promise<{
    customer: CustomerRecord;
    transaction: TransactionRecord;
    previousBalanceCents: number;
    addedCents: number;
    newBalanceCents: number;
    isNewCustomer: boolean;
    creditLimitExceeded: boolean;
  }> {
    const settings = await this.getSettings();
    const normalized = normalizeArabic(input.customerName);
    const nowIso = input.createdAtOverride || new Date().toISOString();

    return this.withTransaction(async (tx) => {
      const lockSuffix = this.mode === 'postgres' ? ' FOR UPDATE' : '';
      let existing = await tx.queryOne<Record<string, unknown>>(
        `SELECT * FROM customers WHERE normalized_name = ? AND deleted_at IS NULL${lockSuffix}`,
        [normalized]
      );

      let isNewCustomer = false;
      let customerId: number;
      let previousBalanceCents = 0;

      if (!existing) {
        isNewCustomer = true;
        const insertSql =
          this.mode === 'postgres'
            ? `INSERT INTO customers (name, normalized_name, phone, credit_limit_cents, balance_cents, last_transaction_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?) RETURNING id`
            : `INSERT INTO customers (name, normalized_name, phone, credit_limit_cents, balance_cents, last_transaction_at, created_at, updated_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;

        const res = await tx.execute(insertSql, [
          input.customerName,
          normalized,
          input.phone ?? null,
          input.creditLimitCents ?? null,
          input.amountCents,
          input.occurredAt,
          nowIso,
          nowIso,
        ]);
        customerId = res.lastInsertId!;
      } else {
        customerId = Number(existing.id);
        previousBalanceCents = Number(existing.balance_cents || 0);
        const newBal = previousBalanceCents + input.amountCents;
        const nextPhone = input.phone ?? (existing.phone as string | null) ?? null;
        const nextLimit =
          input.creditLimitCents !== undefined && input.creditLimitCents !== null
            ? input.creditLimitCents
            : existing.credit_limit_cents !== null && existing.credit_limit_cents !== undefined
              ? Number(existing.credit_limit_cents)
              : null;

        const latestActivity =
          !existing.last_transaction_at || String(existing.last_transaction_at) < input.occurredAt
            ? input.occurredAt
            : String(existing.last_transaction_at);

        await tx.execute(
          `UPDATE customers
           SET balance_cents = ?, phone = ?, credit_limit_cents = ?, last_transaction_at = ?, updated_at = ?
           WHERE id = ?`,
          [newBal, nextPhone, nextLimit, latestActivity, nowIso, customerId]
        );
      }

      const newBalanceCents = previousBalanceCents + input.amountCents;

      const txInsertSql =
        this.mode === 'postgres'
          ? `INSERT INTO transactions (customer_id, type, amount_cents, balance_before_cents, balance_after_cents, note, occurred_at, created_at)
             VALUES (?, 'debt', ?, ?, ?, ?, ?, ?) RETURNING id`
          : `INSERT INTO transactions (customer_id, type, amount_cents, balance_before_cents, balance_after_cents, note, occurred_at, created_at)
             VALUES (?, 'debt', ?, ?, ?, ?, ?, ?)`;

      const txRes = await tx.execute(txInsertSql, [
        customerId,
        input.amountCents,
        previousBalanceCents,
        newBalanceCents,
        input.note,
        input.occurredAt,
        nowIso,
      ]);

      const updatedCustomerRow = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        [customerId]
      );
      const insertedTxRow = await tx.queryOne<Record<string, unknown>>(
        `SELECT t.*, c.name as customer_name
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         WHERE t.id = ?`,
        [txRes.lastInsertId!]
      );

      if (!input.skipAudit) {
        await this.insertAudit(tx, 'debt_added', 'transaction', txRes.lastInsertId!, {
          customerId,
          amountCents: input.amountCents,
          isNewCustomer,
          occurredAt: input.occurredAt,
        });
      }

      const customer = this.mapCustomer(updatedCustomerRow!, settings.overdueDays);
      const transaction = this.mapTransaction(insertedTxRow!, settings.timezone);

      return {
        customer,
        transaction,
        previousBalanceCents,
        addedCents: input.amountCents,
        newBalanceCents,
        isNewCustomer,
        creditLimitExceeded: customer.isOverCreditLimit,
      };
    });
  }

  public async addPayment(input: {
    customerId: number;
    amountCents: number;
    note: string;
    occurredAt: string;
    createdAtOverride?: string;
    fullSettlement?: boolean;
    skipAudit?: boolean;
  }): Promise<{
    customer: CustomerRecord;
    transaction: TransactionRecord;
    previousBalanceCents: number;
    paidCents: number;
    newBalanceCents: number;
  }> {
    const settings = await this.getSettings();
    const nowIso = input.createdAtOverride || new Date().toISOString();

    return this.withTransaction(async (tx) => {
      const lockSuffix = this.mode === 'postgres' ? ' FOR UPDATE' : '';
      const customerRow = await tx.queryOne<Record<string, unknown>>(
        `SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL${lockSuffix}`,
        [input.customerId]
      );

      if (!customerRow) {
        throw new Error('الزبون غير موجود أو تم أرشفته.');
      }

      const previousBalanceCents = Number(customerRow.balance_cents || 0);
      if (previousBalanceCents <= 0) {
        throw new Error('رصيد هذا الزبون مسدَّد بالكامل حاليًا (0).');
      }

      const effectivePaidCents = input.fullSettlement
        ? previousBalanceCents
        : input.amountCents;

      if (effectivePaidCents > previousBalanceCents) {
        throw new Error('مبلغ الدفعة أكبر من الرصيد الحالي المستحق على الزبون.');
      }

      const newBalanceCents = previousBalanceCents - effectivePaidCents;
      const latestActivity =
        !customerRow.last_transaction_at || String(customerRow.last_transaction_at) < input.occurredAt
          ? input.occurredAt
          : String(customerRow.last_transaction_at);
      const latestPayment =
        !customerRow.last_payment_at || String(customerRow.last_payment_at) < input.occurredAt
          ? input.occurredAt
          : String(customerRow.last_payment_at);

      await tx.execute(
        `UPDATE customers
         SET balance_cents = ?, last_transaction_at = ?, last_payment_at = ?, updated_at = ?
         WHERE id = ?`,
        [newBalanceCents, latestActivity, latestPayment, nowIso, input.customerId]
      );

      const txInsertSql =
        this.mode === 'postgres'
          ? `INSERT INTO transactions (customer_id, type, amount_cents, balance_before_cents, balance_after_cents, note, occurred_at, created_at)
             VALUES (?, 'payment', ?, ?, ?, ?, ?, ?) RETURNING id`
          : `INSERT INTO transactions (customer_id, type, amount_cents, balance_before_cents, balance_after_cents, note, occurred_at, created_at)
             VALUES (?, 'payment', ?, ?, ?, ?, ?, ?)`;

      const txRes = await tx.execute(txInsertSql, [
        input.customerId,
        effectivePaidCents,
        previousBalanceCents,
        newBalanceCents,
        input.note || (newBalanceCents === 0 ? 'تسديد كامل للرصيد' : 'دفعة جزئية'),
        input.occurredAt,
        nowIso,
      ]);

      const updatedCustomerRow = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        [input.customerId]
      );
      const insertedTxRow = await tx.queryOne<Record<string, unknown>>(
        `SELECT t.*, c.name as customer_name
         FROM transactions t
         JOIN customers c ON c.id = t.customer_id
         WHERE t.id = ?`,
        [txRes.lastInsertId!]
      );

      if (!input.skipAudit) {
        await this.insertAudit(tx, 'payment_recorded', 'transaction', txRes.lastInsertId!, {
          customerId: input.customerId,
          amountCents: effectivePaidCents,
          fullSettlement: newBalanceCents === 0,
          occurredAt: input.occurredAt,
        });
      }

      return {
        customer: this.mapCustomer(updatedCustomerRow!, settings.overdueDays),
        transaction: this.mapTransaction(insertedTxRow!, settings.timezone),
        previousBalanceCents,
        paidCents: effectivePaidCents,
        newBalanceCents,
      };
    });
  }

  public async undoTransaction(transactionId: number): Promise<{
    undoneTransactionId: number;
    customer: CustomerRecord;
  }> {
    const settings = await this.getSettings();
    const nowIso = new Date().toISOString();

    return this.withTransaction(async (tx) => {
      const lockSuffix = this.mode === 'postgres' ? ' FOR UPDATE' : '';
      const txRow = await tx.queryOne<Record<string, unknown>>(
        `SELECT * FROM transactions WHERE id = ? AND deleted_at IS NULL${lockSuffix}`,
        [transactionId]
      );

      if (!txRow) {
        throw new Error('العملية غير موجودة أو تم التراجع عنها مسبقًا.');
      }

      const ageMs = Date.now() - Date.parse(String(txRow.created_at));
      if (ageMs > UNDO_WINDOW_MS) {
        throw new Error('انتهت مهلة التراجع السريع (10 دقائق) لهذه العملية.');
      }

      const customerId = Number(txRow.customer_id);
      const customerRow = await tx.queryOne<Record<string, unknown>>(
        `SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL${lockSuffix}`,
        [customerId]
      );
      if (!customerRow) {
        throw new Error('تعذر العثور على الزبون المرتبط بهذه العملية.');
      }

      const currentBalance = Number(customerRow.balance_cents || 0);
      const txAmount = Number(txRow.amount_cents);
      const nextBalance =
        txRow.type === 'debt'
          ? Math.max(0, currentBalance - txAmount)
          : currentBalance + txAmount;

      await tx.execute('UPDATE transactions SET deleted_at = ? WHERE id = ?', [
        nowIso,
        transactionId,
      ]);

      await tx.execute(
        'UPDATE customers SET balance_cents = ?, updated_at = ? WHERE id = ?',
        [nextBalance, nowIso, customerId]
      );

      await this.insertAudit(tx, 'transaction_undone', 'transaction', transactionId, {
        customerId,
        revertedType: txRow.type,
        amountCents: txAmount,
      });

      const updatedCustomerRow = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        [customerId]
      );
      return {
        undoneTransactionId: transactionId,
        customer: this.mapCustomer(updatedCustomerRow!, settings.overdueDays),
      };
    });
  }

  public async searchCustomers(options: {
    q?: string;
    sort?: string;
    filter?: string;
  }): Promise<CustomerRecord[]> {
    const settings = await this.getSettings();
    const exec = this.getExecutor();
    const params: unknown[] = [];
    const conditions = ['deleted_at IS NULL'];

    if (options.q && options.q.trim() !== '') {
      const normalized = normalizeArabic(options.q);
      const escaped = escapeSqlLike(normalized);
      conditions.push("(normalized_name LIKE ? ESCAPE '\\' OR COALESCE(phone, '') LIKE ? ESCAPE '\\')");
      params.push(`%${escaped}%`, `%${escaped}%`);
    }

    let orderClause = 'balance_cents DESC, updated_at DESC';
    switch (options.sort) {
      case 'recent':
        orderClause = 'COALESCE(last_transaction_at, created_at) DESC, balance_cents DESC';
        break;
      case 'oldest':
        orderClause = 'COALESCE(last_payment_at, created_at) ASC, balance_cents DESC';
        break;
      case 'name_asc':
        orderClause = 'name ASC';
        break;
      case 'balance_desc':
      default:
        orderClause = 'balance_cents DESC, COALESCE(last_transaction_at, created_at) DESC';
        break;
    }

    const rows = await exec.queryAll<Record<string, unknown>>(
      `SELECT * FROM customers WHERE ${conditions.join(' AND ')} ORDER BY ${orderClause} LIMIT 500`,
      params
    );

    let mapped = rows.map((r) => this.mapCustomer(r, settings.overdueDays));

    switch (options.filter) {
      case 'active':
        mapped = mapped.filter((c) => c.balanceCents > 0);
        break;
      case 'overdue':
        mapped = mapped.filter((c) => c.isOverdue);
        break;
      case 'over_limit':
        mapped = mapped.filter((c) => c.isOverCreditLimit);
        break;
      case 'settled':
        mapped = mapped.filter((c) => c.balanceCents === 0);
        break;
      default:
        break;
    }

    return mapped;
  }

  public async listCustomerSuggestions(q: string): Promise<Array<{ id: number; name: string; balanceCents: number }>> {
    const exec = this.getExecutor();
    const normalized = normalizeArabic(q);
    const escaped = escapeSqlLike(normalized);
    const rows = await exec.queryAll<Record<string, unknown>>(
      `SELECT id, name, balance_cents
       FROM customers
       WHERE deleted_at IS NULL AND normalized_name LIKE ? ESCAPE '\\'
       ORDER BY balance_cents DESC, name ASC
       LIMIT 10`,
      [`%${escaped}%`]
    );
    return rows.map((r) => ({
      id: Number(r.id),
      name: String(r.name),
      balanceCents: Number(r.balance_cents || 0),
    }));
  }

  public async getCustomerDetail(customerId: number): Promise<{
    customer: CustomerRecord;
    transactions: TransactionRecord[];
    groupedByDay: DayGroup[];
    totalDebtEverCents: number;
    totalPaidEverCents: number;
  } | null> {
    const settings = await this.getSettings();
    const exec = this.getExecutor();
    const customerRow = await exec.queryOne<Record<string, unknown>>(
      'SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL',
      [customerId]
    );
    if (!customerRow) return null;

    const txRows = await exec.queryAll<Record<string, unknown>>(
      `SELECT t.*, c.name as customer_name
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       WHERE t.customer_id = ? AND t.deleted_at IS NULL
       ORDER BY t.occurred_at DESC, t.id DESC
       LIMIT 1000`,
      [customerId]
    );

    const transactions = txRows.map((r) => this.mapTransaction(r, settings.timezone));
    let totalDebtEverCents = 0;
    let totalPaidEverCents = 0;
    for (const t of transactions) {
      if (t.type === 'debt') totalDebtEverCents += t.amountCents;
      else totalPaidEverCents += t.amountCents;
    }

    const groupedByDay = this.groupTransactionsByDay(transactions);

    return {
      customer: this.mapCustomer(customerRow, settings.overdueDays),
      transactions,
      groupedByDay,
      totalDebtEverCents,
      totalPaidEverCents,
    };
  }

  public async updateCustomer(
    customerId: number,
    updates: { name?: string; phone?: string | null; creditLimitCents?: number | null }
  ): Promise<CustomerRecord> {
    const settings = await this.getSettings();
    const nowIso = new Date().toISOString();

    return this.withTransaction(async (tx) => {
      const existing = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL',
        [customerId]
      );
      if (!existing) {
        throw new Error('الزبون غير موجود.');
      }

      const nextName = updates.name ?? String(existing.name);
      const nextNormalized = normalizeArabic(nextName);

      if (updates.name && nextNormalized !== String(existing.normalized_name)) {
        const duplicate = await tx.queryOne<{ id: number }>(
          'SELECT id FROM customers WHERE normalized_name = ? AND id != ? AND deleted_at IS NULL',
          [nextNormalized, customerId]
        );
        if (duplicate) {
          throw new Error('يوجد زبون آخر مسجّل بنفس هذا الاسم.');
        }
      }

      const nextPhone = updates.phone !== undefined ? updates.phone : (existing.phone as string | null);
      const nextLimit =
        updates.creditLimitCents !== undefined
          ? updates.creditLimitCents
          : existing.credit_limit_cents !== null && existing.credit_limit_cents !== undefined
            ? Number(existing.credit_limit_cents)
            : null;

      await tx.execute(
        `UPDATE customers
         SET name = ?, normalized_name = ?, phone = ?, credit_limit_cents = ?, updated_at = ?
         WHERE id = ?`,
        [nextName, nextNormalized, nextPhone, nextLimit, nowIso, customerId]
      );

      await this.insertAudit(tx, 'customer_updated', 'customer', customerId, {
        updatedFields: Object.keys(updates),
      });

      const updated = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ?',
        [customerId]
      );
      return this.mapCustomer(updated!, settings.overdueDays);
    });
  }

  public async softDeleteCustomer(customerId: number): Promise<void> {
    const nowIso = new Date().toISOString();
    await this.withTransaction(async (tx) => {
      const existing = await tx.queryOne<Record<string, unknown>>(
        'SELECT * FROM customers WHERE id = ? AND deleted_at IS NULL',
        [customerId]
      );
      if (!existing) {
        throw new Error('الزبون غير موجود أو محذوف مسبقًا.');
      }
      await tx.execute('UPDATE customers SET deleted_at = ?, updated_at = ? WHERE id = ?', [
        nowIso,
        nowIso,
        customerId,
      ]);
      await tx.execute('UPDATE transactions SET deleted_at = ? WHERE customer_id = ? AND deleted_at IS NULL', [
        nowIso,
        customerId,
      ]);
      await this.insertAudit(tx, 'customer_soft_deleted', 'customer', customerId, {
        balanceCentsAtArchive: Number(existing.balance_cents || 0),
      });
    });
  }

  private groupTransactionsByDay(transactions: TransactionRecord[]): DayGroup[] {
    const byDay = new Map<string, TransactionRecord[]>();
    for (const tx of transactions) {
      const list = byDay.get(tx.localDate) ?? [];
      list.push(tx);
      byDay.set(tx.localDate, list);
    }

    const dates = Array.from(byDay.keys()).sort((a, b) => (a < b ? 1 : a > b ? -1 : 0));
    return dates.map((date) => {
      const list = byDay.get(date)!;
      let totalDebtCents = 0;
      let totalPaymentCents = 0;
      const customerIds = new Set<number>();
      for (const tx of list) {
        customerIds.add(tx.customerId);
        if (tx.type === 'debt') totalDebtCents += tx.amountCents;
        else totalPaymentCents += tx.amountCents;
      }
      return {
        date,
        totalDebtCents,
        totalPaymentCents,
        netCents: totalDebtCents - totalPaymentCents,
        transactionCount: list.length,
        uniqueCustomers: customerIds.size,
        transactions: list,
      };
    });
  }

  /**
   * Fetches day-by-day debts & payments supporting single date (?date=),
   * date range (?from=&to=), or paginated recent days (?page=&limit=).
   * Always respects user timezone (e.g., Europe/Istanbul).
   */
  public async getDebtsByDay(options: {
    date?: string;
    from?: string;
    to?: string;
    page?: number;
    limit?: number;
  }): Promise<{
    timezone: string;
    days: DayGroup[];
    summary: {
      totalDebtCents: number;
      totalPaymentCents: number;
      netCents: number;
      transactionCount: number;
      uniqueCustomers: number;
    };
    pagination: {
      page: number;
      limit: number;
      totalDays: number;
      hasMore: boolean;
    };
  }> {
    const settings = await this.getSettings();
    const exec = this.getExecutor();
    const params: unknown[] = [];
    const conditions = ['t.deleted_at IS NULL', 'c.deleted_at IS NULL'];

    // Broad UTC bounding window (±1 day buffer around requested local dates) to leverage idx_transactions_occurred_at
    if (options.date) {
      const startMs = Date.parse(`${options.date}T00:00:00.000Z`) - 86_400_000;
      const endMs = Date.parse(`${options.date}T23:59:59.999Z`) + 86_400_000;
      conditions.push('t.occurred_at >= ? AND t.occurred_at <= ?');
      params.push(new Date(startMs).toISOString(), new Date(endMs).toISOString());
    } else if (options.from && options.to) {
      const startMs = Date.parse(`${options.from}T00:00:00.000Z`) - 86_400_000;
      const endMs = Date.parse(`${options.to}T23:59:59.999Z`) + 86_400_000;
      conditions.push('t.occurred_at >= ? AND t.occurred_at <= ?');
      params.push(new Date(startMs).toISOString(), new Date(endMs).toISOString());
    }

    const rows = await exec.queryAll<Record<string, unknown>>(
      `SELECT t.*, c.name as customer_name
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       WHERE ${conditions.join(' AND ')}
       ORDER BY t.occurred_at DESC, t.id DESC
       LIMIT 3000`,
      params
    );

    let transactions = rows.map((r) => this.mapTransaction(r, settings.timezone));

    // Exact local-date filter in user's timezone
    if (options.date) {
      transactions = transactions.filter((t) => t.localDate === options.date);
    } else if (options.from && options.to) {
      transactions = transactions.filter(
        (t) => t.localDate >= options.from! && t.localDate <= options.to!
      );
    }

    const allGroups = this.groupTransactionsByDay(transactions);
    const totalDays = allGroups.length;

    let totalDebtCents = 0;
    let totalPaymentCents = 0;
    const uniqueCustomersSet = new Set<number>();
    for (const tx of transactions) {
      uniqueCustomersSet.add(tx.customerId);
      if (tx.type === 'debt') totalDebtCents += tx.amountCents;
      else totalPaymentCents += tx.amountCents;
    }

    const page = Math.max(1, options.page || 1);
    const limit = Math.min(30, Math.max(1, options.limit || 7));
    const startIdx = (page - 1) * limit;
    const pagedDays = options.date ? allGroups : allGroups.slice(startIdx, startIdx + limit);

    return {
      timezone: settings.timezone,
      days: pagedDays,
      summary: {
        totalDebtCents,
        totalPaymentCents,
        netCents: totalDebtCents - totalPaymentCents,
        transactionCount: transactions.length,
        uniqueCustomers: uniqueCustomersSet.size,
      },
      pagination: {
        page,
        limit,
        totalDays,
        hasMore: !options.date && startIdx + limit < totalDays,
      },
    };
  }

  public async getEndOfDayReport(date?: string) {
    const settings = await this.getSettings();
    const targetDate = date || getLocalDateKey(new Date().toISOString(), settings.timezone);
    const byDay = await this.getDebtsByDay({ date: targetDate });
    const day = byDay.days[0] ?? {
      date: targetDate,
      totalDebtCents: 0,
      totalPaymentCents: 0,
      netCents: 0,
      transactionCount: 0,
      uniqueCustomers: 0,
      transactions: [],
    };
    return {
      storeName: settings.storeName,
      currency: settings.currency,
      timezone: settings.timezone,
      ...day,
    };
  }

  public async getDashboardStats() {
    const settings = await this.getSettings();
    const exec = this.getExecutor();
    const customerRows = await exec.queryAll<Record<string, unknown>>(
      'SELECT * FROM customers WHERE deleted_at IS NULL ORDER BY balance_cents DESC'
    );
    const customers = customerRows.map((r) => this.mapCustomer(r, settings.overdueDays));

    let totalMarketDebtCents = 0;
    let activeDebtorsCount = 0;
    let overdueCount = 0;
    let overLimitCount = 0;

    for (const c of customers) {
      totalMarketDebtCents += c.balanceCents;
      if (c.balanceCents > 0) activeDebtorsCount += 1;
      if (c.isOverdue) overdueCount += 1;
      if (c.isOverCreditLimit) overLimitCount += 1;
    }

    const todayKey = getLocalDateKey(new Date().toISOString(), settings.timezone);
    const todayData = await this.getDebtsByDay({ date: todayKey });

    const recentTxRows = await exec.queryAll<Record<string, unknown>>(
      `SELECT t.*, c.name as customer_name
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       WHERE t.deleted_at IS NULL AND c.deleted_at IS NULL
       ORDER BY t.created_at DESC
       LIMIT 15`
    );

    const topDebtors = customers.filter((c) => c.balanceCents > 0).slice(0, 5);
    const overdueCustomers = customers.filter((c) => c.isOverdue);

    return {
      todayDate: todayKey,
      totalMarketDebtCents,
      totalCustomersCount: customers.length,
      activeDebtorsCount,
      overdueCount,
      overLimitCount,
      todayDebtCents: todayData.summary.totalDebtCents,
      todayPaymentCents: todayData.summary.totalPaymentCents,
      todayNetCents: todayData.summary.netCents,
      todayTransactionsCount: todayData.summary.transactionCount,
      topDebtors,
      overdueCustomers,
      recentActivity: recentTxRows.map((r) => this.mapTransaction(r, settings.timezone)),
    };
  }

  public async getAuditLogs(limit = 40): Promise<AuditLogRecord[]> {
    const exec = this.getExecutor();
    const safeLimit = Math.min(100, Math.max(1, limit));
    const rows = await exec.queryAll<Record<string, unknown>>(
      'SELECT * FROM audit_logs ORDER BY id DESC LIMIT ?',
      [safeLimit]
    );
    return rows.map((r) => {
      let details: Record<string, unknown> = {};
      try {
        details = JSON.parse(String(r.details_json || '{}'));
      } catch {
        details = {};
      }
      return {
        id: Number(r.id),
        action: String(r.action),
        entityType: String(r.entity_type),
        entityId: r.entity_id !== null && r.entity_id !== undefined ? Number(r.entity_id) : null,
        details,
        createdAt: String(r.created_at),
      };
    });
  }

  public async getExportPayload(options: {
    customerId?: number;
    from?: string;
    to?: string;
  }) {
    const settings = await this.getSettings();
    const exec = this.getExecutor();

    if (options.customerId) {
      const detail = await this.getCustomerDetail(options.customerId);
      if (!detail) return null;
      let txs = detail.transactions;
      if (options.from && options.to) {
        txs = txs.filter((t) => t.localDate >= options.from! && t.localDate <= options.to!);
      }
      return {
        settings,
        customer: detail.customer,
        transactions: txs,
        from: options.from ?? null,
        to: options.to ?? null,
        generatedAt: new Date().toISOString(),
      };
    }

    const customers = await this.searchCustomers({ sort: 'balance_desc' });
    const txRows = await exec.queryAll<Record<string, unknown>>(
      `SELECT t.*, c.name as customer_name
       FROM transactions t
       JOIN customers c ON c.id = t.customer_id
       WHERE t.deleted_at IS NULL AND c.deleted_at IS NULL
       ORDER BY t.occurred_at DESC, t.id DESC
       LIMIT 5000`
    );
    let transactions = txRows.map((r) => this.mapTransaction(r, settings.timezone));
    if (options.from && options.to) {
      transactions = transactions.filter(
        (t) => t.localDate >= options.from! && t.localDate <= options.to!
      );
    }

    return {
      settings,
      customers,
      transactions,
      from: options.from ?? null,
      to: options.to ?? null,
      generatedAt: new Date().toISOString(),
    };
  }

  public async exportFullBackupJson() {
    const settings = await this.getSettings();
    const exec = this.getExecutor();
    const customers = await exec.queryAll('SELECT * FROM customers ORDER BY id ASC');
    const transactions = await exec.queryAll('SELECT * FROM transactions ORDER BY id ASC');
    const auditLogs = await exec.queryAll('SELECT * FROM audit_logs ORDER BY id DESC LIMIT 200');
    await this.withTransaction(async (tx) => {
      await this.insertAudit(tx, 'backup_exported', 'system', null, {
        customersCount: customers.length,
        transactionsCount: transactions.length,
      });
    });
    return {
      schemaVersion: 1,
      exportedAt: new Date().toISOString(),
      engine: this.mode,
      settings,
      customers,
      transactions,
      auditLogs,
    };
  }
}
