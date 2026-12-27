const CURRENCIES = [
  'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'JPY', 'INR',
  'SGD', 'HKD', 'SEK', 'NOK', 'DKK', 'PLN', 'BRL', 'MXN', 'ZAR',
];

const STATUS_LABELS = {
  repayment: 'In repayment',
  in_school: 'In school',
  grace: 'Grace period',
  deferment: 'Deferment',
  forbearance: 'Forbearance',
  paid_off: 'Paid off',
};

const SERVICER_COLORS = [
  '#38bdf8', '#a78bfa', '#34d399', '#fbbf24', '#fb7185', '#60a5fa', '#f472b6', '#2dd4bf',
];

let S = { settings: { currency: 'USD' }, cards: [], subscriptions: [], quickLinks: [], studentLoans: [] };
let view = { q: '', servicer: 'all', type: 'all', sort: 'rate' };
let editingLoanId = null;
let fmt = makeFormatter('USD');
let currentUser = null;
let authMode = 'login';

const $ = (selector, root = document) => root.querySelector(selector);

/* ------------------------------------------------------------------ */
/* helpers                                                             */
/* ------------------------------------------------------------------ */

function makeFormatter(code) {
  try {
    return new Intl.NumberFormat(navigator.language || undefined, {
      style: 'currency',
      currency: code,
      currencyDisplay: 'narrowSymbol',
      maximumFractionDigits: 2,
    });
  } catch {
    return { format: (value) => `${code} ${value.toFixed(2)}` };
  }
}

const money = (cents) => fmt.format((Number(cents) || 0) / 100);

const fmtRate = (rate) => {
  const n = Number(rate) || 0;
  const fixed = n.toFixed(3).replace(/0$/, '');
  return `${fixed}%`;
};

const esc = (value) =>
  String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);

const centsToInput = (cents) => {
  const n = Number(cents) || 0;
  return n ? String(n / 100) : '';
};

const dateShortFmt = new Intl.DateTimeFormat(navigator.language || undefined, { month: 'short', day: 'numeric' });
const dateFullFmt = new Intl.DateTimeFormat(navigator.language || undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
});

function parseDay(value) {
  if (!value) return null;
  const [year, month, day] = String(value).split('-').map(Number);
  if (!year || !month || !day) return null;
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}

function fmtDate(date) {
  if (!date) return '—';
  return date.getFullYear() === new Date().getFullYear()
    ? dateShortFmt.format(date)
    : dateFullFmt.format(date);
}

const allLoans = () => (Array.isArray(S.studentLoans) ? S.studentLoans : []);
const isPaidOff = (loan) => loan.status === 'paid_off' || (loan.balanceCents || 0) <= 0;
const activeLoans = () => allLoans().filter((loan) => !isPaidOff(loan));

function isAccruingInterest(loan) {
  if (isPaidOff(loan)) return false;
  if (loan.loanType === 'subsidized' && ['in_school', 'grace', 'deferment'].includes(loan.status)) {
    return false;
  }
  return (loan.interestRate || 0) > 0;
}

function monthlyInterestCents(loan) {
  if (!isAccruingInterest(loan)) return 0;
  return Math.round(((loan.balanceCents || 0) * ((loan.interestRate || 0) / 100)) / 12);
}

function weightedAvgRate(loans) {
  let totalBal = 0;
  let weightedSum = 0;
  for (const loan of loans) {
    const bal = loan.balanceCents || 0;
    if (bal <= 0) continue;
    totalBal += bal;
    weightedSum += bal * (loan.interestRate || 0);
  }
  return totalBal > 0 ? weightedSum / totalBal : 0;
}

function servicerColor(name) {
  let hash = 0;
  const s = String(name || '');
  for (let i = 0; i < s.length; i += 1) {
    hash = ((hash << 5) - hash + s.charCodeAt(i)) | 0;
  }
  return SERVICER_COLORS[Math.abs(hash) % SERVICER_COLORS.length];
}

/* ------------------------------------------------------------------ */
/* api                                                                 */
/* ------------------------------------------------------------------ */

async function api(method, path, body) {
  const response = await fetch(path, {
    method,
    headers: body === undefined ? {} : { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  let data = {};
  try {
    data = await response.json();
  } catch {
    /* empty body */
  }
  if (response.status === 401 && !path.startsWith('/api/auth/')) {
    currentUser = null;
    showAuth('login');
  }
  if (!response.ok) throw new Error(data.error || `Request failed (${response.status})`);
  return data;
}

async function run(task) {
  try {
    await task();
  } catch (err) {
    console.error(err);
    toast(err.message || 'Something went wrong');
  }
}

/* ------------------------------------------------------------------ */
/* toast & tiles                                                       */
/* ------------------------------------------------------------------ */

let toastTimer = null;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

const initialOf = (name) => String(name || '?').trim().charAt(0).toUpperCase() || '?';

function tileHTML(name, color, className = 'sub-tile') {
  const safeColor = /^#[0-9a-f]{6}$/i.test(color || '') ? color : '#8b5cf6';
  return `<span class="${className}" style="--tile:${safeColor}">${esc(initialOf(name))}</span>`;
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  renderHeader();
  renderStats();
  renderLoans();
  renderTypeBreakdown();
  renderServicerTotals();
  renderAvalanche();
  renderServicerFilterOptions();
}

function renderHeader() {
  const loans = allLoans();
  const active = activeLoans();
  const totalBal = active.reduce((sum, l) => sum + (l.balanceCents || 0), 0);
  const avg = weightedAvgRate(active);

  $('#brandSub').textContent = loans.length
    ? `${active.length} active · ${money(totalBal)} · ${fmtRate(avg)} avg APR`
    : 'Track balances, interest rates, and servicers';
}

function renderStats() {
  const loans = allLoans();
  const active = activeLoans();
  const paidOffCount = loans.length - active.length;
  const totalBal = active.reduce((sum, l) => sum + (l.balanceCents || 0), 0);
  const avg = weightedAvgRate(active);
  const monthlyInt = active.reduce((sum, l) => sum + monthlyInterestCents(l), 0);
  const monthlyPay = active.reduce((sum, l) => sum + (l.monthlyPaymentCents || 0), 0);

  $('#statBalance').textContent = money(totalBal);
  $('#statBalanceSub').textContent = loans.length
    ? `${active.length} active${paidOffCount ? ` · ${paidOffCount} paid off` : ''}`
    : 'no loans added yet';

  if (active.length) {
    const rates = active.map((l) => l.interestRate || 0);
    const minRate = Math.min(...rates);
    const maxRate = Math.max(...rates);
    $('#statAvgRate').textContent = fmtRate(avg);
    $('#statRateRange').textContent = minRate === maxRate
      ? `flat ${fmtRate(minRate)} across loans`
      : `range ${fmtRate(minRate)} – ${fmtRate(maxRate)}`;
  } else {
    $('#statAvgRate').textContent = '—';
    $('#statRateRange').textContent = 'no active loans';
  }

  $('#statMonthlyInterest').textContent = money(monthlyInt);
  $('#statYearlyInterest').textContent = `${money(monthlyInt * 12)}/yr accruing`;

  const withPayment = active.filter((l) => (l.monthlyPaymentCents || 0) > 0).length;
  $('#statMonthlyPayment').textContent = money(monthlyPay);
  $('#statPaymentSub').textContent = withPayment
    ? `across ${withPayment} ${withPayment === 1 ? 'loan' : 'loans'}`
    : 'set payments to track';
}

function loanCardHTML(loan) {
  const paid = isPaidOff(loan);
  const isSub = loan.loanType === 'subsidized';
  const servicer = loan.servicer || 'No servicer';
  const statusLabel = STATUS_LABELS[loan.status] || 'In repayment';
  const mInt = monthlyInterestCents(loan);
  const accruing = isAccruingInterest(loan);

  const typeChip = isSub
    ? '<span class="chip chip-sub">Subsidized</span>'
    : '<span class="chip chip-unsub">Unsubsidized</span>';

  const highRate = !paid && (loan.interestRate || 0) >= 6.5 ? ' renewal-due' : '';
  const rateChip = `<span class="chip${highRate}">${fmtRate(loan.interestRate)} APR</span>`;

  const interestChip = paid
    ? '<span class="chip muted">Paid off</span>'
    : accruing
      ? `<span class="chip muted">~${money(mInt)}/mo interest</span>`
      : '<span class="chip chip-sub">0% accruing (subsidized)</span>';

  const dueDateObj = parseDay(loan.dueDate);
  const dueChip = dueDateObj && !paid
    ? `<span class="chip muted">Due ${fmtDate(dueDateObj)}</span>`
    : '';

  let progressHTML = '';
  if ((loan.originalBalanceCents || 0) > 0 && loan.originalBalanceCents >= (loan.balanceCents || 0)) {
    const paidCents = loan.originalBalanceCents - (loan.balanceCents || 0);
    const pct = Math.min(100, Math.max(0, Math.round((paidCents / loan.originalBalanceCents) * 100)));
    progressHTML = `<div class="loan-progress" title="${pct}% paid off (${money(paidCents)} of ${money(loan.originalBalanceCents)})">
      <div class="bar" style="--c:${esc(loan.color || (isSub ? '#34d399' : '#8b5cf6'))}"><span style="width:${pct}%"></span></div>
      <span class="loan-progress-label">${pct}% paid</span>
    </div>`;
  }

  const equivText = (loan.monthlyPaymentCents || 0) > 0
    ? `${money(loan.monthlyPaymentCents)}/mo payment`
    : (loan.originalBalanceCents || 0) > 0
      ? `of ${money(loan.originalBalanceCents)}`
      : statusLabel;

  return `<article class="sub${paid ? ' is-paused' : ''}" data-id="${esc(loan.id)}">
    ${tileHTML(loan.servicer || loan.name, loan.color || (isSub ? '#34d399' : '#8b5cf6'))}
    <div class="sub-body">
      <div class="sub-title-row">
        <h3>${esc(loan.name)}</h3>
        <span class="sub-cat">${esc(servicer)}${loan.status !== 'repayment' ? ` · ${esc(statusLabel)}` : ''}</span>
      </div>
      <div class="chips">
        ${typeChip}
        ${rateChip}
        ${interestChip}
        ${dueChip}
      </div>
      ${progressHTML}
      ${loan.notes ? `<p class="sub-notes">${esc(loan.notes)}</p>` : ''}
    </div>
    <div class="sub-cost">
      <span class="cost-line"><strong>${money(loan.balanceCents)}</strong></span>
      <span class="equiv">${esc(equivText)}</span>
    </div>
    <div class="sub-tools">
      <button type="button" class="link-btn" data-act="edit">Edit</button>
      <button type="button" class="link-btn" data-act="toggle-paid">${paid ? 'Reopen' : 'Paid off'}</button>
      <button type="button" class="link-btn danger" data-act="delete">Delete</button>
    </div>
  </article>`;
}

function filteredLoans() {
  const query = view.q.trim().toLowerCase();
  const list = allLoans()
    .filter((loan) => {
      if (view.servicer === 'all') return true;
      if (view.servicer === 'none') return !loan.servicer;
      return loan.servicer === view.servicer;
    })
    .filter((loan) => {
      if (view.type === 'all') return true;
      return loan.loanType === view.type;
    })
    .filter((loan) => {
      if (!query) return true;
      return [loan.name, loan.servicer, loan.loanType, STATUS_LABELS[loan.status] || '', loan.notes]
        .join(' ')
        .toLowerCase()
        .includes(query);
    });

  list.sort((a, b) => {
    const pa = isPaidOff(a) ? 1 : 0;
    const pb = isPaidOff(b) ? 1 : 0;
    if (pa !== pb) return pa - pb;

    if (view.sort === 'rate') {
      return (b.interestRate || 0) - (a.interestRate || 0) || (b.balanceCents || 0) - (a.balanceCents || 0);
    }
    if (view.sort === 'balance') return (b.balanceCents || 0) - (a.balanceCents || 0);
    if (view.sort === 'balance_asc') return (a.balanceCents || 0) - (b.balanceCents || 0);
    if (view.sort === 'name') return a.name.localeCompare(b.name);
    if (view.sort === 'added') return String(b.createdAt).localeCompare(String(a.createdAt));
    return a.name.localeCompare(b.name);
  });

  return list;
}

function loanSectionHTML(title, loanType, items, isFiltered) {
  if (isFiltered && !items.length) return '';

  const activeTotal = items
    .filter((l) => !isPaidOff(l))
    .reduce((sum, l) => sum + (l.balanceCents || 0), 0);

  return `<section class="sub-section" data-type-section="${loanType}">
    <div class="sub-section-head">
      <div class="sub-section-title">
        <h2>${title}</h2>
        <span class="section-count">${items.length}</span>
      </div>
      <div class="sub-section-meta">
        ${items.length ? `<span class="section-total">${money(activeTotal)}</span>` : ''}
        <button type="button" class="section-add-btn" data-add-type="${loanType}">+ Add</button>
      </div>
    </div>
    ${items.length
      ? `<div class="sub-section-list">${items.map(loanCardHTML).join('')}</div>`
      : `<p class="sub-section-empty">No ${loanType} loans yet.</p>`}
  </section>`;
}

function renderLoans() {
  const grid = $('#loanGrid');
  const toolbar = $('#toolbar');
  const loans = allLoans();

  toolbar.hidden = !loans.length;

  const list = filteredLoans();
  const isFiltered = Boolean(view.q.trim() || view.servicer !== 'all' || view.type !== 'all');
  if (loans.length && !list.length) {
    grid.innerHTML = '<p class="no-matches">No loans match those filters.</p>';
    return;
  }

  const subsidized = list.filter((l) => l.loanType === 'subsidized');
  const unsubsidized = list.filter((l) => l.loanType !== 'subsidized');

  grid.innerHTML = [
    loanSectionHTML('Subsidized', 'subsidized', subsidized, isFiltered),
    loanSectionHTML('Unsubsidized', 'unsubsidized', unsubsidized, isFiltered),
  ].join('');
}

function renderTypeBreakdown() {
  const el = $('#typeBreakdown');
  const active = activeLoans();
  if (!active.length) {
    el.innerHTML = '<p class="panel-empty">Add subsidized or unsubsidized loans to see your split.</p>';
    return;
  }

  const subLoans = active.filter((l) => l.loanType === 'subsidized');
  const unsubLoans = active.filter((l) => l.loanType !== 'subsidized');
  const subBal = subLoans.reduce((s, l) => s + (l.balanceCents || 0), 0);
  const unsubBal = unsubLoans.reduce((s, l) => s + (l.balanceCents || 0), 0);
  const total = subBal + unsubBal || 1;
  const subPct = Math.round((subBal / total) * 100);
  const unsubPct = 100 - subPct;

  el.innerHTML = `<div class="split-bar" aria-hidden="true">
      ${subBal > 0 ? `<span class="split-seg split-sub" style="width:${subPct}%"></span>` : ''}
      ${unsubBal > 0 ? `<span class="split-seg split-unsub" style="width:${unsubPct}%"></span>` : ''}
    </div>
    <ul class="card-totals split-list">
      <li>
        <div class="card-total-head">
          <span class="dot" style="background:#34d399"></span>
          <span class="name">Subsidized (${subLoans.length})</span>
          <span class="amt">${money(subBal)}</span>
        </div>
        <span class="u-sub">${subPct}% of balance${subLoans.length ? ` · ${fmtRate(weightedAvgRate(subLoans))} avg APR` : ''}</span>
      </li>
      <li>
        <div class="card-total-head">
          <span class="dot" style="background:#8b5cf6"></span>
          <span class="name">Unsubsidized (${unsubLoans.length})</span>
          <span class="amt">${money(unsubBal)}</span>
        </div>
        <span class="u-sub">${unsubPct}% of balance${unsubLoans.length ? ` · ${fmtRate(weightedAvgRate(unsubLoans))} avg APR` : ''}</span>
      </li>
    </ul>`;
}

function renderServicerTotals() {
  const el = $('#servicerTotals');
  const active = activeLoans();
  if (!active.length) {
    el.innerHTML = '<li class="panel-empty">Add service providers to see balances grouped by servicer.</li>';
    return;
  }

  const map = new Map();
  for (const loan of active) {
    const key = loan.servicer || 'No servicer';
    const entry = map.get(key) || {
      name: key,
      total: 0,
      count: 0,
      color: loan.servicer ? servicerColor(loan.servicer) : '#4b5563',
    };
    entry.total += loan.balanceCents || 0;
    entry.count += 1;
    map.set(key, entry);
  }

  const list = [...map.values()].sort((a, b) => b.total - a.total);
  const max = Math.max(...list.map((g) => g.total), 1);

  el.innerHTML = list.map((group) => {
    const width = Math.max(3, Math.round((group.total / max) * 100));
    return `<li>
      <div class="card-total-head">
        <span class="dot" style="background:${esc(group.color)}"></span>
        <span class="name">${esc(group.name)} <span class="muted small">(${group.count})</span></span>
        <span class="amt">${money(group.total)}</span>
      </div>
      <div class="bar" style="--c:${esc(group.color)}"><span style="width:${width}%"></span></div>
    </li>`;
  }).join('');
}

function renderAvalanche() {
  const el = $('#avalancheList');
  const active = activeLoans()
    .slice()
    .sort((a, b) => (b.interestRate || 0) - (a.interestRate || 0) || (b.balanceCents || 0) - (a.balanceCents || 0))
    .slice(0, 5);

  if (!active.length) {
    el.innerHTML = '<li class="panel-empty">Highest-interest loans will appear here as payoff targets.</li>';
    return;
  }

  el.innerHTML = active.map((loan, index) => {
    const mInt = monthlyInterestCents(loan);
    const meta = [loan.servicer || 'No servicer', loan.loanType === 'subsidized' ? 'Sub' : 'Unsub', mInt ? `~${money(mInt)}/mo` : '0% accruing'].join(' · ');
    const safeColor = /^#[0-9a-f]{6}$/i.test(loan.color || '') ? loan.color : (loan.loanType === 'subsidized' ? '#34d399' : '#8b5cf6');
    return `<li class="upcoming-item" data-loan-id="${esc(loan.id)}" title="Edit ${esc(loan.name)}">
      <div class="date-badge${index === 0 && (loan.interestRate || 0) >= 6 ? ' soon' : ''}">
        <span>APR</span>
        <strong>${(loan.interestRate || 0).toFixed(1)}%</strong>
      </div>
      <div class="u-main">
        <span class="u-name"><span class="u-dot" style="background:${safeColor}"></span><span class="u-name-text">${esc(loan.name)}</span></span>
        <span class="u-sub">${esc(meta)}</span>
      </div>
      <span class="u-amt">${money(loan.balanceCents)}</span>
    </li>`;
  }).join('');
}

function renderServicerFilterOptions() {
  const select = $('#servicerFilter');
  const current = view.servicer;
  const servicers = [...new Set(allLoans().map((l) => l.servicer).filter(Boolean))].sort((a, b) => a.localeCompare(b));
  const hasNone = allLoans().some((l) => !l.servicer);

  const options = ['<option value="all">All servicers</option>'];
  if (hasNone) options.push('<option value="none">No servicer</option>');
  for (const name of servicers) {
    options.push(`<option value="${esc(name)}">${esc(name)}</option>`);
  }
  select.innerHTML = options.join('');

  const stillExists = current === 'all' || (current === 'none' && hasNone) || servicers.includes(current);
  view.servicer = stillExists ? current : 'all';
  select.value = view.servicer;
}

/* ------------------------------------------------------------------ */
/* loan dialog                                                         */
/* ------------------------------------------------------------------ */

function openLoanDialog(loan = null, defaultType = 'subsidized') {
  editingLoanId = loan ? loan.id : null;
  const dialog = $('#loanDialog');
  if (dialog.open) return;

  $('#loanForm').reset();
  $('#loanDialogTitle').textContent = loan ? 'Edit student loan' : 'Add student loan';
  $('#loanDelete').hidden = !loan;

  const initialType = defaultType === 'unsubsidized' ? 'unsubsidized' : 'subsidized';
  $('#loanType').value = initialType;
  $('#loanStatus').value = 'repayment';
  $('#loanColor').value = initialType === 'subsidized' ? '#34d399' : '#8b5cf6';

  if (loan) {
    $('#loanName').value = loan.name || '';
    $('#loanServicer').value = loan.servicer || '';
    $('#loanType').value = loan.loanType === 'subsidized' ? 'subsidized' : 'unsubsidized';
    $('#loanBalance').value = centsToInput(loan.balanceCents);
    $('#loanOriginalBalance').value = centsToInput(loan.originalBalanceCents);
    $('#loanRate').value = loan.interestRate != null ? String(loan.interestRate) : '';
    $('#loanPayment').value = centsToInput(loan.monthlyPaymentCents);
    $('#loanStatus').value = loan.status || 'repayment';
    $('#loanDueDate').value = loan.dueDate || '';
    $('#loanColor').value = /^#[0-9a-f]{6}$/i.test(loan.color || '')
      ? loan.color
      : (loan.loanType === 'subsidized' ? '#34d399' : '#8b5cf6');
    $('#loanNotes').value = loan.notes || '';
  }

  dialog.showModal();
  requestAnimationFrame(() => $('#loanName').focus());
}

function closeDialogs() {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
}

async function saveLoan(event) {
  event.preventDefault();
  const name = $('#loanName').value.trim();
  if (!name) {
    toast('Give the loan a name');
    $('#loanName').focus();
    return;
  }

  const payload = {
    name,
    servicer: $('#loanServicer').value.trim(),
    loanType: $('#loanType').value,
    balanceCents: Math.round((parseFloat($('#loanBalance').value) || 0) * 100),
    originalBalanceCents: Math.round((parseFloat($('#loanOriginalBalance').value) || 0) * 100),
    interestRate: parseFloat($('#loanRate').value) || 0,
    monthlyPaymentCents: Math.round((parseFloat($('#loanPayment').value) || 0) * 100),
    status: $('#loanStatus').value,
    dueDate: $('#loanDueDate').value || null,
    color: $('#loanColor').value,
    notes: $('#loanNotes').value.trim(),
  };

  await run(async () => {
    S = editingLoanId
      ? await api('PUT', `/api/student-loans/${editingLoanId}`, payload)
      : await api('POST', '/api/student-loans', payload);
    $('#loanDialog').close();
    render();
    toast(editingLoanId ? 'Loan updated' : 'Loan added');
  });
}

async function deleteLoan(loan) {
  if (!loan) return;
  if (!confirm(`Delete “${loan.name}”? This can't be undone.`)) return;
  await run(async () => {
    S = await api('DELETE', `/api/student-loans/${loan.id}`);
    if ($('#loanDialog').open) $('#loanDialog').close();
    render();
    toast('Loan deleted');
  });
}

async function togglePaidOff(loan) {
  const nextStatus = isPaidOff(loan) ? 'repayment' : 'paid_off';
  await run(async () => {
    S = await api('PUT', `/api/student-loans/${loan.id}`, { ...loan, status: nextStatus });
    render();
    toast(nextStatus === 'paid_off' ? 'Marked as paid off' : 'Loan reopened');
  });
}

/* ------------------------------------------------------------------ */
/* settings dialog                                                     */
/* ------------------------------------------------------------------ */

function renderCurrencySelect() {
  const select = $('#currencySelect');
  const codes = CURRENCIES.includes(S.settings.currency)
    ? CURRENCIES
    : [S.settings.currency, ...CURRENCIES];
  select.innerHTML = codes.map((code) => `<option value="${code}">${code}</option>`).join('');
  select.value = S.settings.currency;
}

async function changeCurrency(event) {
  const currency = event.target.value;
  await run(async () => {
    S = await api('PUT', '/api/settings', { currency });
    fmt = makeFormatter(S.settings.currency);
    render();
    toast(`Currency set to ${currency}`);
  });
}

/* ------------------------------------------------------------------ */
/* auth                                                                */
/* ------------------------------------------------------------------ */

function showAuthError(message) {
  const el = $('#authError');
  if (!message) {
    el.textContent = '';
    el.hidden = true;
    return;
  }
  el.textContent = message;
  el.hidden = false;
}

function setAuthMode(mode) {
  authMode = mode === 'register' ? 'register' : 'login';
  const isRegister = authMode === 'register';

  $('#authTitle').textContent = isRegister ? 'Create account' : 'Sign in';
  $('#authSubtitle').textContent = isRegister
    ? 'Set up your account to keep your finances private.'
    : 'Enter your credentials to view your student loans.';
  $('#authSubmit').textContent = isRegister ? 'Create account' : 'Sign in';
  $('#authPassword').autocomplete = isRegister ? 'new-password' : 'current-password';
  $('#authSwitchText').textContent = isRegister
    ? 'Already have an account?'
    : 'Don’t have an account?';
  $('#authSwitchBtn').textContent = isRegister ? 'Sign in' : 'Create one';
  showAuthError('');
}

function showAuth(mode = 'login') {
  closeDialogs();
  $('#appView').hidden = true;
  $('#authView').hidden = false;
  $('#authForm').reset();
  setAuthMode(mode);
  requestAnimationFrame(() => $('#authUsername').focus());
}

async function showApp(user) {
  currentUser = user;
  $('#accountUser').textContent = user?.username || '—';
  $('#authView').hidden = true;
  $('#appView').hidden = false;

  try {
    S = await api('GET', '/api/state');
    if (!Array.isArray(S.studentLoans)) S.studentLoans = [];
    fmt = makeFormatter(S.settings.currency);
    render();
  } catch (err) {
    console.error(err);
    $('#brandSub').textContent = 'Could not load your data';
    toast(err.message || 'Could not load loans');
  }
}

async function handleAuthSubmit(event) {
  event.preventDefault();
  showAuthError('');

  const username = $('#authUsername').value.trim();
  const password = $('#authPassword').value;

  if (username.length < 2) {
    showAuthError('Enter an email or username (at least 2 characters).');
    $('#authUsername').focus();
    return;
  }
  if (password.length < 6) {
    showAuthError('Password must be at least 6 characters.');
    $('#authPassword').focus();
    return;
  }

  const submitBtn = $('#authSubmit');
  submitBtn.disabled = true;
  try {
    const endpoint = authMode === 'register' ? '/api/auth/register' : '/api/auth/login';
    const result = await api('POST', endpoint, { username, password });
    await showApp(result.user);
    toast(authMode === 'register' ? 'Account created' : 'Welcome back');
  } catch (err) {
    showAuthError(err.message || 'Authentication failed');
  } finally {
    submitBtn.disabled = false;
  }
}

async function signOut() {
  await run(async () => {
    await api('POST', '/api/auth/logout');
    currentUser = null;
    S = { settings: { currency: 'USD' }, cards: [], subscriptions: [], quickLinks: [], studentLoans: [] };
    showAuth('login');
    toast('Signed out');
  });
}

/* ------------------------------------------------------------------ */
/* wiring                                                              */
/* ------------------------------------------------------------------ */

function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function wire() {
  $('#authForm').addEventListener('submit', handleAuthSubmit);
  $('#authSwitchBtn').addEventListener('click', () => {
    setAuthMode(authMode === 'login' ? 'register' : 'login');
    $('#authUsername').focus();
  });
  $('#signOutBtn').addEventListener('click', signOut);
  $('#settingsSignOutBtn').addEventListener('click', signOut);

  $('#addLoanBtn').addEventListener('click', () => openLoanDialog());
  $('#loanForm').addEventListener('submit', saveLoan);

  $('#loanType').addEventListener('change', (event) => {
    if (editingLoanId) return;
    const colorInput = $('#loanColor');
    if (colorInput.value === '#34d399' || colorInput.value === '#8b5cf6') {
      colorInput.value = event.target.value === 'subsidized' ? '#34d399' : '#8b5cf6';
    }
  });

  $('#loanDialog').addEventListener('close', () => {
    editingLoanId = null;
  });

  $('#loanDelete').addEventListener('click', () => {
    const loan = allLoans().find((entry) => entry.id === editingLoanId);
    deleteLoan(loan);
  });

  for (const button of document.querySelectorAll('[data-close]')) {
    button.addEventListener('click', () => {
      const dialog = button.closest('dialog');
      if (dialog) dialog.close();
    });
  }

  for (const dialog of document.querySelectorAll('dialog')) {
    dialog.addEventListener('click', (event) => {
      if (event.target === dialog) dialog.close();
    });
  }

  $('#loanGrid').addEventListener('click', (event) => {
    const addBtn = event.target.closest('[data-add-type]');
    if (addBtn) {
      openLoanDialog(null, addBtn.dataset.addType);
      return;
    }
    const article = event.target.closest('[data-id]');
    if (!article) return;
    const loan = allLoans().find((entry) => entry.id === article.dataset.id);
    if (!loan) return;
    const action = event.target.closest('[data-act]');
    if (!action) {
      openLoanDialog(loan);
      return;
    }
    if (action.dataset.act === 'edit') openLoanDialog(loan);
    else if (action.dataset.act === 'toggle-paid') togglePaidOff(loan);
    else if (action.dataset.act === 'delete') deleteLoan(loan);
  });

  $('#avalancheList').addEventListener('click', (event) => {
    const item = event.target.closest('[data-loan-id]');
    if (!item) return;
    const loan = allLoans().find((entry) => entry.id === item.dataset.loanId);
    if (loan) openLoanDialog(loan);
  });

  $('#search').addEventListener('input', (event) => {
    view.q = event.target.value;
    renderLoans();
  });

  $('#servicerFilter').addEventListener('change', (event) => {
    view.servicer = event.target.value;
    renderLoans();
  });

  $('#typeFilter').addEventListener('change', (event) => {
    view.type = event.target.value;
    renderLoans();
  });

  $('#sortBy').addEventListener('change', (event) => {
    view.sort = event.target.value;
    renderLoans();
  });

  $('#settingsBtn').addEventListener('click', () => {
    renderCurrencySelect();
    $('#settingsDialog').showModal();
  });

  $('#currencySelect').addEventListener('change', changeCurrency);

  $('#importBtn').addEventListener('click', () => $('#importFile').click());

  $('#importFile').addEventListener('change', async (event) => {
    const file = event.target.files && event.target.files[0];
    event.target.value = '';
    if (!file) return;

    let parsed;
    try {
      parsed = JSON.parse(await file.text());
    } catch {
      toast('That file is not valid JSON');
      return;
    }

    if (!confirm('Importing replaces all current cards, bills, and student loans. Continue?')) return;

    await run(async () => {
      S = await api('POST', '/api/import', { state: parsed });
      if (!Array.isArray(S.studentLoans)) S.studentLoans = [];
      fmt = makeFormatter(S.settings.currency);
      render();
      renderCurrencySelect();
      toast('Backup imported');
    });
  });

  document.addEventListener('keydown', (event) => {
    if (!currentUser) return;
    if (event.metaKey || event.ctrlKey || event.altKey) return;
    if (isTyping(event.target) || document.querySelector('dialog[open]')) return;
    if (event.key === '/') {
      event.preventDefault();
      $('#search').focus();
    } else if (event.key.toLowerCase() === 'n') {
      event.preventDefault();
      openLoanDialog();
    }
  });
}

/* ------------------------------------------------------------------ */
/* boot                                                                */
/* ------------------------------------------------------------------ */

async function init() {
  wire();

  try {
    const me = await api('GET', '/api/auth/me');
    if (me.authenticated) {
      await showApp(me.user);
    } else {
      showAuth(me.hasUsers ? 'login' : 'register');
    }
  } catch (err) {
    console.error(err);
    showAuth('login');
    showAuthError(err.message || 'Could not reach server');
  }
}

init();
