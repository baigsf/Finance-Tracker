const PRESETS = [
  { name: 'YouTube Premium', url: 'https://youtube.com', color: '#ff0033', category: 'Entertainment' },
  { name: 'Proton', url: 'https://proton.me', color: '#6d4aff', category: 'Privacy' },
  { name: 'T3 Chat', url: 'https://t3.chat', color: '#8b5cf6', category: 'AI' },
  { name: 'Obsidian', url: 'https://obsidian.md', color: '#7c3aed', category: 'Productivity' },
  { name: 'NextDNS', url: 'https://nextdns.io', color: '#00c2a8', category: 'Privacy' },
  { name: 'iCloud+', url: 'https://icloud.com', color: '#3693f3', category: 'Storage' },
  { name: 'Cloudflare', url: 'https://cloudflare.com', color: '#f6821f', category: 'Domains' },
  { name: 'Netflix', url: 'https://netflix.com', color: '#e50914', category: 'Entertainment' },
  { name: 'Spotify', url: 'https://spotify.com', color: '#1db954', category: 'Music' },
  { name: 'GitHub', url: 'https://github.com', color: '#6e7681', category: 'Productivity' },
  { name: '1Password', url: 'https://1password.com', color: '#3b66f5', category: 'Privacy' },
];

const CURRENCIES = [
  'USD', 'EUR', 'GBP', 'CAD', 'AUD', 'NZD', 'CHF', 'JPY', 'INR',
  'SGD', 'HKD', 'SEK', 'NOK', 'DKK', 'PLN', 'BRL', 'MXN', 'ZAR',
];

let S = { settings: { currency: 'USD' }, cards: [], subscriptions: [] };
let view = { q: '', cycle: 'all', card: 'all', sort: 'renewal' };
let editingSubId = null;
let fmt = makeFormatter('USD');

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
/* logos                                                               */
/* ------------------------------------------------------------------ */

function logoSrc(sub) {
  if (sub.logo) return sub.logo;
  if (sub.url) return `/api/logo?u=${encodeURIComponent(sub.url)}`;
  return '';
}

function logoHTML(sub, className = 'logo') {
  const initial = esc(String(sub.name || '?').trim().charAt(0).toUpperCase() || '?');
  const color = /^#[0-9a-f]{6}$/i.test(sub.color || '') ? sub.color : '#8b5cf6';
  const src = logoSrc(sub);
  const image = src
    ? `<img src="${esc(src)}" alt="" loading="lazy" referrerpolicy="no-referrer" onerror="this.remove()">`
    : '';
  return `<span class="${className}" style="--logo-color:${color}"><span class="logo-fallback">${initial}</span>${image}</span>`;
}

/* ------------------------------------------------------------------ */
/* rendering                                                           */
/* ------------------------------------------------------------------ */

function render() {
  renderHeader();
  renderStats();
  renderSubs();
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
  const card = cardOf(sub.cardId);
  const paused = sub.active === false;
  const price = money(sub.priceCents);
  const period = sub.cycle === 'yearly' ? 'yr' : 'mo';
  const equiv = sub.cycle === 'yearly'
    ? `${money(Math.round((sub.priceCents || 0) / 12))}/mo equivalent`
    : `${money((sub.priceCents || 0) * 12)}/yr`;

  return `<article class="sub${paused ? ' is-paused' : ''}" data-id="${esc(sub.id)}" style="--c:${esc(sub.color)}">
    <div class="sub-head">
      ${logoHTML(sub)}
      <div class="sub-title">
        <h3>${esc(sub.name)}</h3>
        <p>${esc(sub.category || (sub.cycle === 'yearly' ? 'Yearly subscription' : 'Monthly subscription'))}${paused ? ' · paused' : ''}</p>
      </div>
      <div class="sub-cost">
        <strong>${price}</strong>
        <span>/${period}</span>
      </div>
    </div>
    <div class="chips">
      ${cardChip(sub)}
      ${renewalChip(sub)}
    </div>
    ${sub.notes ? `<p class="sub-notes">${esc(sub.notes)}</p>` : ''}
    <div class="sub-foot">
      <span class="equiv">${equiv}</span>
      <div class="sub-tools">
        <button type="button" class="link-btn" data-act="edit">Edit</button>
        <button type="button" class="link-btn" data-act="toggle">${paused ? 'Resume' : 'Pause'}</button>
        <button type="button" class="link-btn danger" data-act="delete">Delete</button>
      </div>
    </div>
  </article>`;
}

function filteredSubs() {
  const query = view.q.trim().toLowerCase();
  const list = S.subscriptions
    .filter((sub) => view.cycle === 'all' || sub.cycle === view.cycle)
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

function renderSubs() {
  const grid = $('#subGrid');
  const empty = $('#emptyState');
  const toolbar = $('#toolbar');

  if (!S.subscriptions.length) {
    grid.innerHTML = '';
    grid.hidden = true;
    empty.hidden = false;
    toolbar.hidden = true;
    return;
  }

  grid.hidden = false;
  empty.hidden = true;
  toolbar.hidden = false;

  const list = filteredSubs();
  if (!list.length) {
    grid.innerHTML = '<p class="no-matches">No subscriptions match those filters.</p>';
    return;
  }
  grid.innerHTML = list.map(subCardHTML).join('');
}

function renderUpcoming() {
  const el = $('#upcoming');
  const items = renewalList().filter((item) => item.days <= 60).slice(0, 8);

  if (!items.length) {
    el.innerHTML = '<li class="panel-empty">Nothing renews in the next 60 days.</li>';
    return;
  }

  el.innerHTML = items.map(({ sub, date, days }) => {
    const card = cardOf(sub.cardId);
    const cycle = sub.cycle === 'yearly' ? 'Yearly' : 'Monthly';
    const meta = [cycle, card ? `${card.name}${card.last4 ? ` ••${card.last4}` : ''}` : 'No card'].join(' · ');
    return `<li class="upcoming-item" data-sub-id="${esc(sub.id)}" title="Edit ${esc(sub.name)}">
      <div class="date-badge${days <= 7 ? ' soon' : ''}">
        <span>${monthShort.format(date).toUpperCase()}</span>
        <strong>${date.getDate()}</strong>
      </div>
      <div class="u-main">
        <span class="u-name">${esc(sub.name)}</span>
        <span class="u-sub">${esc(meta)} · ${relativeDays(days)}</span>
      </div>
      <span class="u-amt">${money(sub.priceCents)}</span>
    </li>`;
  }).join('');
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

function openSubDialog(sub = null) {
  editingSubId = sub ? sub.id : null;
  const dialog = $('#subDialog');
  if (dialog.open) return;

  $('#subForm').reset();
  $('#subDialogTitle').textContent = sub ? 'Edit subscription' : 'Add subscription';
  $('#subDelete').hidden = !sub;
  $('#subActive').checked = true;
  $('#subColor').value = '#8b5cf6';
  $('#subCycle').value = 'monthly';
  fillCardSelect('');

  if (sub) {
    $('#subName').value = sub.name || '';
    $('#subPrice').value = centsToInput(sub.priceCents);
    $('#subCycle').value = sub.cycle === 'yearly' ? 'yearly' : 'monthly';
    $('#subRenewal').value = sub.nextRenewal || '';
    $('#subCategory').value = sub.category || '';
    $('#subColor').value = /^#[0-9a-f]{6}$/i.test(sub.color || '') ? sub.color : '#8b5cf6';
    $('#subUrl').value = sub.url || '';
    $('#subLogo').value = sub.logo || '';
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
    url: $('#subUrl').value.trim(),
    logo: $('#subLogo').value.trim(),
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
/* wiring                                                              */
/* ------------------------------------------------------------------ */

function renderPresets() {
  $('#presets').innerHTML = PRESETS.map((preset, index) =>
    `<button type="button" class="preset" data-preset="${index}">${logoHTML({ name: preset.name, url: preset.url, color: preset.color }, 'logo logo-xs')}<span>${esc(preset.name)}</span></button>`,
  ).join('');
}

function isTyping(target) {
  if (!target) return false;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable;
}

function wire() {
  $('#addSubBtn').addEventListener('click', () => openSubDialog());
  $('#emptyAddBtn').addEventListener('click', () => openSubDialog());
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

  $('#upcoming').addEventListener('click', (event) => {
    const item = event.target.closest('[data-sub-id]');
    if (!item) return;
    const sub = S.subscriptions.find((entry) => entry.id === item.dataset.subId);
    if (sub) openSubDialog(sub);
  });

  $('#search').addEventListener('input', (event) => {
    view.q = event.target.value;
    renderSubs();
  });

  $('#cycleFilter').addEventListener('change', (event) => {
    view.cycle = event.target.value;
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

  $('#presets').addEventListener('click', (event) => {
    const button = event.target.closest('[data-preset]');
    if (!button) return;
    const preset = PRESETS[Number(button.dataset.preset)];
    if (!preset) return;
    $('#subName').value = preset.name;
    $('#subUrl').value = preset.url;
    $('#subCategory').value = preset.category || '';
    $('#subColor').value = preset.color;
    $('#subPrice').focus();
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
  renderPresets();
  wire();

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

init();
