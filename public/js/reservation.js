// Online reservation form (FR-003) and reservation lookup (FR-004).
// The browser only helps the customer fill the form in; every business rule
// is enforced again by the backend.

import {
  api, el, refreshIcons, formatDate, formatTime, todayIn,
  setFieldError, setBusy, statusPill, uuid, getBusinessInfo,
} from './common.js';

const FIELD_IDS = {
  firstName: 'res-first-name',
  lastName: 'res-last-name',
  email: 'res-email',
  phone: 'res-phone',
  date: 'res-date',
  time: 'res-time',
  guests: 'res-guests',
  specialRequests: 'res-requests',
};

function detailRows(reservation) {
  const rows = [
    ['Reference', reservation.referenceNumber],
    ['Name', reservation.customerName],
    ['Date', formatDate(reservation.date)],
    ['Time', `${formatTime(reservation.time)} – ${formatTime(reservation.endTime)}`],
    ['Guests', String(reservation.guests)],
    ['Status', statusPill(reservation.status, reservation.statusLabel)],
  ];
  return rows.flatMap(([term, value]) => [el('dt', { text: term }), el('dd', {}, [value])]);
}

function initReservationForm(info) {
  const form = document.getElementById('reservation-form');
  const confirmation = document.getElementById('reservation-confirmation');
  const alertBox = document.getElementById('reservation-alert');
  const submit = document.getElementById('reservation-submit');
  const hint = document.getElementById('res-time-hint');
  const inputs = Object.fromEntries(
    Object.entries(FIELD_IDS).map(([name, id]) => [name, document.getElementById(id)])
  );

  // One key per intended booking: a retry after a network error re-sends the
  // same key, so the server can never create the reservation twice.
  let idempotencyKey = uuid();
  let submitting = false;
  let slotController = null;

  const timezone = (info && info.timezone) || 'Asia/Manila';
  const maxParty = (info && info.maxPartySize) || 8;
  const today = todayIn(timezone);

  inputs.guests.replaceChildren(
    el('option', { value: '', text: 'Select' }),
    ...Array.from({ length: maxParty }, (_, i) =>
      el('option', { value: String(i + 1), text: `${i + 1} ${i === 0 ? 'guest' : 'guests'}` })
    )
  );
  inputs.guests.value = '2';

  function showAlert(message) {
    alertBox.textContent = message;
    alertBox.hidden = !message;
  }

  function clearErrors() {
    showAlert('');
    for (const input of Object.values(inputs)) setFieldError(input, '');
  }

  // ---- Calendar ------------------------------------------------------------
  // Shows one month at a time. Days in the past, closed days (Sundays) and days
  // with no table left for the chosen party size are disabled. Availability
  // comes from /api/availability/calendar; the server checks again on submit.
  const MONTHS_AHEAD = 6;
  const calendarEl = document.getElementById('res-calendar');
  const gridEl = document.getElementById('res-cal-grid');
  const titleEl = document.getElementById('res-cal-title');
  const prevBtn = document.getElementById('res-cal-prev');
  const nextBtn = document.getElementById('res-cal-next');
  const [todayYear, todayMonth] = today.split('-').map(Number);
  let view = { year: todayYear, month: todayMonth }; // month is 1–12
  let dayStatus = new Map(); // date → status for the current view and guests
  let calendarController = null;
  let calendarRetryTimer = null;
  const calendarErrorEl = el('div', { class: 'calendar-error', role: 'alert', hidden: true });
  calendarEl.after(calendarErrorEl);

  /** Shows why the calendar could not load, with a button to try again. */
  function showCalendarError(message) {
    calendarErrorEl.replaceChildren(
      el('span', { text: message }),
      el('button', { type: 'button', class: 'btn-link', text: 'Try again', onclick: () => loadCalendar() })
    );
    calendarErrorEl.hidden = false;
  }

  const pad = (n) => String(n).padStart(2, '0');
  const iso = (y, m, d) => `${y}-${pad(m)}-${pad(d)}`;
  const daysInMonth = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();
  const monthIndex = (y, m) => y * 12 + (m - 1);
  const STATUS_TEXT = { available: 'available', full: 'fully booked', closed: 'closed', past: 'unavailable' };

  function selectDate(date, { focus = false } = {}) {
    inputs.date.value = date;
    setFieldError(inputs.date, '');
    renderCalendar();
    if (focus) {
      const button = gridEl.querySelector(`[data-date="${date}"]`);
      if (button) button.focus();
    }
    loadSlots();
  }

  function clearDate(message) {
    inputs.date.value = '';
    inputs.time.replaceChildren(el('option', { value: '', text: 'Choose a date first' }));
    hint.textContent = '';
    if (message) setFieldError(inputs.date, message);
  }

  function renderCalendar() {
    const { year, month } = view;
    titleEl.textContent = new Intl.DateTimeFormat('en-PH', { month: 'long', year: 'numeric', timeZone: 'UTC' }).format(
      new Date(Date.UTC(year, month - 1, 1))
    );
    prevBtn.disabled = monthIndex(year, month) <= monthIndex(todayYear, todayMonth);
    nextBtn.disabled = monthIndex(year, month) >= monthIndex(todayYear, todayMonth) + MONTHS_AHEAD;

    const firstWeekday = new Date(Date.UTC(year, month - 1, 1)).getUTCDay();
    const cells = [];
    for (let i = 0; i < firstWeekday; i += 1) cells.push(el('span', { class: 'calendar-blank', 'aria-hidden': 'true' }));

    const selected = inputs.date.value;
    let tabStop = null;
    for (let day = 1; day <= daysInMonth(year, month); day += 1) {
      const date = iso(year, month, day);
      const status = date < today ? 'past' : dayStatus.get(date) || 'loading';
      const enabled = status === 'available';
      const button = el('button', {
        type: 'button',
        class: `calendar-day is-${status}${date === today ? ' is-today' : ''}`,
        text: String(day),
        disabled: !enabled,
        tabindex: '-1',
        'aria-pressed': date === selected ? 'true' : 'false',
        'aria-label': `${formatDate(date)}, ${status === 'loading' ? 'checking availability' : STATUS_TEXT[status]}`,
        dataset: { date },
      });
      if (enabled && (date === selected || !tabStop)) tabStop = button;
      cells.push(button);
    }
    if (tabStop) tabStop.tabIndex = 0;
    gridEl.replaceChildren(...cells);
  }

  /** Fetches day statuses for the visible month and the chosen party size. */
  async function loadCalendar({ isRetry = false } = {}) {
    clearTimeout(calendarRetryTimer);
    calendarErrorEl.hidden = true;
    const guests = inputs.guests.value;
    const { year, month } = view;
    dayStatus = new Map();
    renderCalendar();
    if (!guests) return;

    if (calendarController) calendarController.abort();
    calendarController = new AbortController();
    calendarEl.setAttribute('aria-busy', 'true');
    const from = monthIndex(year, month) === monthIndex(todayYear, todayMonth) ? today : iso(year, month, 1);
    const to = iso(year, month, daysInMonth(year, month));
    try {
      const params = new URLSearchParams({ from, to, guests });
      const { data } = await api(`/api/availability/calendar?${params}`, { signal: calendarController.signal });
      dayStatus = new Map(data.days.map((day) => [day.date, day.status]));
    } catch (error) {
      if (error.name === 'AbortError') return;
      calendarEl.setAttribute('aria-busy', 'false');
      renderCalendar();
      showCalendarError('Available dates could not be loaded. ');
      // One automatic retry (e.g. the server was restarting).
      if (!isRetry) calendarRetryTimer = setTimeout(() => loadCalendar({ isRetry: true }), 2000);
      return;
    } finally {
      calendarEl.setAttribute('aria-busy', 'false');
    }
    renderCalendar();

    // The chosen date may have become unavailable (e.g. a larger party was selected).
    const selected = inputs.date.value;
    if (selected && dayStatus.has(selected) && dayStatus.get(selected) !== 'available') {
      clearDate(`${formatDate(selected)} is ${STATUS_TEXT[dayStatus.get(selected)]} for ${guests} ${guests === '1' ? 'guest' : 'guests'}. Please choose another date.`);
    }
  }

  gridEl.addEventListener('click', (event) => {
    const button = event.target.closest('.calendar-day');
    if (button && !button.disabled) selectDate(button.dataset.date);
  });
  gridEl.addEventListener('keydown', (event) => {
    const steps = { ArrowLeft: -1, ArrowRight: 1, ArrowUp: -7, ArrowDown: 7 }[event.key];
    const current = event.target.closest('.calendar-day');
    if (!steps || !current) return;
    event.preventDefault();
    const buttons = [...gridEl.querySelectorAll('.calendar-day')];
    let index = buttons.indexOf(current);
    for (let i = 0; i < 40; i += 1) {
      index += steps;
      if (index < 0 || index >= buttons.length) return;
      if (!buttons[index].disabled) {
        current.tabIndex = -1;
        buttons[index].tabIndex = 0;
        buttons[index].focus();
        return;
      }
    }
  });
  prevBtn.addEventListener('click', () => {
    view = month0(view, -1);
    loadCalendar();
  });
  nextBtn.addEventListener('click', () => {
    view = month0(view, 1);
    loadCalendar();
  });
  function month0({ year, month }, delta) {
    const index = monthIndex(year, month) + delta;
    return { year: Math.floor(index / 12), month: (index % 12) + 1 };
  }

  /** Loads the bookable times for the chosen date and party size. Only free times are listed. */
  async function loadSlots() {
    const date = inputs.date.value;
    const guests = inputs.guests.value;
    const previous = inputs.time.value;
    setFieldError(inputs.time, '');
    hint.classList.remove('is-warning');

    if (!date || !guests) {
      inputs.time.replaceChildren(el('option', { value: '', text: 'Choose a date first' }));
      hint.textContent = '';
      return;
    }

    if (slotController) slotController.abort();
    slotController = new AbortController();
    inputs.time.disabled = true;
    inputs.time.replaceChildren(el('option', { value: '', text: 'Checking availability…' }));
    hint.textContent = 'Checking availability…';

    try {
      const params = new URLSearchParams({ date, guests });
      const { data } = await api(`/api/availability?${params}`, { signal: slotController.signal });
      const free = (data.slots || []).filter((slot) => slot.available);
      if (data.closed || free.length === 0) {
        // Booked out since the calendar was loaded: refresh it and ask for another date.
        clearDate(data.message || `${formatDate(date)} is now fully booked for ${guests}. Please choose another date.`);
        loadCalendar();
        return;
      }
      inputs.time.replaceChildren(
        el('option', { value: '', text: 'Select a time' }),
        ...free.map((slot) => el('option', { value: slot.time, text: slot.label }))
      );
      if (free.some((slot) => slot.time === previous)) inputs.time.value = previous;
      hint.textContent = `${free.length} time ${free.length === 1 ? 'slot' : 'slots'} available on ${formatDate(date)}. Tables are held for ${data.durationMinutes} minutes.`;
    } catch (error) {
      if (error.name === 'AbortError') return;
      inputs.time.replaceChildren(el('option', { value: '', text: 'Unavailable' }));
      hint.textContent = '';
      if (error.fields) {
        for (const [name, message] of Object.entries(error.fields)) setFieldError(inputs[name], message);
      } else {
        hint.textContent = error.message;
        hint.classList.add('is-warning');
      }
    } finally {
      inputs.time.disabled = false;
    }
  }

  inputs.guests.addEventListener('change', () => {
    loadCalendar();
    loadSlots();
  });
  for (const input of Object.values(inputs)) {
    input.addEventListener('input', () => setFieldError(input, ''));
  }

  /** Quick client-side checks so obvious mistakes are caught without a round trip. */
  function validate() {
    const errors = {};
    const value = (name) => inputs[name].value.trim();
    if (!value('firstName')) errors.firstName = 'First name is required.';
    if (!value('lastName')) errors.lastName = 'Last name is required.';
    if (!value('email')) errors.email = 'Email address is required.';
    else if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(value('email'))) errors.email = 'Enter a valid email address.';
    if (!value('phone')) errors.phone = 'Phone number is required.';
    else if ((value('phone').match(/\d/g) || []).length < 7) errors.phone = 'Enter a valid phone number.';
    if (!value('date')) errors.date = 'Please choose a date in the calendar.';
    else if (value('date') < today) errors.date = 'Please choose today or a future date.';
    if (!value('guests')) errors.guests = 'Number of guests is required.';
    if (!value('time')) errors.time = 'Reservation time is required.';
    return errors;
  }

  function showErrors(errors) {
    let first = null;
    for (const [name, message] of Object.entries(errors)) {
      const input = inputs[name];
      if (!input) continue;
      setFieldError(input, message);
      if (!first) first = name === 'date' ? gridEl.querySelector('.calendar-day[tabindex="0"]') || prevBtn : input;
    }
    if (first) first.focus();
    return Boolean(first);
  }

  function showConfirmation(reservation, message) {
    const pending = reservation.status !== 'confirmed';
    document.getElementById('confirmation-title').textContent = pending
      ? 'Reservation request received'
      : 'Your reservation is confirmed';
    document.getElementById('confirmation-message').textContent =
      `${message} Please keep your reference number — you will need it, together with your email address, to look up this reservation.`;
    document.getElementById('confirmation-reference').textContent = reservation.referenceNumber;
    document.getElementById('confirmation-details').replaceChildren(...detailRows(reservation).slice(2));
    form.hidden = true;
    confirmation.hidden = false;
    refreshIcons();
    confirmation.focus();
    confirmation.scrollIntoView({ block: 'center', behavior: 'smooth' });
  }

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (submitting) return; // ignore double clicks / repeated Enter
    clearErrors();

    const errors = validate();
    if (showErrors(errors)) {
      showAlert('Please correct the highlighted fields.');
      return;
    }

    submitting = true;
    setBusy(submit, true);
    const label = submit.querySelector('.btn-label');
    const idleLabel = label.textContent;
    label.textContent = 'Confirming your reservation…';
    try {
      const { data, message } = await api('/api/reservations', {
        method: 'POST',
        headers: { 'Idempotency-Key': idempotencyKey },
        body: {
          firstName: inputs.firstName.value,
          lastName: inputs.lastName.value,
          email: inputs.email.value,
          phone: inputs.phone.value,
          date: inputs.date.value,
          time: inputs.time.value,
          guests: Number(inputs.guests.value),
          specialRequests: inputs.specialRequests.value,
        },
      });
      idempotencyKey = uuid();
      showConfirmation(data.reservation, message);
    } catch (error) {
      showAlert(error.message);
      if (error.fields) showErrors(error.fields);
      // The slot was taken or the rules changed: show the current availability.
      if (['NO_TABLE_AVAILABLE', 'OUTSIDE_OPERATING_HOURS', 'EXCEEDS_CLOSING_TIME', 'PAST_DATETIME', 'CLOSED_DAY'].includes(error.code)) {
        loadCalendar();
        loadSlots();
      }
      alertBox.scrollIntoView({ block: 'center', behavior: 'smooth' });
    } finally {
      submitting = false;
      setBusy(submit, false);
      label.textContent = idleLabel;
    }
  });

  loadCalendar();

  document.getElementById('reservation-again').addEventListener('click', () => {
    form.reset();
    inputs.guests.value = '2';
    inputs.date.value = '';
    clearErrors();
    view = { year: todayYear, month: todayMonth };
    loadCalendar();
    loadSlots();
    confirmation.hidden = true;
    form.hidden = false;
    inputs.firstName.focus();
  });
}

function initLookupForm() {
  const form = document.getElementById('lookup-form');
  const submit = document.getElementById('lookup-submit');
  const result = document.getElementById('lookup-result');
  const reference = document.getElementById('lookup-reference');
  const email = document.getElementById('lookup-email');
  let busy = false;

  for (const input of [reference, email]) input.addEventListener('input', () => setFieldError(input, ''));

  form.addEventListener('submit', async (event) => {
    event.preventDefault();
    if (busy) return;
    setFieldError(reference, '');
    setFieldError(email, '');
    result.replaceChildren();

    if (!reference.value.trim()) {
      setFieldError(reference, 'Reference number is required.');
      reference.focus();
      return;
    }
    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.value.trim())) {
      setFieldError(email, 'Enter the email address used for the reservation.');
      email.focus();
      return;
    }

    busy = true;
    setBusy(submit, true);
    try {
      const { data } = await api('/api/reservations/lookup', {
        method: 'POST',
        body: { referenceNumber: reference.value, email: email.value },
      });
      result.replaceChildren(el('dl', { class: 'detail-list' }, detailRows(data.reservation)));
    } catch (error) {
      result.replaceChildren(el('p', { class: 'form-alert', text: error.message }));
    } finally {
      busy = false;
      setBusy(submit, false);
    }
  });
}

export async function initReservations() {
  if (!document.getElementById('reservation-form')) return;
  initLookupForm();
  let info = null;
  try {
    info = await getBusinessInfo();
  } catch {
    /* fall back to defaults; the server still validates everything */
  }
  initReservationForm(info);
}
