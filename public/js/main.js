// Homepage bootstrap: navigation, business information and highlights.

import { el, icon, refreshIcons, formatTime, getBusinessInfo } from './common.js';
import { initMenu, renderHighlight } from './menu.js';
import { initReservations } from './reservation.js';
import { initChatbot } from './chatbot.js';

function initNavigation() {
  const header = document.querySelector('.site-header');
  const toggle = document.querySelector('.nav-toggle');
  const nav = document.getElementById('site-nav');

  const close = () => {
    nav.classList.remove('is-open');
    toggle.setAttribute('aria-expanded', 'false');
  };
  toggle.addEventListener('click', () => {
    const open = nav.classList.toggle('is-open');
    toggle.setAttribute('aria-expanded', String(open));
  });
  nav.addEventListener('click', (event) => {
    if (event.target.closest('a')) close();
  });
  document.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && nav.classList.contains('is-open')) {
      close();
      toggle.focus();
    }
  });

  const onScroll = () => header.classList.toggle('is-scrolled', window.scrollY > 8);
  window.addEventListener('scroll', onScroll, { passive: true });
  onScroll();
}

function minutesToTime(total) {
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Writes business information from the API into every [data-biz] placeholder. */
async function renderBusinessInfo() {
  let info;
  try {
    info = await getBusinessInfo();
  } catch {
    return; // the static fallback text in the HTML stays visible
  }

  const [closeH, closeM] = info.closingTime.split(':').map(Number);
  const values = {
    ...info,
    lastSeating: `at ${formatTime(minutesToTime(closeH * 60 + closeM - info.reservationDurationMinutes))}`,
  };
  for (const node of document.querySelectorAll('[data-biz]')) {
    const value = values[node.dataset.biz];
    if (value !== undefined && value !== null && value !== '') node.textContent = String(value);
  }

  const phone = document.querySelector('[data-biz-link="phone"]');
  if (phone && info.phone) {
    phone.textContent = info.phone;
    phone.href = `tel:${info.phone.replace(/[^0-9+]/g, '')}`;
  }
  const email = document.querySelector('[data-biz-link="email"]');
  if (email && info.email) {
    email.textContent = info.email;
    email.href = `mailto:${info.email}`;
  }

  const social = document.getElementById('social-links');
  const networks = [
    ['facebook', 'Facebook', 'users'],
    ['instagram', 'Instagram', 'camera'],
    ['tiktok', 'TikTok', 'music-2'],
  ];
  const links = networks
    .filter(([key]) => /^https:\/\//i.test(info.social[key] || ''))
    .map(([key, label, iconName]) =>
      el('li', {}, [
        el('a', { href: info.social[key], target: '_blank', rel: 'noopener noreferrer' }, [
          icon(iconName),
          el('span', { text: label }),
          el('span', { class: 'visually-hidden', text: ' (opens in a new tab)' }),
        ]),
      ])
    );
  social.replaceChildren(...(links.length ? links : [el('li', { class: 'muted', text: 'Coming soon' })]));

  document.title = `${info.name} — ${info.tagline}`;
  refreshIcons();
}

function init() {
  document.getElementById('footer-year').textContent = String(new Date().getFullYear());
  refreshIcons();
  initNavigation();
  renderBusinessInfo();

  renderHighlight(document.getElementById('featured-grid'), 'featured=true', 'Featured items will appear here soon.');
  renderHighlight(document.getElementById('bestsellers-grid'), 'bestseller=true', 'Bestsellers will appear here soon.');
  initMenu();
  initReservations();
  initChatbot();
}

init();
