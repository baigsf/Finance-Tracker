const CURRENCIES = [
  'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'JPY', 'INR',
  'SGD', 'HKD', 'SEK', 'NOK', 'DKK', 'PLN', 'BRL', 'MXN', 'ZAR',
];

let S = { settings: { currency: 'USD' }, cards: [], subscriptions: [], quickLinks: [] };
let view = { q: '', card: 'all', sort: 'renewal' };
let calView = (() => {
  const now = new Date();
  return { year: now.getFullYear(), month: now.getMonth(), selectedDay: null };
})();
let editingSubId = null;
let editingQuickLinkId = null;
let fmt = makeFormatter('USD');
let currentUser = null;
let authMode = 'login';

const $ = (selector, root = document) => root.querySelector(selector);

/* ------------------------------------------------------------------ */
/* small helpers                                                       */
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

const esc = (value) =>
  String(value == null ? '' : value).replace(/[&<>"']/g, (char) => ({
    '&': '&amp;',
    '<': '&lt;',
    '>': '&gt;',
    '"': '&quot;',
    "'": '&#39;',
  })[char]);

const centsToInput = (cents) => String((Number(cents) || 0) / 100);

const monthShort = new Intl.DateTimeFormat(navigator.language || undefined, { month: 'short' });
const monthLongFmt = new Intl.DateTimeFormat(navigator.language || undefined, { month: 'long' });
const monthYearFmt = new Intl.DateTimeFormat(navigator.language || undefined, {
  month: 'long', year: 'numeric',
});
const dateShortFmt = new Intl.DateTimeFormat(navigator.language || undefined, { month: 'short', day: 'numeric' });
const dateFullFmt = new Intl.DateTimeFormat(navigator.language || undefined, {
  month: 'short', day: 'numeric', year: 'numeric',
});

const isoDay = (date) => {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
};

function parseDay(value) {
  if (!value) return null;
  const [year, month, day] = String(value).split('-').map(Number);
  if (!year || !month || !day) return null;
  const date = new Date(year, month - 1, day);
  return Number.isNaN(date.getTime()) ? null : date;
}

const startOfToday = () => {
  const now = new Date();
  return new Date(now.getFullYear(), now.getMonth(), now.getDate());
};

const daysBetween = (from, to) => Math.round((to - from) / 86400000);

function fmtDate(date) {
  if (!date) return '—';
  return date.getFullYear() === new Date().getFullYear()
    ? dateShortFmt.format(date)
    : dateFullFmt.format(date);
}

function relativeDays(days) {
  if (days <= 0) return 'today';
  if (days === 1) return 'tomorrow';
  return `in ${days} days`;
}

function addMonthsClamped(date, months) {
  const base = new Date(date.getFullYear(), date.getMonth(), 1);
  const target = new Date(base.getFullYear(), base.getMonth() + months, 1);
  const lastDay = new Date(target.getFullYear(), target.getMonth() + 1, 0).getDate();
  target.setDate(Math.min(date.getDate(), lastDay));
  return target;
}

function upcomingDate(sub) {
  const stored = parseDay(sub.nextRenewal);
  if (!stored) return null;
  const today = startOfToday();
  if (stored >= today) return stored;

  const step = sub.cycle === 'yearly' ? 12 : 1;
  let date = stored;
  let guard = 0;
  while (date < today && guard < 1200) {
    date = addMonthsClamped(date, step);
    guard += 1;
  }
  return date;
}

const monthlyCents = (sub) =>
  sub.cycle === 'yearly' ? Math.round((sub.priceCents || 0) / 12) : sub.priceCents || 0;

const yearlyCents = (sub) =>
  sub.cycle === 'yearly' ? sub.priceCents || 0 : (sub.priceCents || 0) * 12;

const activeSubs = () => S.subscriptions.filter((sub) => sub.active !== false);

const cardOf = (id) => S.cards.find((card) => card.id === id);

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
/* toast                                                               */
/* ------------------------------------------------------------------ */

let toastTimer = null;

function toast(message) {
  const el = $('#toast');
  el.textContent = message;
  el.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => el.classList.remove('show'), 2400);
}

/* ------------------------------------------------------------------ */
/* colored tiles                                                       */
/* ------------------------------------------------------------------ */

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
  renderSubs();
  renderQuickLinks();
  renderUpcoming();
  renderCardTotals();
  renderCardFilterOptions();
}

function renderHeader() {
  const active = activeSubs();
  const monthly = active.reduce((sum, sub) => sum + monthlyCents(sub), 0);
  $('#brandSub').textContent = S.subscriptions.length
    ? `${active.length} active · ${money(monthly)}/mo`
    : 'Monthly and yearly subscriptions, in one place';
}

function renderStats() {
  const active = activeSubs();
  const monthly = active.reduce((sum, sub) => sum + monthlyCents(sub), 0);
  const yearly = active.reduce((sum, sub) => sum + yearlyCents(sub), 0);
  const paused = S.subscriptions.length - active.length;

  $('#statMonthly').textContent = money(monthly);
  $('#statYearly').textContent = money(yearly);
  $('#statCount').textContent = String(active.length);
  $('#statPaused').textContent = paused ? `${paused} paused` : 'none paused';

  const next = nextRenewal();
  if (next) {
    $('#statNext').textContent = fmtDate(next.date);
    $('#statNextSub').textContent = `${next.sub.name} · ${relativeDays(next.days)}`;
  } else {
    $('#statNext').textContent = '—';
    $('#statNextSub').textContent = 'no renewal dates set';
  }
}

function renewalList() {
  const list = [];
  for (const sub of activeSubs()) {
    const date = upcomingDate(sub);
    if (!date) continue;
    list.push({ sub, date, days: daysBetween(startOfToday(), date) });
  }
  return list.sort((a, b) => a.date - b.date);
}

function nextRenewal() {
  return renewalList()[0] || null;
}

function cardChip(sub) {
  const card = cardOf(sub.cardId);
  if (!card) return '<span class="chip muted">No card</span>';
  return `<span class="chip"><span class="dot" style="background:${esc(card.color)}"></span>${esc(card.name)}${card.last4 ? ` ••${esc(card.last4)}` : ''}</span>`;
}

function renewalChip(sub) {
  const date = upcomingDate(sub);
  if (!date) return '<span class="chip muted">No renewal date</span>';
  const days = daysBetween(startOfToday(), date);
  const soon = days <= 7 ? ' renewal-due' : '';
  return `<span class="chip${soon}"><span class="dot" style="background:currentColor;opacity:.55"></span>${fmtDate(date)} · ${relativeDays(days)}</span>`;
}

function subCardHTML(sub) {
  const paused = sub.active === false;
  const period = sub.cycle === 'yearly' ? 'yr' : 'mo';
  const equiv = sub.cycle === 'yearly'
    ? `${money(Math.round((sub.priceCents || 0) / 12))}/mo equiv`
    : `${money((sub.priceCents || 0) * 12)}/yr`;
  const category = sub.category || (sub.cycle === 'yearly' ? 'Yearly' : 'Monthly');

  return `<article class="sub${paused ? ' is-paused' : ''}" data-id="${esc(sub.id)}">
    ${tileHTML(sub.name, sub.color)}
    <div class="sub-body">
      <div class="sub-title-row">
        <h3>${esc(sub.name)}</h3>
        <span class="sub-cat">${esc(category)}${paused ? ' · paused' : ''}</span>
      </div>
      <div class="chips">
        ${cardChip(sub)}
        ${renewalChip(sub)}
      </div>
      ${sub.notes ? `<p class="sub-notes">${esc(sub.notes)}</p>` : ''}
    </div>
    <div class="sub-cost">
      <span class="cost-line"><strong>${money(sub.priceCents)}</strong><span class="per">/${period}</span></span>
      <span class="equiv">${equiv}</span>
    </div>
    <div class="sub-tools">
      <button type="button" class="link-btn" data-act="edit">Edit</button>
      <button type="button" class="link-btn" data-act="toggle">${paused ? 'Resume' : 'Pause'}</button>
      <button type="button" class="link-btn danger" data-act="delete">Delete</button>
    </div>
  </article>`;
}

function filteredSubs() {
  const query = view.q.trim().toLowerCase();
  const list = S.subscriptions
    .filter((sub) => {
      if (view.card === 'all') return true;
      if (view.card === 'none') return !sub.cardId;
      return sub.cardId === view.card;
    })
    .filter((sub) => {
      if (!query) return true;
      return [sub.name, sub.category, sub.notes].join(' ').toLowerCase().includes(query);
    });

  list.sort((a, b) => {
    if (view.sort === 'price') return (b.priceCents || 0) - (a.priceCents || 0);
    if (view.sort === 'name') return a.name.localeCompare(b.name);
    if (view.sort === 'added') return String(b.createdAt).localeCompare(String(a.createdAt));

    const da = upcomingDate(a);
    const db = upcomingDate(b);
    if (da && db) return da - db;
    if (da) return -1;
    if (db) return 1;
    return a.name.localeCompare(b.name);
  });

  return list;
}

function subSectionHTML(title, cycle, items, isFiltered) {
  if (isFiltered && !items.length) return '';

  const activeTotal = items
    .filter((sub) => sub.active !== false)
    .reduce((sum, sub) => sum + (sub.priceCents || 0), 0);
  const period = cycle === 'yearly' ? 'yr' : 'mo';

  return `<section class="sub-section" data-cycle-section="${cycle}">
    <div class="sub-section-head">
      <div class="sub-section-title">
        <h2>${title}</h2>
        <span class="section-count">${items.length}</span>
      </div>
      <div class="sub-section-meta">
        ${items.length ? `<span class="section-total">${money(activeTotal)}/${period}</span>` : ''}
        <button type="button" class="section-add-btn" data-add-cycle="${cycle}">+ Add</button>
      </div>
    </div>
    ${items.length
      ? `<div class="sub-section-list">${items.map(subCardHTML).join('')}</div>`
      : `<p class="sub-section-empty">No ${cycle} subscriptions yet.</p>`}
  </section>`;
}

function renderSubs() {
  const grid = $('#subGrid');
  const toolbar = $('#toolbar');

  toolbar.hidden = !S.subscriptions.length;

  const list = filteredSubs();
  const isFiltered = Boolean(view.q.trim() || view.card !== 'all');
  if (S.subscriptions.length && !list.length) {
    grid.innerHTML = '<p class="no-matches">No subscriptions match those filters.</p>';
    return;
  }

  const monthly = list.filter((sub) => sub.cycle !== 'yearly');
  const yearly = list.filter((sub) => sub.cycle === 'yearly');

  grid.innerHTML = [
    subSectionHTML('Monthly', 'monthly', monthly, isFiltered),
    subSectionHTML('Yearly', 'yearly', yearly, isFiltered),
  ].join('');
}

function formatHost(url) {
  try {
    return new URL(url).hostname.replace(/^www\./i, '');
  } catch {
    return url;
  }
}

function renderQuickLinks() {
  const el = $('#quickLinksList');
  const links = Array.isArray(S.quickLinks) ? S.quickLinks : [];

  if (!links.length) {
    el.innerHTML = '<li class="panel-empty">Save links to your banks and finance portals for one-click access.</li>';
    return;
  }

  el.innerHTML = links.map((link) => `<li class="quick-link-item" data-link-id="${esc(link.id)}">
    <a class="quick-link-anchor" href="${esc(link.url)}" target="_blank" rel="noopener noreferrer" title="${esc(link.url)}">
      <span class="quick-link-info">
        <span class="quick-link-name">${esc(link.name)}</span>
        <span class="quick-link-host">${esc(formatHost(link.url))}</span>
      </span>
      <span class="quick-link-ext" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M7 17 17 7"></path>
          <path d="M8 7h9v9"></path>
        </svg>
      </span>
    </a>
    <div class="quick-link-actions">
      <button type="button" class="icon-btn" data-link-act="edit" title="Edit link" aria-label="Edit ${esc(link.name)}">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">
          <path d="M12 20h9"></path>
          <path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"></path>
        </svg>
      </button>
      <button type="button" class="icon-btn danger" data-link-act="delete" title="Remove link" aria-label="Remove ${esc(link.name)}">
        <svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round">
          <path d="M6 6l12 12M18 6 6 18"></path>
        </svg>
      </button>
    </div>
  </li>`).join('');
}

function openQuickLinkForm(link = null) {
  editingQuickLinkId = link ? link.id : null;
  const form = $('#quickLinkForm');
  form.hidden = false;
  $('#quickLinkName').value = link ? link.name : '';
  $('#quickLinkUrl').value = link ? link.url : '';
  $('#saveQuickLinkBtn').textContent = link ? 'Update link' : 'Save link';
  requestAnimationFrame(() => $('#quickLinkName').focus());
}

function closeQuickLinkForm() {
  editingQuickLinkId = null;
  const form = $('#quickLinkForm');
  form.reset();
  form.hidden = true;
}

async function saveQuickLink(event) {
  event.preventDefault();
  const name = $('#quickLinkName').value.trim();
  const url = $('#quickLinkUrl').value.trim();

  if (!name) {
    toast('Give the link a name');
    $('#quickLinkName').focus();
    return;
  }
  if (!url) {
    toast('Enter a URL');
    $('#quickLinkUrl').focus();
    return;
  }

  await run(async () => {
    const isEditing = Boolean(editingQuickLinkId);
    S = isEditing
      ? await api('PUT', `/api/quick-links/${editingQuickLinkId}`, { name, url })
      : await api('POST', '/api/quick-links', { name, url });
    closeQuickLinkForm();
    renderQuickLinks();
    toast(isEditing ? 'Link updated' : 'Link added');
  });
}

async function deleteQuickLink(link) {
  if (!link) return;
  if (!confirm(`Remove quick link “${link.name}”?`)) return;
  await run(async () => {
    S = await api('DELETE', `/api/quick-links/${link.id}`);
    if (editingQuickLinkId === link.id) closeQuickLinkForm();
    renderQuickLinks();
    toast('Link removed');
  });
}

const safeHexColor = (color) => (/^#[0-9a-f]{6}$/i.test(color || '') ? color : '#8b5cf6');

function renewalsInMonth(year, month) {
  const today = startOfToday();
  const list = [];
  for (const sub of activeSubs()) {
    const anchor = parseDay(sub.nextRenewal);
    if (!anchor) continue;
    const monthsDiff = (year - anchor.getFullYear()) * 12 + (month - anchor.getMonth());
    if (monthsDiff < 0) continue;
    if (sub.cycle === 'yearly' && monthsDiff % 12 !== 0) continue;
    const date = addMonthsClamped(anchor, monthsDiff);
    if (date < today) continue;
    list.push({ sub, date, days: daysBetween(today, date), key: isoDay(date) });
  }
  return list.sort((a, b) => a.date - b.date || a.sub.name.localeCompare(b.sub.name));
}

function upcomingItemHTML({ sub, date, days }) {
  const card = cardOf(sub.cardId);
  const cycle = sub.cycle === 'yearly' ? 'Yearly' : 'Monthly';
  const meta = [cycle, card ? `${card.name}${card.last4 ? ` ••${card.last4}` : ''}` : 'No card'].join(' · ');
  return `<li class="upcoming-item" data-sub-id="${esc(sub.id)}" title="Edit ${esc(sub.name)}">
    <div class="date-badge${days <= 7 ? ' soon' : ''}">
      <span>${monthShort.format(date).toUpperCase()}</span>
      <strong>${date.getDate()}</strong>
    </div>
    <div class="u-main">
      <span class="u-name"><span class="u-dot" style="background:${safeHexColor(sub.color)}"></span><span class="u-name-text">${esc(sub.name)}</span></span>
      <span class="u-sub">${esc(meta)} · ${relativeDays(days)}</span>
    </div>
    <span class="u-amt">${money(sub.priceCents)}</span>
  </li>`;
}

function renderUpcoming() {
  const calEl = $('#upcomingCalendar');
  const detailEl = $('#upcomingDetail');
  const summaryEl = $('#upcomingSummary');

  const today = startOfToday();
  const todayKey = isoDay(today);
  const minYear = today.getFullYear();
  const minMonth = today.getMonth();

  if (calView.year < minYear || (calView.year === minYear && calView.month < minMonth)) {
    calView.year = minYear;
    calView.month = minMonth;
    calView.selectedDay = null;
  }

  const { year, month } = calView;
  const isCurrentMonth = year === minYear && month === minMonth;
  const monthStart = new Date(year, month, 1);
  const firstWeekday = monthStart.getDay();
  const daysInMonth = new Date(year, month + 1, 0).getDate();

  const items = renewalsInMonth(year, month);
  const monthTotal = items.reduce((sum, item) => sum + (item.sub.priceCents || 0), 0);
  summaryEl.textContent = items.length
    ? `${items.length} due · ${money(monthTotal)}`
    : 'none due';

  const byDay = new Map();
  for (const item of items) {
    const bucket = byDay.get(item.key);
    if (bucket) bucket.push(item);
    else byDay.set(item.key, [item]);
  }

  const weekdays = ['Su', 'Mo', 'Tu', 'We', 'Th', 'Fr', 'Sa'];
  const cells = [];
  for (let i = 0; i < firstWeekday; i += 1) {
    cells.push('<span class="cal-empty" aria-hidden="true"></span>');
  }

  for (let day = 1; day <= daysInMonth; day += 1) {
    const date = new Date(year, month, day);
    const key = isoDay(date);
    const dayItems = byDay.get(key) || [];
    const isToday = key === todayKey;
    const isPast = date < today;
    const isSelected = calView.selectedDay === key;
    const isSoon = dayItems.length > 0 && dayItems[0].days <= 7;

    const classes = ['cal-day'];
    if (isToday) classes.push('is-today');
    if (isPast) classes.push('is-past');
    if (dayItems.length) classes.push('has-renewal');
    if (isSoon) classes.push('is-soon');
    if (isSelected) classes.push('is-selected');

    const dots = dayItems.length
      ? `<span class="cal-dots">${dayItems
          .slice(0, 3)
          .map(({ sub }) => `<span class="cal-dot" style="background:${safeHexColor(sub.color)}"></span>`)
          .join('')}</span>`
      : '';

    const tip = dayItems.length
      ? `${fmtDate(date)} — ${dayItems.map(({ sub }) => `${sub.name} (${money(sub.priceCents)})`).join(', ')}`
      : fmtDate(date);

    cells.push(`<button type="button" class="${classes.join(' ')}" data-cal-day="${key}" title="${esc(tip)}" aria-pressed="${isSelected ? 'true' : 'false'}">
      <span class="cal-num">${day}</span>
      ${dots}
    </button>`);
  }

  calEl.innerHTML = `<div class="cal-nav">
      <span class="cal-month">${esc(monthYearFmt.format(monthStart))}</span>
      <div class="cal-nav-actions">
        ${isCurrentMonth ? '' : '<button type="button" class="cal-today-btn" data-cal-nav="today">Today</button>'}
        <button type="button" class="icon-btn cal-nav-btn" data-cal-nav="prev" ${isCurrentMonth ? 'disabled' : ''} aria-label="Previous month" title="Previous month">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>
        </button>
        <button type="button" class="icon-btn cal-nav-btn" data-cal-nav="next" aria-label="Next month" title="Next month">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>
        </button>
      </div>
    </div>
    <div class="cal-weekdays">${weekdays.map((d) => `<span>${d}</span>`).join('')}</div>
    <div class="cal-grid">${cells.join('')}</div>`;

  const selectedDate = calView.selectedDay ? parseDay(calView.selectedDay) : null;
  const hasSelectedInMonth = selectedDate
    && selectedDate.getFullYear() === year
    && selectedDate.getMonth() === month;

  if (hasSelectedInMonth) {
    const selectedItems = byDay.get(calView.selectedDay) || [];
    const rel = selectedDate >= today ? ` · ${relativeDays(daysBetween(today, selectedDate))}` : '';
    const head = `<div class="cal-detail-head">
      <span>${esc(fmtDate(selectedDate))}${rel}</span>
      <button type="button" class="cal-link-btn" data-cal-clear>All in ${esc(monthShort.format(monthStart))}</button>
    </div>`;
    const body = selectedItems.length
      ? `<ul class="upcoming">${selectedItems.map(upcomingItemHTML).join('')}</ul>`
      : `<p class="panel-empty cal-empty-msg">No renewals on ${esc(fmtDate(selectedDate))}.</p>`;
    detailEl.innerHTML = head + body;
    return;
  }

  if (items.length) {
    detailEl.innerHTML = `<ul class="upcoming">${items.map(upcomingItemHTML).join('')}</ul>`;
    return;
  }

  const next = nextRenewal();
  if (next && (next.date.getFullYear() !== year || next.date.getMonth() !== month)) {
    detailEl.innerHTML = `<div class="cal-empty-row">
      <span class="panel-empty cal-empty-msg">No renewals in ${esc(monthLongFmt.format(monthStart))}.</span>
      <button type="button" class="cal-link-btn" data-cal-jump="${next.date.getFullYear()}-${next.date.getMonth()}">Next: ${esc(monthShort.format(next.date))} →</button>
    </div>`;
    return;
  }

  detailEl.innerHTML = `<p class="panel-empty cal-empty-msg">No upcoming renewals in ${esc(monthLongFmt.format(monthStart))}.</p>`;
}

function renderCardTotals() {
  const el = $('#cardTotals');
  const groups = S.cards.map((card) => ({
    id: card.id,
    name: card.name,
    last4: card.last4,
    color: card.color,
    total: 0,
  }));

  const none = { id: 'none', name: 'No card', last4: '', color: '#4b5563', total: 0 };
  const map = new Map(groups.map((group) => [group.id, group]));

  for (const sub of activeSubs()) {
    const group = sub.cardId && map.has(sub.cardId) ? map.get(sub.cardId) : none;
    group.total += monthlyCents(sub);
  }

  const visible = [...groups, none].filter((group) => group.total > 0).sort((a, b) => b.total - a.total);

  if (!visible.length) {
    el.innerHTML = '<li class="panel-empty">Assign cards to see spend per card.</li>';
    return;
  }

  const max = Math.max(...visible.map((group) => group.total));
  el.innerHTML = visible.map((group) => {
    const width = Math.max(3, Math.round((group.total / max) * 100));
    const label = `${esc(group.name)}${group.last4 ? ` ••${esc(group.last4)}` : ''}`;
    return `<li>
      <div class="card-total-head">
        <span class="dot" style="background:${esc(group.color)}"></span>
        <span class="name">${label}</span>
        <span class="amt">${money(group.total)}</span>
      </div>
      <div class="bar" style="--c:${esc(group.color)}"><span style="width:${width}%"></span></div>
    </li>`;
  }).join('');
}

function renderCardFilterOptions() {
  const select = $('#cardFilter');
  const current = view.card;
  const options = ['<option value="all">All cards</option>', '<option value="none">No card</option>']
    .concat(S.cards.map((card) => `<option value="${esc(card.id)}">${esc(card.name)}${card.last4 ? ` ••${esc(card.last4)}` : ''}</option>`));
  select.innerHTML = options.join('');
  const stillExists = current === 'all' || current === 'none' || S.cards.some((card) => card.id === current);
  view.card = stillExists ? current : 'all';
  select.value = view.card;
}

/* ------------------------------------------------------------------ */
/* subscription dialog                                                 */
/* ------------------------------------------------------------------ */

function fillCardSelect(selected) {
  const select = $('#subCard');
  const options = ['<option value="">No card</option>'].concat(
    S.cards.map((card) => `<option value="${esc(card.id)}">${esc(card.name)}${card.last4 ? ` ••${esc(card.last4)}` : ''}</option>`),
  );
  select.innerHTML = options.join('');
  select.value = selected && S.cards.some((card) => card.id === selected) ? selected : '';
}

function openSubDialog(sub = null, defaultCycle = 'monthly') {
  editingSubId = sub ? sub.id : null;
  const dialog = $('#subDialog');
  if (dialog.open) return;

  $('#subForm').reset();
  $('#subDialogTitle').textContent = sub ? 'Edit subscription' : 'Add subscription';
  $('#subDelete').hidden = !sub;
  $('#subActive').checked = true;
  $('#subColor').value = '#8b5cf6';
  $('#subCycle').value = defaultCycle === 'yearly' ? 'yearly' : 'monthly';
  fillCardSelect('');

  if (sub) {
    $('#subName').value = sub.name || '';
    $('#subPrice').value = centsToInput(sub.priceCents);
    $('#subCycle').value = sub.cycle === 'yearly' ? 'yearly' : 'monthly';
    $('#subRenewal').value = sub.nextRenewal || '';
    $('#subCategory').value = sub.category || '';
    $('#subColor').value = /^#[0-9a-f]{6}$/i.test(sub.color || '') ? sub.color : '#8b5cf6';
    $('#subNotes').value = sub.notes || '';
    $('#subActive').checked = sub.active !== false;
    fillCardSelect(sub.cardId || '');
  }

  dialog.showModal();
  requestAnimationFrame(() => $('#subName').focus());
}

function closeDialogs() {
  for (const dialog of document.querySelectorAll('dialog[open]')) dialog.close();
}

async function saveSub(event) {
  event.preventDefault();
  const name = $('#subName').value.trim();
  if (!name) {
    toast('Give the subscription a name');
    $('#subName').focus();
    return;
  }

  const payload = {
    name,
    priceCents: Math.round((parseFloat($('#subPrice').value) || 0) * 100),
    cycle: $('#subCycle').value,
    nextRenewal: $('#subRenewal').value || null,
    cardId: $('#subCard').value || null,
    category: $('#subCategory').value.trim(),
    notes: $('#subNotes').value.trim(),
    color: $('#subColor').value,
    active: $('#subActive').checked,
  };

  await run(async () => {
    S = editingSubId
      ? await api('PUT', `/api/subscriptions/${editingSubId}`, payload)
      : await api('POST', '/api/subscriptions', payload);
    $('#subDialog').close();
    render();
    toast(editingSubId ? 'Subscription updated' : 'Subscription added');
  });
}

async function deleteSub(sub) {
  if (!sub) return;
  if (!confirm(`Delete “${sub.name}”? This can't be undone.`)) return;
  await run(async () => {
    S = await api('DELETE', `/api/subscriptions/${sub.id}`);
    if ($('#subDialog').open) $('#subDialog').close();
    render();
    toast('Subscription deleted');
  });
}

async function toggleSub(sub) {
  await run(async () => {
    S = await api('PUT', `/api/subscriptions/${sub.id}`, { ...sub, active: sub.active === false });
    render();
    toast(sub.active === false ? 'Subscription resumed' : 'Subscription paused');
  });
}

/* ------------------------------------------------------------------ */
/* cards dialog                                                        */
/* ------------------------------------------------------------------ */

function renderCardsModal() {
  const list = $('#cardList');
  if (!S.cards.length) {
    list.innerHTML = '<p class="panel-empty">No cards yet. Add one above to tag your subscriptions.</p>';
    return;
  }

  list.innerHTML = S.cards.map((card) => `<div class="card-row" data-id="${esc(card.id)}">
    <input type="color" class="card-color" value="${esc(card.color)}" aria-label="Color for ${esc(card.name)}">
    <div class="card-fields">
      <input class="card-name" value="${esc(card.name)}" placeholder="Card name" maxlength="40" aria-label="Card name">
      <input class="card-last4" value="${esc(card.last4)}" placeholder="Last 4" maxlength="4" inputmode="numeric" aria-label="Last 4 digits">
    </div>
    <button type="button" class="icon-btn danger" data-act="delete-card" title="Delete card" aria-label="Delete ${esc(card.name)}">
      <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6 6 18"/></svg>
    </button>
  </div>`).join('');
}

async function saveCardRow(row) {
  const card = S.cards.find((entry) => entry.id === row.dataset.id);
  if (!card) return;
  const payload = {
    name: row.querySelector('.card-name').value.trim(),
    last4: row.querySelector('.card-last4').value.trim(),
    color: row.querySelector('.card-color').value,
    issuer: card.issuer || '',
  };
  if (!payload.name) {
    renderCardsModal();
    toast('Card name cannot be empty');
    return;
  }
  try {
    S = await api('PUT', `/api/cards/${card.id}`, payload);
    render();
    toast('Card updated');
  } catch (err) {
    console.error(err);
    renderCardsModal();
    toast(err.message || 'Could not update card');
  }
}

async function addCard(event) {
  event.preventDefault();
  const name = $('#newCardName').value.trim();
  if (!name) {
    $('#newCardName').focus();
    return;
  }
  await run(async () => {
    S = await api('POST', '/api/cards', {
      name,
      last4: $('#newCardLast4').value.trim(),
      color: $('#newCardColor').value,
    });
    $('#newCardName').value = '';
    $('#newCardLast4').value = '';
    renderCardsModal();
    render();
    toast('Card added');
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
    ? 'Set up your account to keep your subscriptions private.'
    : 'Enter your credentials to view your recurring spend.';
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
    fmt = makeFormatter(S.settings.currency);
    render();
  } catch (err) {
    console.error(err);
    $('#brandSub').textContent = 'Could not load your data';
    toast(err.message || 'Could not load subscriptions');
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
    closeQuickLinkForm();
    S = { settings: { currency: 'USD' }, cards: [], subscriptions: [], quickLinks: [] };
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

  $('#addSubBtn').addEventListener('click', () => openSubDialog());
  $('#subForm').addEventListener('submit', saveSub);

  $('#subDialog').addEventListener('close', () => {
    editingSubId = null;
  });

  $('#subDelete').addEventListener('click', () => {
    const sub = S.subscriptions.find((entry) => entry.id === editingSubId);
    deleteSub(sub);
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

  $('#subGrid').addEventListener('click', (event) => {
    const addBtn = event.target.closest('[data-add-cycle]');
    if (addBtn) {
      openSubDialog(null, addBtn.dataset.addCycle);
      return;
    }
    const article = event.target.closest('[data-id]');
    if (!article) return;
    const sub = S.subscriptions.find((entry) => entry.id === article.dataset.id);
    if (!sub) return;
    const action = event.target.closest('[data-act]');
    if (!action) {
      openSubDialog(sub);
      return;
    }
    if (action.dataset.act === 'edit') openSubDialog(sub);
    else if (action.dataset.act === 'toggle') toggleSub(sub);
    else if (action.dataset.act === 'delete') deleteSub(sub);
  });

  $('#toggleQuickLinkFormBtn').addEventListener('click', () => {
    const form = $('#quickLinkForm');
    if (!form.hidden && !editingQuickLinkId) closeQuickLinkForm();
    else openQuickLinkForm();
  });

  $('#cancelQuickLinkBtn').addEventListener('click', closeQuickLinkForm);
  $('#quickLinkForm').addEventListener('submit', saveQuickLink);

  $('#quickLinksList').addEventListener('click', (event) => {
    const btn = event.target.closest('[data-link-act]');
    if (!btn) return;
    const item = btn.closest('[data-link-id]');
    if (!item) return;
    const link = (S.quickLinks || []).find((entry) => entry.id === item.dataset.linkId);
    if (!link) return;
    if (btn.dataset.linkAct === 'edit') openQuickLinkForm(link);
    else if (btn.dataset.linkAct === 'delete') deleteQuickLink(link);
  });

  $('#upcomingCalendar').addEventListener('click', (event) => {
    const navBtn = event.target.closest('[data-cal-nav]');
    if (navBtn && !navBtn.disabled) {
      const action = navBtn.dataset.calNav;
      const today = startOfToday();
      if (action === 'today') {
        calView.year = today.getFullYear();
        calView.month = today.getMonth();
      } else if (action === 'prev') {
        const prev = new Date(calView.year, calView.month - 1, 1);
        calView.year = prev.getFullYear();
        calView.month = prev.getMonth();
      } else if (action === 'next') {
        const next = new Date(calView.year, calView.month + 1, 1);
        calView.year = next.getFullYear();
        calView.month = next.getMonth();
      }
      calView.selectedDay = null;
      renderUpcoming();
      return;
    }

    const dayBtn = event.target.closest('[data-cal-day]');
    if (dayBtn) {
      const key = dayBtn.dataset.calDay;
      calView.selectedDay = calView.selectedDay === key ? null : key;
      renderUpcoming();
    }
  });

  $('#upcomingDetail').addEventListener('click', (event) => {
    if (event.target.closest('[data-cal-clear]')) {
      calView.selectedDay = null;
      renderUpcoming();
      return;
    }

    const jumpBtn = event.target.closest('[data-cal-jump]');
    if (jumpBtn) {
      const [y, m] = jumpBtn.dataset.calJump.split('-').map(Number);
      if (Number.isFinite(y) && Number.isFinite(m)) {
        calView.year = y;
        calView.month = m;
        calView.selectedDay = null;
        renderUpcoming();
      }
      return;
    }

    const item = event.target.closest('[data-sub-id]');
    if (!item) return;
    const sub = S.subscriptions.find((entry) => entry.id === item.dataset.subId);
    if (sub) openSubDialog(sub);
  });

  $('#search').addEventListener('input', (event) => {
    view.q = event.target.value;
    renderSubs();
  });

  $('#cardFilter').addEventListener('change', (event) => {
    view.card = event.target.value;
    renderSubs();
  });

  $('#sortBy').addEventListener('change', (event) => {
    view.sort = event.target.value;
    renderSubs();
  });

  $('#cardsBtn').addEventListener('click', () => {
    renderCardsModal();
    $('#cardsDialog').showModal();
  });

  $('#cardForm').addEventListener('submit', addCard);

  $('#cardList').addEventListener('change', (event) => {
    const row = event.target.closest('.card-row');
    if (row) saveCardRow(row);
  });

  $('#cardList').addEventListener('click', async (event) => {
    const button = event.target.closest('[data-act="delete-card"]');
    if (!button) return;
    const row = button.closest('.card-row');
    const card = S.cards.find((entry) => entry.id === row.dataset.id);
    if (!card) return;
    if (!confirm(`Delete card “${card.name}”? Subscriptions on it will show as “No card”.`)) return;
    await run(async () => {
      S = await api('DELETE', `/api/cards/${card.id}`);
      renderCardsModal();
      render();
      toast('Card deleted');
    });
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

    if (!confirm('Importing replaces all current cards and subscriptions. Continue?')) return;

    await run(async () => {
      S = await api('POST', '/api/import', { state: parsed });
      fmt = makeFormatter(S.settings.currency);
      render();
      renderCardsModal();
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
      openSubDialog();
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
