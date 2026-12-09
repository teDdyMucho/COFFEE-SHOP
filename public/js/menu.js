// Digital menu: product cards, category filter and search (FR-002).
// Filtering and searching are done by the backend; this module only renders.

import { api, el, refreshIcons } from './common.js';

const FALLBACK_IMAGE = '/images/menu/hot-coffee.svg';

/** Builds one product card from an API menu item. */
export function productCard(item) {
  const image = el('img', {
    src: item.imageUrl || FALLBACK_IMAGE,
    alt: item.imageUrl ? `${item.name}` : '',
    width: 600,
    height: 450,
    loading: 'lazy',
    decoding: 'async',
  });
  image.addEventListener('error', () => {
    if (!image.dataset.failed) {
      image.dataset.failed = 'true';
      image.src = FALLBACK_IMAGE;
    }
  });

  const badges = el('div', { class: 'product-badges' }, [
    item.isBestseller && el('span', { class: 'badge badge-bestseller', text: 'Bestseller' }),
    !item.isAvailable && el('span', { class: 'badge badge-soldout', text: 'Sold Out' }),
  ]);

  return el('article', { class: `product-card${item.isAvailable ? '' : ' is-sold-out'}` }, [
    el('div', { class: 'product-media' }, [image, badges]),
    el('div', { class: 'product-body' }, [
      el('p', { class: 'product-category', text: item.category.name }),
      el('h3', { class: 'product-name', text: item.name }),
      el('p', { class: 'product-description', text: item.description }),
      el('p', { class: 'product-price' }, [
        item.priceFormatted,
        !item.isAvailable && el('span', { class: 'visually-hidden', text: ' — currently sold out' }),
      ]),
    ]),
  ]);
}

function skeletons(count) {
  return Array.from({ length: count }, () => el('div', { class: 'skeleton', 'aria-hidden': 'true' }));
}

/** Fills a grid with the items returned by `query` (used for featured / bestsellers). */
export async function renderHighlight(grid, query, emptyText) {
  grid.replaceChildren(...skeletons(4));
  try {
    const { data } = await api(`/api/menu?${query}`);
    if (data.items.length === 0) {
      grid.replaceChildren(el('p', { class: 'empty-state', text: emptyText }));
    } else {
      grid.replaceChildren(...data.items.slice(0, 8).map(productCard));
    }
  } catch (error) {
    grid.replaceChildren(el('p', { class: 'empty-state', text: error.message }));
  } finally {
    grid.setAttribute('aria-busy', 'false');
  }
}

export function initMenu() {
  const grid = document.getElementById('menu-grid');
  const filters = document.getElementById('menu-filters');
  const search = document.getElementById('menu-search');
  const status = document.getElementById('menu-status');
  if (!grid) return;

  const state = { category: '', search: '' };
  let controller = null;
  let debounce = null;

  function setActiveChip() {
    for (const chip of filters.querySelectorAll('.chip')) {
      chip.setAttribute('aria-pressed', String(chip.dataset.category === state.category));
    }
  }

  async function load() {
    if (controller) controller.abort(); // drop the answer to an outdated query
    controller = new AbortController();
    grid.setAttribute('aria-busy', 'true');
    if (!grid.querySelector('.product-card')) grid.replaceChildren(...skeletons(8));

    const params = new URLSearchParams();
    if (state.category) params.set('category', state.category);
    if (state.search) params.set('search', state.search);

    try {
      const { data } = await api(`/api/menu?${params}`, { signal: controller.signal });
      if (data.items.length === 0) {
        grid.replaceChildren(
          el('div', { class: 'empty-state' }, [
            el('p', { text: 'No products match your search.' }),
            el('button', { class: 'btn btn-outline btn-small', type: 'button', text: 'Clear filters', onclick: reset }),
          ])
        );
        status.textContent = 'No products found.';
      } else {
        grid.replaceChildren(...data.items.map(productCard));
        const soldOut = data.items.filter((item) => !item.isAvailable).length;
        status.textContent =
          `Showing ${data.count} ${data.count === 1 ? 'product' : 'products'}` +
          (soldOut ? ` · ${soldOut} sold out` : '');
      }
    } catch (error) {
      if (error.name === 'AbortError') return;
      grid.replaceChildren(
        el('div', { class: 'empty-state' }, [
          el('p', { text: error.message }),
          el('button', { class: 'btn btn-outline btn-small', type: 'button', text: 'Try again', onclick: load }),
        ])
      );
      status.textContent = '';
    } finally {
      grid.setAttribute('aria-busy', 'false');
      refreshIcons();
    }
  }

  function reset() {
    state.category = '';
    state.search = '';
    search.value = '';
    setActiveChip();
    load();
  }

  function chip(label, category) {
    return el('button', {
      class: 'chip',
      type: 'button',
      text: label,
      'aria-pressed': 'false',
      dataset: { category },
      onclick: () => {
        state.category = category;
        setActiveChip();
        load();
      },
    });
  }

  search.addEventListener('input', () => {
    clearTimeout(debounce);
    debounce = setTimeout(() => {
      state.search = search.value.trim();
      load();
    }, 300);
  });

  filters.replaceChildren(chip('All', ''));
  setActiveChip();
  api('/api/categories')
    .then(({ data }) => {
      filters.append(...data.categories.map((category) => chip(category.name, String(category.id))));
      setActiveChip();
    })
    .catch(() => {
      /* the "All" view still works without category chips */
    });

  load();
}
