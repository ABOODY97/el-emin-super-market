import crypto from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import cors from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';

// Ephemeral HMAC key if no persistent secret is provided via env
const SESSION_SIGNING_SECRET =
  process.env.SESSION_SECRET ||
  process.env.PYTHON_SHARED_SECRET ||
  crypto.randomBytes(32).toString('hex');

const ACCESS_TOKEN = (process.env.ACCESS_TOKEN || '').trim();
const ACCESS_PIN = (process.env.ACCESS_PIN || '').trim();
const STRICT_FRAME_OPTIONS = process.env.STRICT_FRAME_OPTIONS === 'true';

export function isAccessGateEnabled(): boolean {
  return ACCESS_TOKEN.length > 0 || ACCESS_PIN.length > 0;
}

function timingSafeMatch(provided: string, expected: string): boolean {
  if (!expected || !provided) return false;
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expected, 'utf8');
  if (a.length !== b.length) return false;
  return crypto.timingSafeEqual(a, b);
}

/**
 * Generates an HMAC-signed short-lived token for CSRF or unlocked access sessions.
 */
function signPayload(purpose: 'csrf' | 'access', ttlSeconds: number): string {
  const nonce = crypto.randomBytes(16).toString('hex');
  const exp = Math.floor(Date.now() / 1000) + ttlSeconds;
  const payload = `${purpose}.${exp}.${nonce}`;
  const sig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payload)
    .digest('hex');
  return `${payload}.${sig}`;
}

function verifyPayload(token: string | undefined, expectedPurpose: 'csrf' | 'access'): boolean {
  if (!token || typeof token !== 'string') return false;
  const parts = token.split('.');
  if (parts.length !== 4) return false;
  const [purpose, expStr, nonce, sig] = parts;
  if (purpose !== expectedPurpose || !nonce || !sig) return false;
  const exp = Number.parseInt(expStr, 10);
  if (!Number.isFinite(exp) || exp < Math.floor(Date.now() / 1000)) return false;

  const payload = `${purpose}.${expStr}.${nonce}`;
  const expectedSig = crypto
    .createHmac('sha256', SESSION_SIGNING_SECRET)
    .update(payload)
    .digest('hex');
  return timingSafeMatch(sig, expectedSig);
}

export function issueCsrfToken(): string {
  return signPayload('csrf', 12 * 60 * 60); // 12 hours
}

export function issueAccessSessionToken(): string {
  return signPayload('access', 24 * 60 * 60); // 24 hours
}

export function verifyAccessCredential(provided: { token?: string; pin?: string }): boolean {
  if (!isAccessGateEnabled()) return true;
  if (ACCESS_TOKEN && provided.token && timingSafeMatch(provided.token.trim(), ACCESS_TOKEN)) {
    return true;
  }
  if (ACCESS_PIN && provided.pin && timingSafeMatch(provided.pin.trim(), ACCESS_PIN)) {
    return true;
  }
  return false;
}

/**
 * Helmet middleware enforcing strict CSP (zero unsafe-inline scripts),
 * X-Content-Type-Options, Referrer-Policy, and production X-Frame-Options.
 */
export function buildHelmetMiddleware() {
  const frameAncestors = STRICT_FRAME_OPTIONS
    ? ["'self'"]
    : ["'self'", 'https://*.google.com', 'https://*.googleusercontent.com'];

  return helmet({
    contentSecurityPolicy: {
      useDefaults: false,
      directives: {
        defaultSrc: ["'self'"],
        scriptSrc: ["'self'"],
        styleSrc: ["'self'", 'https://fonts.googleapis.com'],
        fontSrc: ["'self'", 'https://fonts.gstatic.com'],
        imgSrc: ["'self'", 'data:', 'blob:'],
        connectSrc: ["'self'"],
        manifestSrc: ["'self'"],
        workerSrc: ["'self'"],
        objectSrc: ["'none'"],
        baseUri: ["'self'"],
        formAction: ["'self'"],
        frameAncestors,
      },
    },
    frameguard: STRICT_FRAME_OPTIONS ? { action: 'sameorigin' } : false,
    referrerPolicy: { policy: 'no-referrer' },
    noSniff: true,
    crossOriginEmbedderPolicy: false,
    crossOriginResourcePolicy: { policy: 'same-origin' },
  });
}

function getAllowedHosts(req: Request): Set<string> {
  const hosts = new Set<string>();
  const rawHost = req.headers['x-forwarded-host'] || req.headers.host;
  if (typeof rawHost === 'string' && rawHost.trim()) {
    hosts.add(rawHost.split(',')[0].trim().toLowerCase());
  }
  if (process.env.APP_URL) {
    try {
      hosts.add(new URL(process.env.APP_URL).host.toLowerCase());
    } catch {
      // Ignore malformed APP_URL
    }
  }
  if (process.env.ALLOWED_ORIGINS) {
    for (const item of process.env.ALLOWED_ORIGINS.split(',')) {
      const trimmed = item.trim();
      if (!trimmed) continue;
      try {
        hosts.add(new URL(trimmed).host.toLowerCase());
      } catch {
        hosts.add(trimmed.toLowerCase());
      }
    }
  }
  return hosts;
}

/**
 * Strict same-origin CORS policy (never wildcard `*`).
 */
export function buildCorsMiddleware() {
  return cors((req, callback) => {
    const origin = req.headers.origin;
    if (!origin) {
      return callback(null, { origin: false });
    }
    try {
      const originHost = new URL(origin).host.toLowerCase();
      const allowedHosts = getAllowedHosts(req as Request);
      if (allowedHosts.has(originHost)) {
        return callback(null, {
          origin: true,
          methods: ['GET', 'POST', 'PATCH', 'PUT', 'DELETE'],
          allowedHeaders: ['Content-Type', 'X-CSRF-Token', 'Authorization', 'X-Requested-With'],
          credentials: false,
          maxAge: 600,
        });
      }
    } catch {
      // Invalid Origin URL
    }
    return callback(null, { origin: false });
  });
}

/**
 * CSRF protection tailored for no-login apps:
 * 1) Verifies Origin/Referer host matches same-origin host on all state-changing requests.
 * 2) Verifies signed X-CSRF-Token header issued by /api/security/session.
 */
export function csrfProtection(req: Request, res: Response, next: NextFunction) {
  const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
  if (safeMethods.has(req.method)) return next();

  // Allow unlock endpoint to validate Origin/Referer without requiring pre-existing unlock
  const allowedHosts = getAllowedHosts(req);
  const origin = req.headers.origin;
  const referer = req.headers.referer;

  if (typeof origin === 'string' && origin.trim() !== '') {
    try {
      const originHost = new URL(origin).host.toLowerCase();
      if (!allowedHosts.has(originHost)) {
        return res.status(403).json({
          error: 'تم رفض الطلب لأسباب أمنية (مصدر غير مصرح به).',
        });
      }
    } catch {
      return res.status(403).json({ error: 'ترويسة المصدر غير صالحة.' });
    }
  } else if (typeof referer === 'string' && referer.trim() !== '') {
    try {
      const refHost = new URL(referer).host.toLowerCase();
      if (!allowedHosts.has(refHost)) {
        return res.status(403).json({
          error: 'تم رفض الطلب لأسباب أمنية (مرجع غير مصرح به).',
        });
      }
    } catch {
      return res.status(403).json({ error: 'ترويسة المرجع غير صالحة.' });
    }
  }

  const csrfToken = req.headers['x-csrf-token'];
  if (typeof csrfToken !== 'string' || !verifyPayload(csrfToken, 'csrf')) {
    return res.status(403).json({
      error: 'انتهت صلاحية رمز الحماية (CSRF)، يرجى تحديث الصفحة والمحاولة مجددًا.',
      code: 'CSRF_INVALID',
    });
  }

  return next();
}

/**
 * Optional Secret Token / PIN Gate middleware.
 * Active only when ACCESS_TOKEN or ACCESS_PIN env var is configured.
 */
export function optionalAccessGate(req: Request, res: Response, next: NextFunction) {
  if (!isAccessGateEnabled()) return next();

  const authHeader = req.headers.authorization;
  if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (verifyPayload(bearer, 'access')) {
      return next();
    }
  }

  // Also allow direct ?token=... on GET exports if ACCESS_TOKEN is configured
  const queryToken = typeof req.query.token === 'string' ? req.query.token : '';
  if (req.method === 'GET' && ACCESS_TOKEN && timingSafeMatch(queryToken, ACCESS_TOKEN)) {
    return next();
  }

  return res.status(401).json({
    error: 'يتطلب هذا الدفتر رمز الوصول السري أو رمز PIN للدخول.',
    code: 'ACCESS_LOCKED',
  });
}

export const generalRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 300,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'تم تجاوز الحد المسموح من الطلبات مؤقتًا، يرجى الانتظار قليلًا.' },
});

export const writeRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 60,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'عدد عمليات التعديل مرتفع جدًا، يرجى الانتظار بضع دقائق.' },
});

export const aiRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 25,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'تم تجاوز حد طلبات المساعد الذكي مؤقتًا، حاول بعد قليل.' },
});

export const unlockRateLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  max: 15,
  standardHeaders: true,
  legacyHeaders: false,
  message: { error: 'تم تجاوز عدد محاولات إدخال الرمز، يرجى الانتظار 15 دقيقة.' },
});
