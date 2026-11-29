(() => {
  'use strict';

  const CURRENCY_META = {
    TRY: { symbol: '₺', name: 'ليرة تركية' },
    USD: { symbol: '$', name: 'دولار' },
    SAR: { symbol: 'ر.س', name: 'ريال' },
    JOD: { symbol: 'د.أ', name: 'دينار' },
    IQD: { symbol: 'د.ع', name: 'دينار عراقي' },
    EGP: { symbol: 'ج.م', name: 'جنيه' },
    EUR: { symbol: '€', name: 'يورو' },
  };

  // Application State (accessToken stays strictly in JS memory, never localStorage)
  const state = {
    csrfToken: '',
    accessToken: '',
    accessGateEnabled: false,
    settings: {
      storeName: 'سوبر ماركت البركة',
      currency: 'TRY',
      digitMode: 'en',
      timezone: 'Europe/Istanbul',
      overdueDays: 30,
    },
    activeTab: 'today',
    dayMode: 'single', // 'single' | 'all' | 'range'
    selectedDate: '',
    rangeFrom: '',
    rangeTo: '',
    daysPage: 1,
    loadedDays: [],
    hasMoreDays: false,
    customersFilter: 'all',
    customersSort: 'balance_desc',
    customersQuery: '',
    activeCustomerDetail: null,
    lastUndoableTxId: null,
    activityMode: 'tx',
    statsCache: null,
    deferredInstallPrompt: null,
  };

  // =========================================================================
  // Security Helpers (Strict XSS Prevention: prefer textContent + escapeHTML)
  // =========================================================================
  function escapeHTML(raw) {
    return String(raw ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function clearEl(el) {
    while (el.firstChild) {
      el.removeChild(el.firstChild);
    }
  }

  function createEl(tag, className, text) {
    const el = document.createElement(tag);
    if (className) el.className = className;
    if (text !== undefined && text !== null) el.textContent = String(text);
    return el;
  }

  // =========================================================================
  // Formatting Helpers (Currency, Arabic/English Digits, Timezone Dates)
  // =========================================================================
  function getDigitLocale() {
    return state.settings.digitMode === 'ar' ? 'ar-EG' : 'ar-SA-u-nu-latn';
  }

  function formatNumber(value, decimals = 2) {
    const num = Number(value || 0);
    const hasFraction = Math.abs(num - Math.trunc(num)) > 0.0001;
    try {
      return new Intl.NumberFormat(getDigitLocale(), {
        minimumFractionDigits: hasFraction ? decimals : 0,
        maximumFractionDigits: decimals,
      }).format(num);
    } catch {
      return num.toFixed(hasFraction ? decimals : 0);
    }
  }

  function formatMoney(cents) {
    const amount = Math.round(Number(cents || 0)) / 100;
    const sym = (CURRENCY_META[state.settings.currency] || CURRENCY_META.TRY).symbol;
    return `${formatNumber(amount, 2)} ${sym}`;
  }

  function formatInteger(n) {
    try {
      return new Intl.NumberFormat(getDigitLocale(), { maximumFractionDigits: 0 }).format(Number(n || 0));
    } catch {
      return String(n || 0);
    }
  }

  function getTodayLocalDateKey() {
    const tz = state.settings.timezone || 'Europe/Istanbul';
    try {
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: tz,
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date());
      const y = parts.find((p) => p.type === 'year')?.value || '2026';
      const m = parts.find((p) => p.type === 'month')?.value || '01';
      const d = parts.find((p) => p.type === 'day')?.value || '01';
      return `${y}-${m}-${d}`;
    } catch {
      return new Date().toISOString().slice(0, 10);
    }
  }

  function shiftDateKey(dateKey, deltaDays) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d + deltaDays));
    const yy = dt.getUTCFullYear();
    const mm = String(dt.getUTCMonth() + 1).padStart(2, '0');
    const dd = String(dt.getUTCDate()).padStart(2, '0');
    return `${yy}-${mm}-${dd}`;
  }

  function formatArabicDayHeading(dateKey) {
    const [y, m, d] = dateKey.split('-').map(Number);
    const dt = new Date(Date.UTC(y, m - 1, d, 12, 0, 0));
    try {
      const formatted = new Intl.DateTimeFormat(getDigitLocale(), {
        timeZone: 'UTC',
        weekday: 'long',
        day: 'numeric',
        month: 'long',
        year: 'numeric',
      }).format(dt);
      const todayKey = getTodayLocalDateKey();
      if (dateKey === todayKey) return `اليوم · ${formatted}`;
      if (dateKey === shiftDateKey(todayKey, -1)) return `أمس · ${formatted}`;
      return formatted;
    } catch {
      return dateKey;
    }
  }

  function formatLocalTime(isoUtc) {
    try {
      return new Intl.DateTimeFormat(getDigitLocale(), {
        timeZone: state.settings.timezone || 'Europe/Istanbul',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(isoUtc));
    } catch {
      return isoUtc.slice(11, 16);
    }
  }

  function formatLocalDateTime(isoUtc) {
    try {
      return new Intl.DateTimeFormat(getDigitLocale(), {
        timeZone: state.settings.timezone || 'Europe/Istanbul',
        day: 'numeric',
        month: 'short',
        year: 'numeric',
        hour: '2-digit',
        minute: '2-digit',
        hour12: true,
      }).format(new Date(isoUtc));
    } catch {
      return isoUtc;
    }
  }

  /**
   * Produces a YYYY-MM-DDTHH:mm string in the browser's local timezone for <input type="datetime-local">.
   */
  function getNowDateTimeLocalValue() {
    const now = new Date();
    const pad = (n) => String(n).padStart(2, '0');
    return `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}T${pad(now.getHours())}:${pad(now.getMinutes())}`;
  }

  function syncDateTimeInputMax(inputEl) {
    if (!inputEl) return;
    const nowVal = getNowDateTimeLocalValue();
    inputEl.max = nowVal;
    if (!inputEl.value) {
      inputEl.value = nowVal;
    }
  }

  function dateTimeLocalToIsoUtc(localVal) {
    if (!localVal) return new Date().toISOString();
    const parsed = new Date(localVal);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toISOString();
  }

  function parseNumericInput(raw) {
    const normalized = String(raw || '')
      .trim()
      .replace(/[٠-٩]/g, (d) => String(d.charCodeAt(0) - 0x0660))
      .replace(/[۰-۹]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
      .replace(/[٫,]/g, '.');
    return normalized;
  }

  // =========================================================================
  // Toast & API Layer (with CSRF + Optional Bearer Token)
  // =========================================================================
  function showToast(message, type = 'info') {
    const region = document.getElementById('toast-region');
    if (!region) return;
    const toast = createEl('div', `toast ${type === 'error' ? 'toast-error' : type === 'success' ? 'toast-success' : ''}`);
    toast.textContent = message;
    region.appendChild(toast);
    setTimeout(() => {
      toast.remove();
    }, 4200);
  }

  async function refreshSecuritySession() {
    const res = await fetch('/api/security/session', { cache: 'no-store' });
    if (!res.ok) throw new Error('تعذر تهيئة جلسة الأمان');
    const data = await res.json();
    state.csrfToken = data.csrfToken || '';
    state.accessGateEnabled = Boolean(data.accessGateEnabled);
    return data;
  }

  async function apiRequest(url, options = {}) {
    const method = (options.method || 'GET').toUpperCase();
    const headers = new Headers(options.headers || {});
    headers.set('X-Requested-With', 'XMLHttpRequest');

    if (state.accessToken) {
      headers.set('Authorization', `Bearer ${state.accessToken}`);
    }
    if (method !== 'GET' && method !== 'HEAD') {
      if (!state.csrfToken) {
        await refreshSecuritySession();
      }
      headers.set('X-CSRF-Token', state.csrfToken);
      if (options.body && !headers.has('Content-Type')) {
        headers.set('Content-Type', 'application/json');
      }
    }

    const res = await fetch(url, {
      ...options,
      method,
      headers,
    });

    const contentType = res.headers.get('content-type') || '';
    let data = null;
    if (contentType.includes('application/json')) {
      data = await res.json();
    }

    if (res.status === 401 && data?.code === 'ACCESS_LOCKED') {
      openAccessGate();
      throw new Error(data.error || 'مطلوب رمز الوصول السري.');
    }

    if (res.status === 403 && data?.code === 'CSRF_INVALID' && !options._retried) {
      await refreshSecuritySession();
      return apiRequest(url, { ...options, _retried: true });
    }

    if (!res.ok) {
      throw new Error(data?.error || 'حدث خطأ أثناء تنفيذ الطلب.');
    }

    return data;
  }

  async function downloadProtectedFile(url, fallbackFilename) {
    try {
      const headers = new Headers();
      if (state.accessToken) {
        headers.set('Authorization', `Bearer ${state.accessToken}`);
      }
      const res = await fetch(url, { headers });
      if (!res.ok) {
        let msg = 'تعذر تحميل الملف.';
        try {
          const errJson = await res.json();
          if (errJson?.error) msg = errJson.error;
        } catch {
          // ignore
        }
        throw new Error(msg);
      }
      const blob = await res.blob();
      const dlUrl = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = dlUrl;
      a.download = fallbackFilename;
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(dlUrl), 1500);
      showToast('تم تنزيل الملف بنجاح.', 'success');
    } catch (err) {
      showToast(err.message || 'تعذر تنزيل الملف.', 'error');
    }
  }

  // =========================================================================
  // Theme (Light / Dark Mode)
  // =========================================================================
  function initTheme() {
    const saved = localStorage.getItem('daftar_theme');
    const prefersDark = window.matchMedia && window.matchMedia('(prefers-color-scheme: dark)').matches;
    applyTheme(saved || (prefersDark ? 'dark' : 'light'));
  }

  function applyTheme(theme) {
    const effective = theme === 'dark' ? 'dark' : 'light';
    document.documentElement.setAttribute('data-theme', effective);
    localStorage.setItem('daftar_theme', effective);
    const moon = document.getElementById('icon-moon');
    const sun = document.getElementById('icon-sun');
    if (moon && sun) {
      moon.classList.toggle('hidden', effective === 'dark');
      sun.classList.toggle('hidden', effective !== 'dark');
    }
    const metaTheme = document.querySelector('meta[name="theme-color"]');
    if (metaTheme) {
      metaTheme.setAttribute('content', effective === 'dark' ? '#0B1120' : '#0F172A');
    }
  }

  // =========================================================================
  // Optional Access Gate (Secret Link Token / PIN)
  // =========================================================================
  function openAccessGate() {
    document.getElementById('access-gate')?.classList.remove('hidden');
  }

  function closeAccessGate() {
    document.getElementById('access-gate')?.classList.add('hidden');
  }

  async function tryAutoUnlockFromUrl() {
    const params = new URLSearchParams(window.location.search);
    const urlToken = params.get('token');
    if (!urlToken) return false;
    try {
      const data = await apiRequest('/api/security/unlock', {
        method: 'POST',
        body: JSON.stringify({ token: urlToken }),
      });
      if (data?.accessToken) {
        state.accessToken = data.accessToken;
        // Remove raw token from address bar for privacy
        params.delete('token');
        const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}${window.location.hash}`;
        window.history.replaceState({}, '', nextUrl);
        return true;
      }
    } catch {
      return false;
    }
    return false;
  }

  // =========================================================================
  // Navigation & Tabs
  // =========================================================================
  function switchTab(tabName) {
    state.activeTab = tabName;
    document.querySelectorAll('.tab-panel').forEach((panel) => {
      panel.classList.toggle('active', panel.id === `tab-${tabName}`);
    });
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      const isActive = btn.getAttribute('data-tab') === tabName;
      btn.classList.toggle('active', isActive);
      if (isActive) btn.setAttribute('aria-current', 'page');
      else btn.removeAttribute('aria-current');
    });

    if (tabName === 'today') {
      loadDaysFeed(true);
    } else if (tabName === 'customers') {
      loadCustomersList();
    } else if (tabName === 'analytics') {
      loadAnalyticsView();
    } else if (tabName === 'settings') {
      populateSettingsForm();
    }
  }

  // =========================================================================
  // Settings & KPI Loading
  // =========================================================================
  async function loadSettings() {
    const data = await apiRequest('/api/settings');
    if (data?.settings) {
      state.settings = data.settings;
    }
    const sym = (CURRENCY_META[state.settings.currency] || CURRENCY_META.TRY).symbol;
    const currLabel = document.getElementById('debt-currency-label');
    if (currLabel) currLabel.textContent = sym;

    const tzLabel = document.getElementById('ledger-timezone-label');
    if (tzLabel) tzLabel.textContent = `التوقيت المحلي: ${state.settings.timezone}`;

    const storeLabel = document.getElementById('kpi-store-name');
    if (storeLabel) storeLabel.textContent = state.settings.storeName;

    const gateStatus = document.getElementById('security-gate-status');
    if (gateStatus && data?.meta) {
      gateStatus.textContent = data.meta.accessGateEnabled
        ? `الوصول محمي حاليًا برمز سري (${data.meta.dbEngine === 'postgres' ? 'PostgreSQL' : 'SQLite'}).`
        : `الوصول مفتوح لحاملي الرابط · قاعدة البيانات: ${data.meta.dbEngine === 'postgres' ? 'PostgreSQL' : 'SQLite'} · تقارير Python: ${data.meta.pythonMode === 'microservice' ? 'خدمة مستقلة' : 'محلي'}. لتفعيل رمز سري أضف ACCESS_TOKEN أو ACCESS_PIN في متغيرات البيئة.`;
    }
  }

  function populateSettingsForm() {
    const s = state.settings;
    const setVal = (id, val) => {
      const el = document.getElementById(id);
      if (el) el.value = String(val ?? '');
    };
    setVal('setting-store-name', s.storeName);
    setVal('setting-currency', s.currency);
    setVal('setting-digit-mode', s.digitMode);
    setVal('setting-timezone', s.timezone);
    setVal('setting-overdue-days', s.overdueDays);
  }

  async function loadStats() {
    const stats = await apiRequest('/api/stats');
    state.statsCache = stats;

    document.getElementById('kpi-total-market').textContent = formatMoney(stats.totalMarketDebtCents);
    document.getElementById('kpi-today-debt').textContent = formatMoney(stats.todayDebtCents);
    document.getElementById('kpi-today-count').textContent = `${formatInteger(stats.todayTransactionsCount)} عملية اليوم`;
    document.getElementById('kpi-today-payment').textContent = formatMoney(stats.todayPaymentCents);
    document.getElementById('kpi-today-net').textContent = `الصافي: ${formatMoney(stats.todayNetCents)}`;
    document.getElementById('kpi-active-debtors').textContent = formatInteger(stats.activeDebtorsCount);

    const overdueText =
      stats.overdueCount > 0
        ? `${formatInteger(stats.overdueCount)} متأخر (+${formatInteger(state.settings.overdueDays)} يوم)`
        : 'لا توجد ديون متأخرة';
    const overdueEl = document.getElementById('kpi-overdue-summary');
    overdueEl.textContent = overdueText;
    overdueEl.classList.toggle('text-debt', stats.overdueCount > 0);
  }

  // =========================================================================
  // Day-by-Day Ledger Rendering (Zero innerHTML for user data!)
  // =========================================================================
  function buildTransactionRow(tx, showCustomerName = true) {
    const li = createEl('li', 'tx-row');

    const main = createEl('div', 'tx-main');
    const topLine = createEl('div', 'tx-top-line');

    if (showCustomerName) {
      const custBtn = createEl('button', 'tx-customer-btn', tx.customerName);
      custBtn.type = 'button';
      custBtn.addEventListener('click', () => openCustomerDetail(tx.customerId));
      topLine.appendChild(custBtn);
    }

    const typeLabel = createEl(
      'span',
      `tx-type-label ${tx.type === 'debt' ? 'text-debt' : 'text-payment'}`,
      tx.type === 'debt' ? 'دين' : 'تسديد'
    );
    topLine.appendChild(typeLabel);
    main.appendChild(topLine);

    const meta = createEl('div', 'tx-meta');
    meta.appendChild(createEl('span', 'num', formatLocalTime(tx.occurredAt)));
    if (tx.note) {
      meta.appendChild(createEl('span', '', '·'));
      meta.appendChild(createEl('span', '', tx.note));
    }
    if (!showCustomerName) {
      meta.appendChild(createEl('span', '', '·'));
      meta.appendChild(createEl('span', 'num', `الرصيد بعد العملية: ${formatMoney(tx.balanceAfterCents)}`));
    }
    main.appendChild(meta);

    const right = createEl('div', 'tx-right');
    const sign = tx.type === 'debt' ? '+' : '−';
    const amt = createEl(
      'span',
      `tx-amount num ltr-isolate ${tx.type === 'debt' ? 'text-debt' : 'text-payment'}`,
      `${sign}${formatMoney(tx.amountCents)}`
    );
    right.appendChild(amt);

    if (tx.canUndo) {
      const undoBtn = createEl('button', 'text-btn', 'تراجع');
      undoBtn.type = 'button';
      undoBtn.setAttribute('aria-label', `التراجع عن عملية ${tx.customerName}`);
      undoBtn.addEventListener('click', () => handleUndoTransaction(tx.id));
      right.appendChild(undoBtn);
    }

    li.appendChild(main);
    li.appendChild(right);
    return li;
  }

  function renderDayGroups(container, days, options = {}) {
    const { showCustomerName = true, emptyTitle = 'لا توجد عمليات مسجلة في هذا اليوم', emptyDesc = 'أضف دينًا أو تسديدًا جديدًا ليظهر هنا فورًا.' } = options;
    clearEl(container);

    if (!days || days.length === 0) {
      const empty = createEl('div', 'empty-state');
      empty.appendChild(createEl('strong', '', emptyTitle));
      empty.appendChild(createEl('span', '', emptyDesc));
      container.appendChild(empty);
      return;
    }

    for (const day of days) {
      const group = createEl('article', 'day-group');

      const header = createEl('div', 'day-group-header');
      header.appendChild(createEl('h3', 'day-group-title', formatArabicDayHeading(day.date)));

      const totals = createEl('div', 'day-group-totals num');
      totals.appendChild(createEl('span', 'text-debt', `ديون: ${formatMoney(day.totalDebtCents)}`));
      totals.appendChild(createEl('span', '', '·'));
      totals.appendChild(createEl('span', 'text-payment', `تسديد: ${formatMoney(day.totalPaymentCents)}`));
      totals.appendChild(createEl('span', '', '·'));
      totals.appendChild(createEl('span', '', `الصافي: ${formatMoney(day.netCents)}`));
      header.appendChild(totals);

      const list = createEl('ul', 'tx-list');
      for (const tx of day.transactions) {
        list.appendChild(buildTransactionRow(tx, showCustomerName));
      }

      group.appendChild(header);
      group.appendChild(list);
      container.appendChild(group);
    }
  }

  async function loadDaysFeed(reset = true) {
    const feedEl = document.getElementById('days-feed');
    const pagBar = document.getElementById('days-pagination');
    const summaryBar = document.getElementById('period-summary-bar');

    if (reset) {
      state.daysPage = 1;
      state.loadedDays = [];
      clearEl(feedEl);
      for (let i = 0; i < 3; i += 1) {
        feedEl.appendChild(createEl('div', 'skeleton-row'));
      }
    }

    let url = '/api/debts/by-day';
    const params = new URLSearchParams();

    if (state.dayMode === 'single') {
      if (!state.selectedDate) state.selectedDate = getTodayLocalDateKey();
      params.set('date', state.selectedDate);
    } else if (state.dayMode === 'range') {
      if (!state.rangeFrom || !state.rangeTo) {
        const today = getTodayLocalDateKey();
        state.rangeTo = today;
        state.rangeFrom = shiftDateKey(today, -6);
        document.getElementById('range-from').value = state.rangeFrom;
        document.getElementById('range-to').value = state.rangeTo;
      }
      params.set('from', state.rangeFrom);
      params.set('to', state.rangeTo);
      params.set('page', String(state.daysPage));
      params.set('limit', '10');
    } else {
      params.set('page', String(state.daysPage));
      params.set('limit', '7');
    }

    url = `${url}?${params.toString()}`;

    try {
      const data = await apiRequest(url);
      if (reset) {
        state.loadedDays = data.days || [];
      } else {
        state.loadedDays = [...state.loadedDays, ...(data.days || [])];
      }
      state.hasMoreDays = Boolean(data.pagination?.hasMore);

      const showPeriodSummary = state.dayMode === 'range' || state.dayMode === 'all';
      summaryBar.classList.toggle('hidden', !showPeriodSummary);
      if (showPeriodSummary && data.summary) {
        document.getElementById('period-debt').textContent = formatMoney(data.summary.totalDebtCents);
        document.getElementById('period-payment').textContent = formatMoney(data.summary.totalPaymentCents);
        document.getElementById('period-net').textContent = formatMoney(data.summary.netCents);
      }

      renderDayGroups(feedEl, state.loadedDays, {
        showCustomerName: true,
        emptyTitle:
          state.dayMode === 'single'
            ? `لا توجد عمليات في يوم ${formatArabicDayHeading(state.selectedDate)}`
            : 'لا توجد عمليات في هذه الفترة',
        emptyDesc: 'يمكنك تسجيل دين جديد من النموذج أو اختيار يوم آخر من التقويم.',
      });

      pagBar.classList.toggle('hidden', !state.hasMoreDays);
    } catch (err) {
      clearEl(feedEl);
      const errBox = createEl('div', 'empty-state');
      errBox.appendChild(createEl('strong', 'text-debt', 'تعذر تحميل سجل الأيام'));
      errBox.appendChild(createEl('span', '', err.message));
      feedEl.appendChild(errBox);
    }
  }

  function setDayMode(mode) {
    state.dayMode = mode;
    document.querySelectorAll('[data-day-mode]').forEach((btn) => {
      const active = btn.getAttribute('data-day-mode') === mode;
      btn.classList.toggle('active', active);
      btn.setAttribute('aria-selected', String(active));
    });
    document.getElementById('single-day-controls')?.classList.toggle('hidden', mode !== 'single');
    document.getElementById('range-day-controls')?.classList.toggle('hidden', mode !== 'range');
    loadDaysFeed(true);
  }

  // =========================================================================
  // Customers Directory & Live Search (300ms Debounce)
  // =========================================================================
  let customerSearchTimer = null;

  async function loadCustomersList() {
    const listEl = document.getElementById('customers-list');
    const countEl = document.getElementById('customers-count-meta');
    clearEl(listEl);
    listEl.appendChild(createEl('div', 'skeleton-row'));
    listEl.appendChild(createEl('div', 'skeleton-row'));

    const params = new URLSearchParams();
    if (state.customersQuery.trim()) params.set('q', state.customersQuery.trim());
    params.set('sort', state.customersSort);
    params.set('filter', state.customersFilter);

    try {
      const data = await apiRequest(`/api/customers?${params.toString()}`);
      const customers = data.customers || [];
      countEl.textContent = `${formatInteger(customers.length)} زبون مطابق للعرض الحالي`;
      clearEl(listEl);

      if (customers.length === 0) {
        const empty = createEl('div', 'empty-state');
        empty.appendChild(createEl('strong', '', 'لا يوجد زبائن مطابقون للبحث'));
        empty.appendChild(createEl('span', '', 'جرّب تعديل نص البحث أو اختيار تصنيف آخر.'));
        listEl.appendChild(empty);
        return;
      }

      for (const c of customers) {
        const row = createEl('div', 'customer-row');

        const info = createEl('div', 'customer-row-info');
        const titleRow = createEl('div', 'customer-row-title');

        const nameBtn = createEl('button', 'tx-customer-btn', c.name);
        nameBtn.type = 'button';
        nameBtn.addEventListener('click', () => openCustomerDetail(c.id));
        titleRow.appendChild(nameBtn);

        if (c.isOverdue) {
          titleRow.appendChild(
            createEl('span', 'tx-type-label text-debt', `متأخر منذ ${formatInteger(c.daysSinceLastPayment)} يوم`)
          );
        }
        if (c.isOverCreditLimit) {
          titleRow.appendChild(createEl('span', 'tx-type-label text-warning', 'تجاوز الحد الائتماني'));
        }
        if (c.balanceCents === 0) {
          titleRow.appendChild(createEl('span', 'tx-type-label text-payment', 'مسدَّد بالكامل'));
        }

        const meta = createEl('div', 'customer-row-meta');
        if (c.phone) {
          const phoneSpan = createEl('span', 'num ltr-isolate', c.phone);
          phoneSpan.setAttribute('dir', 'ltr');
          meta.appendChild(phoneSpan);
          meta.appendChild(createEl('span', '', '·'));
        }
        if (c.creditLimitCents !== null) {
          meta.appendChild(createEl('span', 'num', `الحد: ${formatMoney(c.creditLimitCents)}`));
          meta.appendChild(createEl('span', '', '·'));
        }
        meta.appendChild(
          createEl(
            'span',
            '',
            c.lastTransactionAt ? `آخر حركة: ${formatLocalDateTime(c.lastTransactionAt)}` : 'بدون عمليات'
          )
        );

        info.appendChild(titleRow);
        info.appendChild(meta);

        const actions = createEl('div', 'customer-row-actions');
        const bal = createEl(
          'span',
          `customer-balance-amount num ${c.balanceCents > 0 ? 'text-debt' : 'text-payment'}`,
          formatMoney(c.balanceCents)
        );
        actions.appendChild(bal);

        const openBtn = createEl('button', 'btn btn-secondary btn-sm', 'كشف الحساب');
        openBtn.type = 'button';
        openBtn.setAttribute('aria-label', `عرض كشف حساب ${c.name}`);
        openBtn.addEventListener('click', () => openCustomerDetail(c.id));
        actions.appendChild(openBtn);

        if (c.balanceCents > 0) {
          const payBtn = createEl('button', 'btn btn-payment btn-sm', 'تسديد');
          payBtn.type = 'button';
          payBtn.setAttribute('aria-label', `تسجيل تسديد للزبون ${c.name}`);
          payBtn.addEventListener('click', () => openCustomerDetail(c.id, true));
          actions.appendChild(payBtn);
        }

        row.appendChild(info);
        row.appendChild(actions);
        listEl.appendChild(row);
      }
    } catch (err) {
      clearEl(listEl);
      const errEl = createEl('div', 'empty-state');
      errEl.appendChild(createEl('strong', 'text-debt', 'تعذر تحميل قائمة الزبائن'));
      errEl.appendChild(createEl('span', '', err.message));
      listEl.appendChild(errEl);
    }
  }

  // =========================================================================
  // Autocomplete Suggestions for Quick Debt Input
  // =========================================================================
  let suggestTimer = null;

  async function fetchCustomerSuggestions(query) {
    const box = document.getElementById('customer-suggestions');
    if (!query || query.trim().length < 1) {
      box.classList.add('hidden');
      clearEl(box);
      return;
    }
    try {
      const data = await apiRequest(`/api/customers/suggestions?q=${encodeURIComponent(query.trim())}`);
      const list = data.suggestions || [];
      clearEl(box);
      if (list.length === 0) {
        box.classList.add('hidden');
        return;
      }
      for (const item of list) {
        const btn = createEl('button', 'suggestion-item');
        btn.type = 'button';
        btn.setAttribute('role', 'option');
        btn.appendChild(createEl('span', '', item.name));
        btn.appendChild(
          createEl(
            'span',
            `small-text num ${item.balanceCents > 0 ? 'text-debt' : 'text-payment'}`,
            `الرصيد: ${formatMoney(item.balanceCents)}`
          )
        );
        btn.addEventListener('click', () => {
          document.getElementById('debt-customer-name').value = item.name;
          box.classList.add('hidden');
          document.getElementById('debt-amount').focus();
        });
        box.appendChild(btn);
      }
      box.classList.remove('hidden');
    } catch {
      box.classList.add('hidden');
    }
  }

  // =========================================================================
  // Add Debt Form Submission
  // =========================================================================
  async function handleDebtFormSubmit(e) {
    e.preventDefault();
    const errEl = document.getElementById('debt-form-error');
    const submitBtn = document.getElementById('btn-submit-debt');
    errEl.classList.add('hidden');

    const nameVal = document.getElementById('debt-customer-name').value.trim();
    const amountRaw = parseNumericInput(document.getElementById('debt-amount').value);
    const noteVal = document.getElementById('debt-note').value.trim();
    const phoneVal = document.getElementById('debt-phone').value.trim();
    const limitRaw = parseNumericInput(document.getElementById('debt-credit-limit').value);
    const occurredVal = document.getElementById('debt-occurred-at').value;

    if (nameVal.length < 2 || nameVal.length > 60) {
      errEl.textContent = 'اسم الزبون يجب أن يكون بين حرفين و60 حرفًا.';
      errEl.classList.remove('hidden');
      return;
    }

    if (!/^\d+(?:\.\d{1,2})?$/.test(amountRaw) || Number(amountRaw) <= 0) {
      errEl.textContent = 'يرجى إدخال مبلغ صحيح أكبر من صفر.';
      errEl.classList.remove('hidden');
      return;
    }

    const isoOccurred = dateTimeLocalToIsoUtc(occurredVal);
    if (!isoOccurred) {
      errEl.textContent = 'التاريخ والوقت المدخلان غير صالحين.';
      errEl.classList.remove('hidden');
      return;
    }

    if (Date.parse(isoOccurred) > Date.now() + 2 * 60 * 1000) {
      errEl.textContent = 'لا يُسمح بإدخال تاريخ أو وقت في المستقبل.';
      errEl.classList.remove('hidden');
      return;
    }

    submitBtn.disabled = true;
    try {
      const payload = {
        customerName: nameVal,
        amount: amountRaw,
        note: noteVal,
        occurredAt: isoOccurred,
      };
      if (phoneVal) payload.phone = phoneVal;
      if (limitRaw) payload.creditLimit = limitRaw;

      const res = await apiRequest('/api/debts', {
        method: 'POST',
        body: JSON.stringify(payload),
      });

      // Display live Old + Added = New breakdown
      const confBox = document.getElementById('debt-confirmation');
      document.getElementById('conf-customer-name').textContent = res.isNewCustomer
        ? `تم إنشاء زبون جديد: ${res.customer.name}`
        : `تم تحديث رصيد: ${res.customer.name}`;
      document.getElementById('conf-equation').textContent =
        `الدين القديم (${formatMoney(res.previousBalanceCents)}) + المضاف (${formatMoney(res.addedCents)}) = الإجمالي الجديد (${formatMoney(res.newBalanceCents)})`;

      const warnEl = document.getElementById('conf-warning');
      if (res.creditLimitExceeded && res.customer.creditLimitCents !== null) {
        warnEl.textContent = `تنبيه: تجاوز الزبون الحد الائتماني المحدد (${formatMoney(res.customer.creditLimitCents)}).`;
        warnEl.classList.remove('hidden');
      } else {
        warnEl.classList.add('hidden');
      }
      state.lastUndoableTxId = res.transaction.id;
      confBox.classList.remove('hidden');

      // Reset inputs & refresh timestamp
      document.getElementById('debt-amount').value = '';
      document.getElementById('debt-note').value = '';
      document.getElementById('debt-phone').value = '';
      document.getElementById('debt-credit-limit').value = '';
      document.getElementById('debt-occurred-at').value = getNowDateTimeLocalValue();
      syncDateTimeInputMax(document.getElementById('debt-occurred-at'));

      // Jump day view to the recorded day if viewing single day
      if (state.dayMode === 'single' && res.transaction?.localDate) {
        state.selectedDate = res.transaction.localDate;
        document.getElementById('single-day-picker').value = state.selectedDate;
      }

      showToast('تم تسجيل الدين وتحديث الرصيد بنجاح.', 'success');
      await Promise.all([loadStats(), loadDaysFeed(true)]);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    } finally {
      submitBtn.disabled = false;
    }
  }

  async function handleUndoTransaction(txId) {
    try {
      await apiRequest(`/api/transactions/${txId}/undo`, { method: 'POST' });
      showToast('تم التراجع عن العملية وإعادة الرصيد السابق.', 'success');
      if (state.lastUndoableTxId === txId) {
        document.getElementById('debt-confirmation')?.classList.add('hidden');
        state.lastUndoableTxId = null;
      }
      await Promise.all([loadStats(), loadDaysFeed(true)]);
      if (state.activeTab === 'customers') await loadCustomersList();
      if (state.activeCustomerDetail) {
        await openCustomerDetail(state.activeCustomerDetail.customer.id);
      }
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // =========================================================================
  // Customer Detail Modal, Payment, Statement Copy/WhatsApp & Soft Delete
  // =========================================================================
  function buildCustomerStatementText(detail) {
    const c = detail.customer;
    const lines = [
      `كشف حساب — ${state.settings.storeName}`,
      `الزبون: ${c.name}`,
      `الرصيد الحالي المستحق: ${formatMoney(c.balanceCents)}`,
      `تاريخ الكشف: ${formatLocalDateTime(new Date().toISOString())}`,
      '────────────────',
    ];
    const recent = (detail.transactions || []).slice(0, 15);
    if (recent.length === 0) {
      lines.push('لا توجد عمليات مسجلة.');
    } else {
      for (const tx of recent) {
        const label = tx.type === 'debt' ? 'دين' : 'تسديد';
        const sign = tx.type === 'debt' ? '+' : '−';
        const notePart = tx.note ? ` — ${tx.note}` : '';
        lines.push(`• ${tx.localDate} (${formatLocalTime(tx.occurredAt)}): ${label} ${sign}${formatMoney(tx.amountCents)}${notePart}`);
      }
    }
    lines.push('────────────────');
    lines.push(`الإجمالي المتبقي: ${formatMoney(c.balanceCents)}`);
    return lines.join('\n');
  }

  function buildWhatsAppUrl(phone, text) {
    const cleanPhone = String(phone || '').replace(/[^\d]/g, '');
    const encoded = encodeURIComponent(text);
    return cleanPhone ? `https://wa.me/${cleanPhone}?text=${encoded}` : `https://wa.me/?text=${encoded}`;
  }

  async function openCustomerDetail(customerId, focusPayment = false) {
    const modal = document.getElementById('customer-modal');
    const historyEl = document.getElementById('modal-customer-history');
    document.getElementById('archive-confirm-box').classList.add('hidden');
    document.getElementById('edit-customer-form').classList.add('hidden');
    document.getElementById('payment-form-error').classList.add('hidden');
    modal.classList.remove('hidden');

    clearEl(historyEl);
    historyEl.appendChild(createEl('div', 'skeleton-row'));

    try {
      const detail = await apiRequest(`/api/customers/${customerId}`);
      state.activeCustomerDetail = detail;
      const c = detail.customer;

      document.getElementById('modal-customer-name').textContent = c.name;
      const metaEl = document.getElementById('modal-customer-meta');
      clearEl(metaEl);
      const appendMetaSep = () => {
        if (metaEl.childNodes.length > 0) {
          metaEl.appendChild(document.createTextNode(' · '));
        }
      };
      if (c.phone) {
        metaEl.appendChild(document.createTextNode('هاتف: '));
        const phoneSpan = createEl('span', 'num ltr-isolate', c.phone);
        phoneSpan.setAttribute('dir', 'ltr');
        metaEl.appendChild(phoneSpan);
      }
      if (c.creditLimitCents !== null) {
        appendMetaSep();
        metaEl.appendChild(document.createTextNode(`الحد الائتماني: ${formatMoney(c.creditLimitCents)}`));
      }
      appendMetaSep();
      metaEl.appendChild(document.createTextNode(`عدد العمليات: ${formatInteger(detail.transactions.length)}`));

      const balEl = document.getElementById('modal-customer-balance');
      balEl.textContent = formatMoney(c.balanceCents);
      balEl.className = `balance-hero num ${c.balanceCents > 0 ? 'text-debt' : 'text-payment'}`;

      document.getElementById('modal-total-debts').textContent = formatMoney(detail.totalDebtEverCents);
      document.getElementById('modal-total-paid').textContent = formatMoney(detail.totalPaidEverCents);

      const alerts = [];
      if (c.isOverdue) alerts.push(`تنبيه تأخير: لم يُسدد منذ ${formatInteger(c.daysSinceLastPayment)} يوم`);
      if (c.isOverCreditLimit) alerts.push('تنبيه: تجاوز الحد الائتماني المسموح');
      const alertEl = document.getElementById('modal-customer-alerts');
      if (alerts.length > 0) {
        alertEl.textContent = alerts.join(' · ');
        alertEl.className = 'small-text text-debt';
        alertEl.classList.remove('hidden');
      } else {
        alertEl.classList.add('hidden');
      }

      // Wire WhatsApp link safely (no window.open)
      const statementText = buildCustomerStatementText(detail);
      document.getElementById('btn-whatsapp-statement').setAttribute('href', buildWhatsAppUrl(c.phone, statementText));

      // Populate Edit Form
      document.getElementById('edit-customer-name').value = c.name;
      document.getElementById('edit-customer-phone').value = c.phone || '';
      document.getElementById('edit-customer-limit').value =
        c.creditLimitCents !== null ? String(c.creditLimitCents / 100) : '';

      // Payment form readiness
      const payForm = document.getElementById('payment-form');
      payForm.classList.toggle('hidden', c.balanceCents <= 0);
      document.getElementById('payment-amount').value = '';
      document.getElementById('payment-note').value = '';
      const payDt = document.getElementById('payment-occurred-at');
      payDt.value = getNowDateTimeLocalValue();
      syncDateTimeInputMax(payDt);

      renderDayGroups(historyEl, detail.groupedByDay, {
        showCustomerName: false,
        emptyTitle: 'لا توجد عمليات لهذا الزبون',
        emptyDesc: 'ستظهر جميع الديون والدفعات مجمّعة حسب اليوم هنا.',
      });

      if (focusPayment && c.balanceCents > 0) {
        document.getElementById('payment-amount').focus();
      }
    } catch (err) {
      showToast(err.message, 'error');
      modal.classList.add('hidden');
    }
  }

  function closeCustomerModal() {
    document.getElementById('customer-modal')?.classList.add('hidden');
    state.activeCustomerDetail = null;
  }

  async function submitPayment(fullSettlement = false) {
    if (!state.activeCustomerDetail) return;
    const customer = state.activeCustomerDetail.customer;
    const errEl = document.getElementById('payment-form-error');
    errEl.classList.add('hidden');

    const amountRaw = parseNumericInput(document.getElementById('payment-amount').value);
    const noteVal = document.getElementById('payment-note').value.trim();
    const occurredVal = document.getElementById('payment-occurred-at').value;

    if (!fullSettlement && (!/^\d+(?:\.\d{1,2})?$/.test(amountRaw) || Number(amountRaw) <= 0)) {
      errEl.textContent = 'يرجى إدخال مبلغ تسديد صحيح أكبر من صفر.';
      errEl.classList.remove('hidden');
      return;
    }

    const isoOccurred = dateTimeLocalToIsoUtc(occurredVal);
    if (!isoOccurred || Date.parse(isoOccurred) > Date.now() + 2 * 60 * 1000) {
      errEl.textContent = 'تاريخ ووقت الدفعة غير صالح أو في المستقبل.';
      errEl.classList.remove('hidden');
      return;
    }

    try {
      const res = await apiRequest(`/api/customers/${customer.id}/payments`, {
        method: 'POST',
        body: JSON.stringify({
          amount: fullSettlement ? customer.balanceCents / 100 : amountRaw,
          note: noteVal,
          occurredAt: isoOccurred,
          fullSettlement,
        }),
      });
      showToast(
        `تم تسجيل تسديد ${formatMoney(res.paidCents)} — المتبقي: ${formatMoney(res.newBalanceCents)}`,
        'success'
      );
      await Promise.all([
        openCustomerDetail(customer.id),
        loadStats(),
        loadDaysFeed(true),
        state.activeTab === 'customers' ? loadCustomersList() : Promise.resolve(),
      ]);
    } catch (err) {
      errEl.textContent = err.message;
      errEl.classList.remove('hidden');
    }
  }

  // =========================================================================
  // End-of-Day Report Modal
  // =========================================================================
  async function loadEndOfDayReport(dateKey) {
    const picker = document.getElementById('eod-date-picker');
    const target = dateKey || getTodayLocalDateKey();
    picker.value = target;

    const metricsEl = document.getElementById('eod-metrics');
    const previewEl = document.getElementById('eod-preview');
    clearEl(metricsEl);
    metricsEl.appendChild(createEl('div', 'skeleton-row'));

    try {
      const report = await apiRequest(`/api/reports/end-of-day?date=${encodeURIComponent(target)}`);
      clearEl(metricsEl);

      const cards = [
        ['إجمالي ديون اليوم', formatMoney(report.totalDebtCents), 'text-debt'],
        ['إجمالي التسديدات', formatMoney(report.totalPaymentCents), 'text-payment'],
        ['صافي اليوم', formatMoney(report.netCents), ''],
        ['الزبائن / العمليات', `${formatInteger(report.uniqueCustomers)} زبون · ${formatInteger(report.transactionCount)} عملية`, ''],
      ];
      for (const [label, val, cls] of cards) {
        const box = createEl('div', 'mini-metric');
        box.appendChild(createEl('span', 'kpi-label', label));
        box.appendChild(createEl('strong', `num ${cls}`, val));
        metricsEl.appendChild(box);
      }

      const lines = [
        `تقرير نهاية اليوم — ${report.storeName}`,
        `التاريخ: ${formatArabicDayHeading(report.date)}`,
        '────────────────',
        `إجمالي الديون الجديدة: ${formatMoney(report.totalDebtCents)}`,
        `إجمالي التسديدات: ${formatMoney(report.totalPaymentCents)}`,
        `صافي اليوم: ${formatMoney(report.netCents)}`,
        `عدد الزبائن: ${formatInteger(report.uniqueCustomers)} (${formatInteger(report.transactionCount)} عملية)`,
      ];
      if (report.transactions && report.transactions.length > 0) {
        lines.push('────────────────', 'التفاصيل:');
        for (const tx of report.transactions) {
          const kind = tx.type === 'debt' ? 'دين' : 'تسديد';
          const note = tx.note ? ` — ${tx.note}` : '';
          lines.push(`• ${tx.customerName} — ${kind} ${formatMoney(tx.amountCents)} — ${formatLocalTime(tx.occurredAt)}${note}`);
        }
      }
      const text = lines.join('\n');
      previewEl.textContent = text;
      document.getElementById('btn-whatsapp-eod').setAttribute('href', buildWhatsAppUrl('', text));
    } catch (err) {
      showToast(err.message, 'error');
    }
  }

  // =========================================================================
  // Analytics, Python Metrics, Audit Log & Gemini Advisor
  // =========================================================================
  async function loadPythonAnalytics() {
    const grid = document.getElementById('python-analytics-grid');
    clearEl(grid);
    grid.appendChild(createEl('div', 'skeleton-row'));
    try {
      const data = await apiRequest('/api/analytics/python');
      clearEl(grid);
      const items = [
        ['نسبة التحصيل الإجمالية', `${formatNumber(data.collectionRatePercent, 1)}%`, 'text-payment'],
        ['متوسط الدين للزبون النشط', formatMoney(data.averageDebtPerActiveCustomerCents), ''],
        ['إجمالي الديون الصادرة', formatMoney(data.totalIssuedCents), 'text-debt'],
        ['إجمالي المبالغ المحصّلة', formatMoney(data.totalCollectedCents), 'text-payment'],
      ];
      for (const [label, value, cls] of items) {
        const box = createEl('div', 'mini-metric');
        box.appendChild(createEl('span', 'kpi-label', label));
        box.appendChild(createEl('strong', `num ${cls}`, value));
        grid.appendChild(box);
      }
    } catch (err) {
      clearEl(grid);
      grid.appendChild(createEl('p', 'muted-text small-text', err.message));
    }
  }

  async function loadActivityFeed() {
    const feed = document.getElementById('activity-feed');
    clearEl(feed);
    if (state.activityMode === 'tx') {
      const recent = state.statsCache?.recentActivity || [];
      if (recent.length === 0) {
        feed.appendChild(createEl('p', 'muted-text small-text', 'لا توجد عمليات مسجلة بعد.'));
        return;
      }
      const ul = createEl('ul', 'tx-list');
      for (const tx of recent) {
        ul.appendChild(buildTransactionRow(tx, true));
      }
      feed.appendChild(ul);
    } else {
      try {
        const data = await apiRequest('/api/audit-logs');
        const logs = data.logs || [];
        if (logs.length === 0) {
          feed.appendChild(createEl('p', 'muted-text small-text', 'سجل التدقيق فارغ حاليًا.'));
          return;
        }
        const actionLabels = {
          debt_added: 'تسجيل دين',
          payment_recorded: 'تسجيل تسديد',
          transaction_undone: 'تراجع عن عملية',
          customer_updated: 'تعديل بيانات زبون',
          customer_soft_deleted: 'أرشفة زبون (حذف ناعم)',
          settings_updated: 'تحديث الإعدادات',
          backup_exported: 'تنزيل نسخة احتياطية',
        };
        for (const log of logs) {
          const row = createEl('div', 'ranked-row');
          const left = createEl('div');
          left.appendChild(createEl('strong', '', actionLabels[log.action] || log.action));
          left.appendChild(
            createEl('div', 'muted-text small-text', `${log.entityType}${log.entityId ? ` #${log.entityId}` : ''}`)
          );
          const right = createEl('span', 'muted-text small-text num', formatLocalDateTime(log.createdAt));
          row.appendChild(left);
          row.appendChild(right);
          feed.appendChild(row);
        }
      } catch (err) {
        feed.appendChild(createEl('p', 'text-debt small-text', err.message));
      }
    }
  }

  async function loadAnalyticsView() {
    await loadStats();
    const stats = state.statsCache;

    // Top 5 Debtors
    const topEl = document.getElementById('top-debtors-list');
    clearEl(topEl);
    if (!stats.topDebtors || stats.topDebtors.length === 0) {
      topEl.appendChild(createEl('p', 'muted-text small-text', 'لا يوجد مدينون نشطون حاليًا.'));
    } else {
      stats.topDebtors.forEach((c, idx) => {
        const row = createEl('div', 'ranked-row');
        const left = createEl('div');
        const btn = createEl('button', 'tx-customer-btn', `${formatInteger(idx + 1)}. ${c.name}`);
        btn.type = 'button';
        btn.addEventListener('click', () => openCustomerDetail(c.id));
        left.appendChild(btn);
        if (c.isOverCreditLimit) {
          left.appendChild(createEl('div', 'small-text text-warning', 'تجاوز الحد الائتماني'));
        }
        const amt = createEl('strong', 'text-debt num', formatMoney(c.balanceCents));
        row.appendChild(left);
        row.appendChild(amt);
        topEl.appendChild(row);
      });
    }

    // Overdue Alerts
    const overdueEl = document.getElementById('overdue-list');
    clearEl(overdueEl);
    if (!stats.overdueCustomers || stats.overdueCustomers.length === 0) {
      overdueEl.appendChild(
        createEl('p', 'muted-text small-text', `لا توجد ديون متأخرة لأكثر من ${formatInteger(state.settings.overdueDays)} يومًا.`)
      );
    } else {
      for (const c of stats.overdueCustomers) {
        const row = createEl('div', 'ranked-row');
        const left = createEl('div');
        const btn = createEl('button', 'tx-customer-btn', c.name);
        btn.type = 'button';
        btn.addEventListener('click', () => openCustomerDetail(c.id));
        left.appendChild(btn);
        left.appendChild(
          createEl('div', 'small-text text-debt', `متأخر منذ ${formatInteger(c.daysSinceLastPayment)} يوم`)
        );
        const amt = createEl('strong', 'text-debt num', formatMoney(c.balanceCents));
        row.appendChild(left);
        row.appendChild(amt);
        overdueEl.appendChild(row);
      }
    }

    await Promise.all([loadPythonAnalytics(), loadActivityFeed()]);
  }

  async function runGeminiAnalysis(question) {
    const answerBox = document.getElementById('ai-answer-box');
    const btn = document.getElementById('btn-ai-analyze');
    answerBox.classList.remove('hidden');
    answerBox.textContent = 'جاري تحليل دفتر الديون بعمق عبر Gemini...';
    btn.disabled = true;

    try {
      const data = await apiRequest('/api/ai/analyze', {
        method: 'POST',
        body: JSON.stringify({ question: question || '', mode: 'deep_analysis' }),
      });
      answerBox.textContent = data.answer;
    } catch (err) {
      answerBox.textContent = `تعذر التحليل: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  async function runSmartParse() {
    const rawText = document.getElementById('smart-parse-input').value.trim();
    const statusEl = document.getElementById('smart-parse-status');
    const btn = document.getElementById('btn-run-smart-parse');
    if (!rawText) {
      statusEl.textContent = 'اكتب جملة العملية أولًا.';
      statusEl.classList.remove('hidden');
      return;
    }
    statusEl.textContent = 'جاري تحليل الجملة...';
    statusEl.classList.remove('hidden');
    btn.disabled = true;
    try {
      const res = await apiRequest('/api/ai/parse-debt', {
        method: 'POST',
        body: JSON.stringify({ rawText, mode: 'quick_parse' }),
      });
      if (res.customerName) document.getElementById('debt-customer-name').value = res.customerName;
      if (res.amount) document.getElementById('debt-amount').value = String(res.amount);
      if (res.note) document.getElementById('debt-note').value = res.note;
      statusEl.textContent = 'تم تعبئة الحقول تلقائيًا — راجع البيانات ثم اضغط إضافة الدين.';
    } catch (err) {
      statusEl.textContent = `تعذر التحليل: ${err.message}`;
    } finally {
      btn.disabled = false;
    }
  }

  // =========================================================================
  // PWA Installation & Offline Status
  // =========================================================================
  function initPwa() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('/sw.js').catch(() => {
        // Silent fallback in unsupported contexts
      });
    }

    const updateOnlineBanner = () => {
      document.getElementById('offline-banner')?.classList.toggle('hidden', navigator.onLine);
    };
    window.addEventListener('online', updateOnlineBanner);
    window.addEventListener('offline', updateOnlineBanner);
    updateOnlineBanner();

    const isStandalone =
      window.matchMedia('(display-mode: standalone)').matches ||
      window.navigator.standalone === true;
    const installBtn = document.getElementById('btn-pwa-install');
    const statusText = document.getElementById('pwa-status-text');

    if (isStandalone && statusText) {
      statusText.textContent = 'التطبيق مثبَّت بالفعل ويعمل كـ PWA مستقل.';
      document.getElementById('btn-ios-install-guide')?.classList.add('hidden');
      return;
    }

    window.addEventListener('beforeinstallprompt', (e) => {
      e.preventDefault();
      state.deferredInstallPrompt = e;
      installBtn?.classList.remove('hidden');
    });

    window.addEventListener('appinstalled', () => {
      state.deferredInstallPrompt = null;
      installBtn?.classList.add('hidden');
      if (statusText) statusText.textContent = 'تم تثبيت دفتر الديون على جهازك بنجاح.';
      showToast('تم تثبيت التطبيق بنجاح.', 'success');
    });

    installBtn?.addEventListener('click', async () => {
      if (!state.deferredInstallPrompt) return;
      await state.deferredInstallPrompt.prompt();
      await state.deferredInstallPrompt.userChoice;
      state.deferredInstallPrompt = null;
      installBtn.classList.add('hidden');
    });
  }

  // =========================================================================
  // Event Binding & Bootstrapping
  // =========================================================================
  function bindEvents() {
    // Theme toggle
    document.getElementById('btn-theme-toggle')?.addEventListener('click', () => {
      const current = document.documentElement.getAttribute('data-theme');
      applyTheme(current === 'dark' ? 'light' : 'dark');
    });

    // Tab navigation (Desktop + Mobile Bottom Bar)
    document.querySelectorAll('[data-tab]').forEach((btn) => {
      btn.addEventListener('click', () => switchTab(btn.getAttribute('data-tab')));
    });

    document.getElementById('brand-wordmark')?.addEventListener('click', (e) => {
      e.preventDefault();
      switchTab('today');
    });

    // Optional Access Gate form
    document.getElementById('access-gate-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      const val = document.getElementById('access-credential-input').value.trim();
      const errEl = document.getElementById('access-gate-error');
      errEl.classList.add('hidden');
      if (!val) {
        errEl.textContent = 'يرجى إدخال رمز الوصول أو الرقم السري.';
        errEl.classList.remove('hidden');
        return;
      }
      try {
        const res = await apiRequest('/api/security/unlock', {
          method: 'POST',
          body: JSON.stringify({ token: val, pin: val }),
        });
        state.accessToken = res.accessToken || '';
        closeAccessGate();
        await bootstrapAppData();
      } catch (err) {
        errEl.textContent = err.message;
        errEl.classList.remove('hidden');
      }
    });

    // Quick Debt Form & Autocomplete
    document.getElementById('debt-form')?.addEventListener('submit', handleDebtFormSubmit);

    const nameInput = document.getElementById('debt-customer-name');
    nameInput?.addEventListener('input', () => {
      clearTimeout(suggestTimer);
      suggestTimer = setTimeout(() => fetchCustomerSuggestions(nameInput.value), 200);
    });

    document.addEventListener('click', (e) => {
      const dropdown = document.getElementById('customer-suggestions');
      if (dropdown && !dropdown.contains(e.target) && e.target !== nameInput) {
        dropdown.classList.add('hidden');
      }
    });

    document.getElementById('btn-undo-last')?.addEventListener('click', () => {
      if (state.lastUndoableTxId) handleUndoTransaction(state.lastUndoableTxId);
    });

    // AI Quick Parse toggle
    document.getElementById('btn-toggle-smart-parse')?.addEventListener('click', () => {
      document.getElementById('smart-parse-box')?.classList.toggle('hidden');
    });
    document.getElementById('btn-run-smart-parse')?.addEventListener('click', runSmartParse);

    // Day-by-Day Controls
    document.querySelectorAll('[data-day-mode]').forEach((btn) => {
      btn.addEventListener('click', () => setDayMode(btn.getAttribute('data-day-mode')));
    });

    document.getElementById('btn-prev-day')?.addEventListener('click', () => {
      state.selectedDate = shiftDateKey(state.selectedDate || getTodayLocalDateKey(), -1);
      document.getElementById('single-day-picker').value = state.selectedDate;
      loadDaysFeed(true);
    });

    document.getElementById('btn-next-day')?.addEventListener('click', () => {
      const todayKey = getTodayLocalDateKey();
      const nextKey = shiftDateKey(state.selectedDate || todayKey, 1);
      state.selectedDate = nextKey > todayKey ? todayKey : nextKey;
      document.getElementById('single-day-picker').value = state.selectedDate;
      loadDaysFeed(true);
    });

    document.getElementById('btn-jump-today')?.addEventListener('click', () => {
      state.selectedDate = getTodayLocalDateKey();
      document.getElementById('single-day-picker').value = state.selectedDate;
      loadDaysFeed(true);
    });

    document.getElementById('single-day-picker')?.addEventListener('change', (e) => {
      if (e.target.value) {
        state.selectedDate = e.target.value;
        loadDaysFeed(true);
      }
    });

    document.getElementById('range-day-controls')?.addEventListener('submit', (e) => {
      e.preventDefault();
      state.rangeFrom = document.getElementById('range-from').value;
      state.rangeTo = document.getElementById('range-to').value;
      loadDaysFeed(true);
    });

    document.getElementById('btn-load-more-days')?.addEventListener('click', () => {
      state.daysPage += 1;
      loadDaysFeed(false);
    });

    // Customers Live Search (300ms Debounce), Sort & Filter
    document.getElementById('customer-search-input')?.addEventListener('input', (e) => {
      state.customersQuery = e.target.value;
      clearTimeout(customerSearchTimer);
      customerSearchTimer = setTimeout(() => loadCustomersList(), 300);
    });

    document.getElementById('customer-sort-select')?.addEventListener('change', (e) => {
      state.customersSort = e.target.value;
      loadCustomersList();
    });

    document.querySelectorAll('[data-cust-filter]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.customersFilter = btn.getAttribute('data-cust-filter');
        document.querySelectorAll('[data-cust-filter]').forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
        loadCustomersList();
      });
    });

    // Customer Detail Modal Controls
    document.getElementById('btn-close-customer-modal')?.addEventListener('click', closeCustomerModal);
    document.getElementById('customer-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'customer-modal') closeCustomerModal();
    });

    document.getElementById('btn-copy-statement')?.addEventListener('click', async () => {
      if (!state.activeCustomerDetail) return;
      try {
        await navigator.clipboard.writeText(buildCustomerStatementText(state.activeCustomerDetail));
        showToast('تم نسخ كشف الحساب للحافظة.', 'success');
      } catch {
        showToast('تعذر النسخ التلقائي، يمكنك استخدام زر واتساب.', 'error');
      }
    });

    document.getElementById('btn-export-customer-pdf')?.addEventListener('click', () => {
      if (!state.activeCustomerDetail) return;
      const id = state.activeCustomerDetail.customer.id;
      downloadProtectedFile(`/api/export/pdf/${id}`, `statement-customer-${id}.pdf`);
    });

    document.getElementById('btn-toggle-edit-customer')?.addEventListener('click', () => {
      document.getElementById('edit-customer-form')?.classList.toggle('hidden');
    });

    document.getElementById('btn-cancel-edit-customer')?.addEventListener('click', () => {
      document.getElementById('edit-customer-form')?.classList.add('hidden');
    });

    document.getElementById('edit-customer-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (!state.activeCustomerDetail) return;
      const id = state.activeCustomerDetail.customer.id;
      try {
        await apiRequest(`/api/customers/${id}`, {
          method: 'PATCH',
          body: JSON.stringify({
            name: document.getElementById('edit-customer-name').value.trim(),
            phone: document.getElementById('edit-customer-phone').value.trim() || null,
            creditLimit: parseNumericInput(document.getElementById('edit-customer-limit').value) || null,
          }),
        });
        showToast('تم تحديث بيانات الزبون.', 'success');
        document.getElementById('edit-customer-form').classList.add('hidden');
        await Promise.all([openCustomerDetail(id), loadStats(), loadDaysFeed(true), loadCustomersList()]);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-request-archive')?.addEventListener('click', () => {
      document.getElementById('archive-confirm-box')?.classList.remove('hidden');
    });

    document.getElementById('btn-cancel-archive')?.addEventListener('click', () => {
      document.getElementById('archive-confirm-box')?.classList.add('hidden');
    });

    document.getElementById('btn-confirm-archive')?.addEventListener('click', async () => {
      if (!state.activeCustomerDetail) return;
      const id = state.activeCustomerDetail.customer.id;
      try {
        await apiRequest(`/api/customers/${id}`, { method: 'DELETE' });
        showToast('تمت أرشفة الزبون بنجاح (حذف ناعم).', 'success');
        closeCustomerModal();
        await Promise.all([loadStats(), loadDaysFeed(true), loadCustomersList()]);
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    document.getElementById('btn-fill-full-payment')?.addEventListener('click', () => {
      if (!state.activeCustomerDetail) return;
      document.getElementById('payment-amount').value = String(
        state.activeCustomerDetail.customer.balanceCents / 100
      );
    });

    document.getElementById('payment-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      submitPayment(false);
    });

    document.getElementById('btn-full-settle')?.addEventListener('click', () => {
      submitPayment(true);
    });

    // End-of-Day Modal
    document.getElementById('btn-open-eod')?.addEventListener('click', () => {
      document.getElementById('eod-modal')?.classList.remove('hidden');
      loadEndOfDayReport(state.selectedDate || getTodayLocalDateKey());
    });
    document.getElementById('btn-close-eod')?.addEventListener('click', () => {
      document.getElementById('eod-modal')?.classList.add('hidden');
    });
    document.getElementById('eod-modal')?.addEventListener('click', (e) => {
      if (e.target.id === 'eod-modal') e.currentTarget.classList.add('hidden');
    });
    document.getElementById('eod-date-picker')?.addEventListener('change', (e) => {
      if (e.target.value) loadEndOfDayReport(e.target.value);
    });
    document.getElementById('btn-copy-eod')?.addEventListener('click', async () => {
      const text = document.getElementById('eod-preview').textContent || '';
      try {
        await navigator.clipboard.writeText(text);
        showToast('تم نسخ تقرير نهاية اليوم.', 'success');
      } catch {
        showToast('تعذر النسخ التلقائي.', 'error');
      }
    });

    // Analytics & Gemini Advisor
    document.getElementById('btn-refresh-python-analytics')?.addEventListener('click', loadPythonAnalytics);
    document.querySelectorAll('[data-activity-mode]').forEach((btn) => {
      btn.addEventListener('click', () => {
        state.activityMode = btn.getAttribute('data-activity-mode');
        document.querySelectorAll('[data-activity-mode]').forEach((b) =>
          b.classList.toggle('active', b === btn)
        );
        loadActivityFeed();
      });
    });

    document.querySelectorAll('[data-ai-preset]').forEach((btn) => {
      btn.addEventListener('click', () => {
        const q = btn.getAttribute('data-ai-preset') || '';
        document.getElementById('ai-question-input').value = q;
        runGeminiAnalysis(q);
      });
    });

    document.getElementById('ai-advisor-form')?.addEventListener('submit', (e) => {
      e.preventDefault();
      const q = document.getElementById('ai-question-input').value.trim();
      runGeminiAnalysis(q);
    });

    // Settings & Exports
    document.getElementById('settings-form')?.addEventListener('submit', async (e) => {
      e.preventDefault();
      try {
        const res = await apiRequest('/api/settings', {
          method: 'PATCH',
          body: JSON.stringify({
            storeName: document.getElementById('setting-store-name').value.trim(),
            currency: document.getElementById('setting-currency').value,
            digitMode: document.getElementById('setting-digit-mode').value,
            timezone: document.getElementById('setting-timezone').value,
            overdueDays: Number.parseInt(document.getElementById('setting-overdue-days').value, 10) || 30,
          }),
        });
        state.settings = res.settings;
        await loadSettings();
        await Promise.all([loadStats(), loadDaysFeed(true)]);
        showToast('تم حفظ الإعدادات وتحديث العرض.', 'success');
      } catch (err) {
        showToast(err.message, 'error');
      }
    });

    const getExportRangeQuery = () => {
      const from = document.getElementById('export-from')?.value || '';
      const to = document.getElementById('export-to')?.value || '';
      if (from && to) {
        return `?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`;
      }
      return '';
    };

    document.getElementById('btn-export-excel')?.addEventListener('click', () => {
      downloadProtectedFile(`/api/export/excel${getExportRangeQuery()}`, 'debts-report.xlsx');
    });
    document.getElementById('btn-export-csv')?.addEventListener('click', () => {
      downloadProtectedFile(`/api/export/csv${getExportRangeQuery()}`, 'debts-report.csv');
    });
    document.getElementById('btn-backup-json')?.addEventListener('click', () => {
      downloadProtectedFile('/api/backup/json', `daftar-backup-${getTodayLocalDateKey()}.json`);
    });

    // PWA Guide Modal
    const guideModal = document.getElementById('pwa-guide-modal');
    document.getElementById('btn-ios-install-guide')?.addEventListener('click', () => {
      guideModal?.classList.remove('hidden');
    });
    document.getElementById('btn-close-pwa-guide')?.addEventListener('click', () => {
      guideModal?.classList.add('hidden');
    });
    document.getElementById('btn-close-pwa-guide-ok')?.addEventListener('click', () => {
      guideModal?.classList.add('hidden');
    });
    guideModal?.addEventListener('click', (e) => {
      if (e.target.id === 'pwa-guide-modal') guideModal.classList.add('hidden');
    });

    // Escape key closes active modals
    document.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        closeCustomerModal();
        document.getElementById('eod-modal')?.classList.add('hidden');
        document.getElementById('pwa-guide-modal')?.classList.add('hidden');
      }
    });
  }

  async function bootstrapAppData() {
    await loadSettings();
    const todayKey = getTodayLocalDateKey();
    state.selectedDate = todayKey;
    const dayPicker = document.getElementById('single-day-picker');
    if (dayPicker) {
      dayPicker.value = todayKey;
      dayPicker.max = todayKey;
    }
    const debtDt = document.getElementById('debt-occurred-at');
    if (debtDt) {
      debtDt.value = getNowDateTimeLocalValue();
      syncDateTimeInputMax(debtDt);
    }
    await Promise.all([loadStats(), loadDaysFeed(true)]);
  }

  async function init() {
    initTheme();
    initPwa();
    bindEvents();

    // Keep datetime-local max fresh every minute
    setInterval(() => {
      syncDateTimeInputMax(document.getElementById('debt-occurred-at'));
      syncDateTimeInputMax(document.getElementById('payment-occurred-at'));
    }, 60_000);

    try {
      const session = await refreshSecuritySession();
      if (session.accessGateEnabled) {
        const autoUnlocked = await tryAutoUnlockFromUrl();
        if (!autoUnlocked) {
          openAccessGate();
          return;
        }
      }
      await bootstrapAppData();
    } catch (err) {
      showToast(err.message || 'تعذر الاتصال بالخادم.', 'error');
    }
  }

  // Expose strictly escapeHTML only for unit inspection if needed; no global state leaks
  Object.freeze({ escapeHTML });

  document.addEventListener('DOMContentLoaded', init);
})();
