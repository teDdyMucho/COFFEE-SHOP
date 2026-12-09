// Admin dashboard (FR-009 – FR-013).
// Every request goes through adminApi(), which attaches the CSRF token and
// sends the browser back to the sign-in page when the session has expired.

import { api, el, icon, refreshIcons, formatDate, formatTime, setFieldError, setBusy, statusPill } from './common.js';

let csrfToken = '';
let categories = [];

async function adminApi(path, options = {}) {
  const headers = { ...(options.headers || {}) };
  if (options.method && options.method !== 'GET') headers['X-CSRF-Token'] = csrfToken;
  try {
    return await api(path, { ...options, headers });
  } catch (error) {
    if (error.status === 401) {
      window.location.replace('/login');
      return new Promise(() => {}); // navigation in progress
    }
    throw error;
  }
}

// ---- Small UI helpers ---------------------------------------------------------

function toast(message, isError = false) {
  const region = document.getElementById('toast-region');
  const node = el('div', { class: `toast${isError ? ' is-error' : ''}`, text: message });
  region.append(node);
  setTimeout(() => node.remove(), isError ? 7000 : 4000);
}

function miniButton(label, onClick, variant = '') {
  return el('button', { class: `btn-mini ${variant}`.trim(), type: 'button', text: label, onclick: onClick });
}

function renderTable(table, { caption, columns, rows, empty }) {
  const head = el('thead', {}, [el('tr', {}, columns.map((c) => el('th', { scope: 'col', text: c })))]);
  const body = el(
    'tbody',
    {},
    rows.length
      ? rows.map((cells) => el('tr', {}, cells.map((cell) => el('td', {}, [].concat(cell)))))
      : [el('tr', {}, [el('td', { class: 'cell-empty', colspan: columns.length, text: empty })])]
  );
  table.replaceChildren(el('caption', { class: 'visually-hidden', text: caption }), head, body);
}

function stack(main, ...subs) {
  return [
    el('span', { class: 'cell-strong', text: main }),
    ...subs.filter(Boolean).map((text) => el('span', { class: 'cell-sub', text })),
  ];
}

const infoDialog = document.getElementById('info-dialog');

/** Shows a dialog; resolves with the value of the button that was chosen (or null). */
function showDialog({ title, body, actions }) {
  return new Promise((resolve) => {
    document.getElementById('info-dialog-title').textContent = title;
    document.getElementById('info-dialog-body').replaceChildren(...[].concat(body));
    let result = null;
    const buttons = actions.map((action) =>
      el('button', {
        class: `btn btn-small ${action.primary ? 'btn-dark' : 'btn-outline'}`,
        type: 'button',
        text: action.label,
        onclick: () => {
          result = action.value;
          infoDialog.close();
        },
      })
    );
    document.getElementById('info-dialog-actions').replaceChildren(...buttons);
    infoDialog.addEventListener('close', () => resolve(result), { once: true });
    infoDialog.showModal();
  });
}

function confirmAction(title, message, confirmLabel) {
  return showDialog({
    title,
    body: el('p', { text: message }),
    actions: [
      { label: 'Keep as is', value: false },
      { label: confirmLabel, value: true, primary: true },
    ],
  });
}

function applyFieldErrors(prefix, error, alertBox) {
  alertBox.textContent = error.message;
  alertBox.hidden = false;
  for (const [name, message] of Object.entries(error.fields || {})) {
    const key = name === 'priceCentavos' ? 'price' : name;
    setFieldError(document.getElementById(`${prefix}-${key}`), message);
  }
}

function clearFormErrors(form, alertBox) {
  alertBox.hidden = true;
  for (const input of form.querySelectorAll('[aria-invalid]')) setFieldError(input, '');
}

// ---- Dashboard -------------------------------------------------------------------

const STAT_CARDS = [
  ['totalReservations', 'Total reservations', 'calendar'],
  ['todaysReservations', "Today's reservations", 'calendar-clock'],
  ['upcomingReservations', 'Upcoming reservations', 'calendar-check'],
  ['confirmedReservations', 'Confirmed reservations', 'circle-check'],
  ['pendingReservations', 'Pending reservations', 'hourglass'],
  ['cancelledReservations', 'Cancelled reservations', 'circle-x'],
  ['availableTables', 'Tables available now', 'armchair'],
  ['totalMenuItems', 'Total menu items', 'utensils'],
  ['soldOutProducts', 'Sold-out products', 'ban'],
];

function reservationWhen(r) {
  return stack(formatDate(r.date), `${formatTime(r.time)} – ${formatTime(r.endTime)}`);
}

// ---- Live refresh ------------------------------------------------------------------
// Data shown on the dashboard, reservations and tables views is re-fetched every
// few seconds, so bookings and cancellations made elsewhere (website, chatbot,
// another staff member) appear without reloading. A view is only redrawn when
// its data actually changed, so nothing flickers or loses focus needlessly.
const AUTO_REFRESH_MS = 10000;
const lastSnapshot = {};

/** True when a silent refresh returned the same data as last time (skip redraw). */
function unchanged(key, data, silent) {
  const snapshot = JSON.stringify(data, (name, value) => (name === 'generatedAt' ? undefined : value));
  const same = lastSnapshot[key] === snapshot;
  lastSnapshot[key] = snapshot;
  return silent && same;
}

function reportLoadError(error, silent) {
  if (!silent) toast(error.message, true);
}

async function loadDashboard({ silent = false } = {}) {
  const grid = document.getElementById('stat-grid');
  try {
    const { data } = await adminApi('/api/admin/dashboard');
    if (unchanged('dashboard', data, silent)) return;
    const stats = data.statistics;
    grid.replaceChildren(
      ...STAT_CARDS.map(([key, label, iconName]) =>
        el('div', { class: 'stat-card' }, [
          icon(iconName),
          el('p', { class: 'stat-value', text: key === 'availableTables' ? `${stats[key]} / ${stats.activeTables}` : String(stats[key]) }),
          el('p', { class: 'stat-label', text: label }),
        ])
      )
    );
    const sync = data.sheetSync;
    const syncAlert = document.getElementById('sheet-sync-alert');
    if (sync && sync.configured && (sync.pending > 0 || sync.gaveUp > 0)) {
      const parts = [];
      if (sync.pending) parts.push(`${sync.pending} reservation update(s) are waiting to be sent to the Google Sheet (n8n)`);
      if (sync.gaveUp) parts.push(`${sync.gaveUp} could not be delivered after 7 days of retries`);
      syncAlert.textContent = `${parts.join('; ')}.${sync.lastError ? ` Last error: ${sync.lastError}.` : ''} They are retried automatically; bookings themselves are saved.`;
      syncAlert.hidden = false;
    } else {
      syncAlert.hidden = true;
    }
    document.getElementById('dashboard-updated').textContent =
      `Live figures from the database · ${formatDate(stats.today)} · updated ${new Date(stats.generatedAt).toLocaleTimeString('en-PH')}`;
    renderTable(document.getElementById('dashboard-upcoming'), {
      caption: 'Next reservations',
      columns: ['When', 'Guest', 'Party', 'Table', 'Status'],
      rows: data.upcoming.map((r) => [
        reservationWhen(r),
        stack(r.customerName, r.referenceNumber),
        String(r.guests),
        r.tableNumber,
        statusPill(r.status, r.statusLabel),
      ]),
      empty: 'No upcoming reservations.',
    });
    refreshIcons();
  } catch (error) {
    reportLoadError(error, silent);
  }
}

// ---- Reservations -----------------------------------------------------------------

const reservationState = { page: 1 };
const TRANSITION_LABELS = {
  confirmed: ['Confirm', 'is-primary'],
  completed: ['Complete', ''],
  no_show: ['No-show', ''],
  cancelled: ['Cancel', 'is-danger'],
};

async function changeReservationStatus(reservation, status) {
  if (status === 'cancelled') {
    const ok = await confirmAction(
      'Cancel reservation?',
      `Cancel ${reservation.referenceNumber} for ${reservation.customerName}? ${reservation.tableNumber} will become available again. This cannot be undone.`,
      'Cancel reservation'
    );
    if (!ok) return;
  }
  try {
    const { message } = await adminApi(`/api/admin/reservations/${reservation.id}`, { method: 'PATCH', body: { status } });
    toast(message);
    loadReservations();
  } catch (error) {
    toast(error.message, true);
    loadReservations();
  }
}

async function loadReservations({ silent = false } = {}) {
  const params = new URLSearchParams({ page: String(reservationState.page), pageSize: '20' });
  const search = document.getElementById('filter-search').value.trim();
  const date = document.getElementById('filter-date').value;
  const status = document.getElementById('filter-status').value;
  if (search) params.set('search', search);
  if (date) params.set('date', date);
  if (status) params.set('status', status);

  try {
    const { data } = await adminApi(`/api/admin/reservations?${params}`);
    if (unchanged(`reservations?${params}`, data, silent)) return;
    const { pagination } = data;
    document.getElementById('reservations-summary').textContent =
      `${pagination.total} ${pagination.total === 1 ? 'reservation' : 'reservations'} found`;
    renderTable(document.getElementById('reservations-table'), {
      caption: 'Reservations',
      columns: ['Reference', 'When', 'Guest', 'Contact', 'Party / table', 'Status', 'Actions'],
      rows: data.reservations.map((r) => [
        el('span', { class: 'cell-mono', text: r.referenceNumber }),
        reservationWhen(r),
        stack(r.customerName, r.specialRequests ? `Note: ${r.specialRequests}` : '', `via ${r.source}`),
        stack(r.email, r.phone),
        stack(`${r.guests} ${r.guests === 1 ? 'guest' : 'guests'}`, r.tableNumber),
        statusPill(r.status, r.statusLabel),
        r.allowedTransitions.length
          ? el('div', { class: 'row-actions' }, r.allowedTransitions.map((next) => {
              const [label, variant] = TRANSITION_LABELS[next];
              return miniButton(label, () => changeReservationStatus(r, next), variant);
            }))
          : el('span', { class: 'muted', text: '—' }),
      ]),
      empty: 'No reservations match these filters.',
    });

    const pager = document.getElementById('reservations-pager');
    const previous = miniButton('Previous', () => { reservationState.page -= 1; loadReservations(); });
    const next = miniButton('Next', () => { reservationState.page += 1; loadReservations(); });
    previous.disabled = pagination.page <= 1;
    next.disabled = pagination.page >= pagination.totalPages;
    pager.replaceChildren(el('span', { text: `Page ${pagination.page} of ${pagination.totalPages}` }), previous, next);
  } catch (error) {
    reportLoadError(error, silent);
  }
}

function initReservations() {
  document.getElementById('reservation-filters').addEventListener('submit', (event) => {
    event.preventDefault();
    reservationState.page = 1;
    loadReservations();
  });
  document.getElementById('filter-reset').addEventListener('click', () => {
    document.getElementById('reservation-filters').reset();
    reservationState.page = 1;
    loadReservations();
  });
}

// ---- Menu ---------------------------------------------------------------------------

const menuDialog = document.getElementById('menu-dialog');
const menuForm = document.getElementById('menu-form');
const menuAlert = document.getElementById('menu-form-alert');
let editingItemId = null;
let menuDebounce = null;

async function patchItem(item, body, successMessage) {
  try {
    await adminApi(`/api/admin/menu/${item.id}`, { method: 'PATCH', body });
    toast(successMessage);
    loadMenu();
  } catch (error) {
    toast(error.message, true);
  }
}

async function deleteItem(item) {
  const ok = await confirmAction('Delete product?', `Delete "${item.name}" from the menu? This cannot be undone.`, 'Delete product');
  if (!ok) return;
  try {
    await adminApi(`/api/admin/menu/${item.id}`, { method: 'DELETE' });
    toast('Menu item deleted.');
    loadMenu();
  } catch (error) {
    toast(error.message, true);
  }
}

function openMenuDialog(item) {
  editingItemId = item ? item.id : null;
  clearFormErrors(menuForm, menuAlert);
  menuForm.reset();
  document.getElementById('menu-dialog-title').textContent = item ? 'Edit product' : 'Add product';
  document.getElementById('item-categoryId').replaceChildren(
    ...categories.map((c) => el('option', { value: String(c.id), text: c.name }))
  );
  document.getElementById('item-isAvailable').checked = item ? item.isAvailable : true;
  if (item) {
    document.getElementById('item-name').value = item.name;
    document.getElementById('item-description').value = item.description;
    document.getElementById('item-price').value = (item.priceCentavos / 100).toFixed(2);
    document.getElementById('item-categoryId').value = String(item.category.id);
    document.getElementById('item-imageUrl').value = item.imageUrl || '';
    document.getElementById('item-isBestseller').checked = item.isBestseller;
    document.getElementById('item-isFeatured').checked = item.isFeatured;
  }
  menuDialog.showModal();
}

async function loadMenu() {
  const params = new URLSearchParams();
  const search = document.getElementById('menu-filter-search').value.trim();
  const category = document.getElementById('menu-filter-category').value;
  if (search) params.set('search', search);
  if (category) params.set('category', category);
  try {
    const { data } = await adminApi(`/api/menu?${params}`);
    const soldOut = data.items.filter((item) => !item.isAvailable).length;
    document.getElementById('menu-summary').textContent = `${data.count} products · ${soldOut} sold out`;
    renderTable(document.getElementById('menu-table'), {
      caption: 'Menu items',
      columns: ['Image', 'Product', 'Category', 'Price', 'Status', 'Actions'],
      rows: data.items.map((item) => [
        el('img', { class: 'thumb', src: item.imageUrl || '/images/menu/hot-coffee.svg', alt: '', width: 56, height: 42, loading: 'lazy' }),
        stack(item.name, item.description),
        item.category.name,
        el('span', { class: 'cell-mono', text: item.priceFormatted }),
        [
          el('span', { class: `tag ${item.isAvailable ? 'tag-on' : 'tag-off'}`, text: item.isAvailable ? 'Available' : 'Sold out' }),
          item.isBestseller && el('span', { class: 'tag', text: 'Bestseller' }),
          item.isFeatured && el('span', { class: 'tag', text: 'Featured' }),
        ].filter(Boolean),
        el('div', { class: 'row-actions' }, [
          miniButton('Edit', () => openMenuDialog(item)),
          item.isAvailable
            ? miniButton('Mark sold out', () => patchItem(item, { isAvailable: false }, `${item.name} marked sold out.`))
            : miniButton('Mark available', () => patchItem(item, { isAvailable: true }, `${item.name} marked available.`), 'is-primary'),
          miniButton(item.isBestseller ? 'Remove bestseller' : 'Make bestseller', () =>
            patchItem(item, { isBestseller: !item.isBestseller }, `${item.name} updated.`)),
          miniButton('Delete', () => deleteItem(item), 'is-danger'),
        ]),
      ]),
      empty: 'No products match these filters.',
    });
  } catch (error) {
    toast(error.message, true);
  }
}

function initMenu() {
  document.getElementById('menu-add').addEventListener('click', () => openMenuDialog(null));
  document.getElementById('menu-filter-category').addEventListener('change', loadMenu);
  document.getElementById('menu-filter-search').addEventListener('input', () => {
    clearTimeout(menuDebounce);
    menuDebounce = setTimeout(loadMenu, 300);
  });

  const submit = document.getElementById('menu-form-submit');
  menuForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearFormErrors(menuForm, menuAlert);
    const body = {
      name: document.getElementById('item-name').value,
      description: document.getElementById('item-description').value,
      price: document.getElementById('item-price').value.trim(),
      categoryId: Number(document.getElementById('item-categoryId').value),
      imageUrl: document.getElementById('item-imageUrl').value.trim(),
      isAvailable: document.getElementById('item-isAvailable').checked,
      isBestseller: document.getElementById('item-isBestseller').checked,
      isFeatured: document.getElementById('item-isFeatured').checked,
    };
    setBusy(submit, true);
    try {
      const { message } = editingItemId
        ? await adminApi(`/api/admin/menu/${editingItemId}`, { method: 'PATCH', body })
        : await adminApi('/api/admin/menu', { method: 'POST', body });
      menuDialog.close();
      toast(message);
      loadMenu();
    } catch (error) {
      applyFieldErrors('item', error, menuAlert);
    } finally {
      setBusy(submit, false);
    }
  });
}

// ---- Tables ---------------------------------------------------------------------------

const tableDialog = document.getElementById('table-dialog');
const tableForm = document.getElementById('table-form');
const tableAlert = document.getElementById('table-form-alert');
let editingTableId = null;

function openTableDialog(table) {
  editingTableId = table ? table.id : null;
  clearFormErrors(tableForm, tableAlert);
  tableForm.reset();
  document.getElementById('table-dialog-title').textContent = table ? `Edit ${table.tableNumber}` : 'Add table';
  document.getElementById('table-isActive').checked = table ? table.isActive : true;
  if (table) {
    document.getElementById('table-tableNumber').value = table.tableNumber;
    document.getElementById('table-capacity').value = String(table.capacity);
  }
  tableDialog.showModal();
}

async function viewTableReservations(table) {
  try {
    const { data } = await adminApi(`/api/admin/tables/${table.id}/reservations`);
    const list = el('table', { class: 'data-table' });
    renderTable(list, {
      caption: `Upcoming reservations for ${table.tableNumber}`,
      columns: ['When', 'Guest', 'Party', 'Status'],
      rows: data.reservations.map((r) => [
        reservationWhen(r),
        stack(r.customerName, r.referenceNumber),
        String(r.guests),
        statusPill(r.status, r.statusLabel),
      ]),
      empty: 'No upcoming reservations are assigned to this table.',
    });
    await showDialog({
      title: `${table.tableNumber} — assigned reservations`,
      body: el('div', { class: 'table-wrap' }, [list]),
      actions: [{ label: 'Close', value: null, primary: true }],
    });
  } catch (error) {
    toast(error.message, true);
  }
}

async function toggleTable(table) {
  if (table.isActive && table.upcomingReservations > 0) {
    const ok = await confirmAction(
      `Deactivate ${table.tableNumber}?`,
      `${table.tableNumber} has ${table.upcomingReservations} upcoming reservation(s). They will be kept, but no new reservations will be assigned to this table.`,
      'Deactivate table'
    );
    if (!ok) return;
  }
  try {
    await adminApi(`/api/admin/tables/${table.id}`, { method: 'PATCH', body: { isActive: !table.isActive } });
    toast(`${table.tableNumber} ${table.isActive ? 'deactivated' : 'activated'}.`);
    loadTables();
  } catch (error) {
    toast(error.message, true);
  }
}

async function deleteTable(table) {
  const ok = await confirmAction('Delete table?', `Delete ${table.tableNumber}? This cannot be undone.`, 'Delete table');
  if (!ok) return;
  try {
    await adminApi(`/api/admin/tables/${table.id}`, { method: 'DELETE' });
    toast('Table deleted.');
    loadTables();
  } catch (error) {
    toast(error.message, true);
  }
}

async function loadTables({ silent = false } = {}) {
  try {
    const { data } = await adminApi('/api/admin/tables');
    if (unchanged('tables', data, silent)) return;
    renderTable(document.getElementById('tables-table'), {
      caption: 'Tables',
      columns: ['Table', 'Capacity', 'Status', 'Upcoming reservations', 'Actions'],
      rows: data.tables.map((table) => [
        el('span', { class: 'cell-strong', text: table.tableNumber }),
        `${table.capacity} ${table.capacity === 1 ? 'seat' : 'seats'}`,
        el('span', { class: `tag ${table.isActive ? 'tag-on' : 'tag-off'}`, text: table.isActive ? 'Active' : 'Inactive' }),
        String(table.upcomingReservations),
        el('div', { class: 'row-actions' }, [
          miniButton('Edit', () => openTableDialog(table)),
          miniButton('View reservations', () => viewTableReservations(table)),
          miniButton(table.isActive ? 'Deactivate' : 'Activate', () => toggleTable(table), table.isActive ? '' : 'is-primary'),
          miniButton('Delete', () => deleteTable(table), 'is-danger'),
        ]),
      ]),
      empty: 'No tables yet. Add one to start accepting reservations.',
    });
  } catch (error) {
    reportLoadError(error, silent);
  }
}

function initTables() {
  document.getElementById('table-add').addEventListener('click', () => openTableDialog(null));
  const submit = document.getElementById('table-form-submit');
  tableForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearFormErrors(tableForm, tableAlert);
    const body = {
      tableNumber: document.getElementById('table-tableNumber').value,
      capacity: document.getElementById('table-capacity').value,
      isActive: document.getElementById('table-isActive').checked,
    };
    setBusy(submit, true);
    try {
      const { message } = editingTableId
        ? await adminApi(`/api/admin/tables/${editingTableId}`, { method: 'PATCH', body })
        : await adminApi('/api/admin/tables', { method: 'POST', body });
      tableDialog.close();
      toast(message);
      loadTables();
    } catch (error) {
      applyFieldErrors('table', error, tableAlert);
    } finally {
      setBusy(submit, false);
    }
  });
}

// ---- Settings ---------------------------------------------------------------------------

const settingsForm = document.getElementById('settings-form');
const settingsAlert = document.getElementById('settings-alert');

function fillSettings(settings) {
  for (const field of settingsForm.elements) {
    if (field.name && settings[field.name] !== undefined) field.value = settings[field.name];
  }
  const closed = String(settings.closed_days || '').split(',');
  for (const box of settingsForm.querySelectorAll('[data-closed-day]')) box.checked = closed.includes(box.dataset.closedDay);
}

async function loadSettings() {
  try {
    const { data } = await adminApi('/api/admin/settings');
    clearFormErrors(settingsForm, settingsAlert);
    fillSettings(data.settings);
  } catch (error) {
    toast(error.message, true);
  }
}

function initSettings() {
  const submit = document.getElementById('settings-submit');
  settingsForm.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submit.disabled) return;
    clearFormErrors(settingsForm, settingsAlert);
    settingsAlert.classList.remove('is-success');
    const body = {};
    for (const field of settingsForm.elements) {
      if (field.name) body[field.name] = field.value.trim();
    }
    body.closed_days = [...settingsForm.querySelectorAll('[data-closed-day]')]
      .filter((box) => box.checked)
      .map((box) => box.dataset.closedDay)
      .join(',');
    setBusy(submit, true);
    try {
      const { data, message } = await adminApi('/api/admin/settings', { method: 'PATCH', body });
      fillSettings(data.settings);
      toast(message);
    } catch (error) {
      applyFieldErrors('set', error, settingsAlert);
      settingsAlert.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } finally {
      setBusy(submit, false);
    }
  });
}

// ---- Navigation ----------------------------------------------------------------------------

const VIEWS = {
  dashboard: loadDashboard,
  reservations: loadReservations,
  menu: loadMenu,
  tables: loadTables,
  settings: loadSettings,
};

function showView(name, { focus = true } = {}) {
  const view = VIEWS[name] ? name : 'dashboard';
  for (const section of document.querySelectorAll('.admin-view')) section.hidden = section.id !== `view-${view}`;
  for (const button of document.querySelectorAll('.admin-nav [data-view]')) {
    if (button.dataset.view === view) button.setAttribute('aria-current', 'page');
    else button.removeAttribute('aria-current');
  }
  document.getElementById('admin-nav').classList.remove('is-open');
  document.getElementById('admin-nav-toggle').setAttribute('aria-expanded', 'false');
  if (window.location.hash !== `#${view}`) window.history.replaceState(null, '', `#${view}`);
  currentView = view;
  VIEWS[view]();
  if (focus) document.getElementById('admin-main').focus();
}

let currentView = 'dashboard';
const LIVE_VIEWS = { dashboard: loadDashboard, reservations: loadReservations, tables: loadTables };

function refreshCurrentView() {
  if (document.hidden) return;
  if (document.querySelector('dialog[open]')) return; // don't change the page under an open dialog
  const loader = LIVE_VIEWS[currentView];
  if (loader) loader({ silent: true });
}

function startAutoRefresh() {
  setInterval(refreshCurrentView, AUTO_REFRESH_MS);
  // Coming back to the tab: refresh straight away instead of waiting.
  document.addEventListener('visibilitychange', () => {
    if (!document.hidden) refreshCurrentView();
  });
  window.addEventListener('focus', refreshCurrentView);
}

function initNavigation() {
  const nav = document.getElementById('admin-nav');
  const toggle = document.getElementById('admin-nav-toggle');
  toggle.addEventListener('click', () => {
    toggle.setAttribute('aria-expanded', String(nav.classList.toggle('is-open')));
  });
  for (const button of nav.querySelectorAll('[data-view]')) {
    button.addEventListener('click', () => showView(button.dataset.view));
  }
  window.addEventListener('hashchange', () => {
    const requested = window.location.hash.slice(1);
    const current = document.querySelector('.admin-nav [aria-current="page"]');
    if (VIEWS[requested] && (!current || current.dataset.view !== requested)) showView(requested);
  });
  document.getElementById('dashboard-refresh').addEventListener('click', loadDashboard);
  document.getElementById('logout-button').addEventListener('click', async () => {
    try {
      await adminApi('/api/admin/logout', { method: 'POST', body: {} });
    } finally {
      window.location.replace('/login');
    }
  });
  for (const dialog of document.querySelectorAll('dialog')) {
    for (const closer of dialog.querySelectorAll('[data-close]')) closer.addEventListener('click', () => dialog.close());
  }
}

async function init() {
  refreshIcons();
  let session;
  try {
    session = await api('/api/admin/session');
  } catch {
    window.location.replace('/login');
    return;
  }
  csrfToken = session.data.csrfToken;
  document.getElementById('admin-user').textContent = `Signed in as ${session.data.admin.username}`;

  try {
    categories = (await api('/api/categories')).data.categories;
    document.getElementById('menu-filter-category').append(
      ...categories.map((c) => el('option', { value: String(c.id), text: c.name }))
    );
  } catch {
    toast('Categories could not be loaded.', true);
  }

  initNavigation();
  initReservations();
  initMenu();
  initTables();
  initSettings();
  showView(window.location.hash.slice(1), { focus: false });
  startAutoRefresh();
}

init();
