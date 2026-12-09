'use strict';

const { getDb, nowIso } = require('../database/db');
const { Validator } = require('../middleware/validation');
const { validationError, notFound } = require('../utils/errors');

const SELECT_ITEM = `
  SELECT m.id, m.name, m.description, m.price_centavos, m.image_url,
         m.is_available, m.is_bestseller, m.is_featured, m.created_at, m.updated_at,
         c.id AS category_id, c.name AS category_name, c.sort_order AS category_sort
    FROM menu_items m
    JOIN categories c ON c.id = m.category_id`;

const pesoFormatter = new Intl.NumberFormat('en-PH', {
  style: 'currency',
  currency: 'PHP',
  minimumFractionDigits: 2,
});

/** 16000 → "₱160.00". Works on integer centavos, so no float rounding. */
function formatPeso(centavos) {
  return pesoFormatter.format(centavos / 100);
}

function toMenuItem(row) {
  return {
    id: row.id,
    name: row.name,
    description: row.description,
    priceCentavos: row.price_centavos,
    priceFormatted: formatPeso(row.price_centavos),
    currency: 'PHP',
    category: { id: row.category_id, name: row.category_name },
    imageUrl: row.image_url || null,
    isAvailable: row.is_available === 1,
    isBestseller: row.is_bestseller === 1,
    isFeatured: row.is_featured === 1,
    status: row.is_available === 1 ? 'available' : 'sold_out',
    updatedAt: row.updated_at,
  };
}

function listCategories() {
  return getDb()
    .prepare(
      `SELECT c.id, c.name, COUNT(m.id) AS item_count
         FROM categories c
         LEFT JOIN menu_items m ON m.category_id = c.id
        GROUP BY c.id
        ORDER BY c.sort_order, c.name`
    )
    .all()
    .map((row) => ({ id: row.id, name: row.name, itemCount: row.item_count }));
}

/** Escapes LIKE wildcards so customer input is always matched literally. */
function likePattern(text) {
  return `%${text.replace(/[\\%_]/g, (char) => `\\${char}`)}%`;
}

/**
 * Lists menu items.
 * @param {object} filters
 * @param {string} [filters.category]   category id or exact category name
 * @param {string} [filters.search]     matched against name and description
 * @param {boolean} [filters.bestseller]
 * @param {boolean} [filters.featured]
 * @param {boolean} [filters.available]
 */
function listItems(filters = {}) {
  const where = [];
  const params = [];

  if (filters.category) {
    if (/^\d+$/.test(filters.category)) {
      where.push('c.id = ?');
      params.push(Number(filters.category));
    } else {
      where.push('c.name = ? COLLATE NOCASE');
      params.push(filters.category);
    }
  }
  if (filters.search) {
    where.push("(m.name LIKE ? ESCAPE '\\' OR m.description LIKE ? ESCAPE '\\')");
    const pattern = likePattern(filters.search);
    params.push(pattern, pattern);
  }
  if (filters.bestseller) where.push('m.is_bestseller = 1');
  if (filters.featured) where.push('m.is_featured = 1');
  if (filters.available) where.push('m.is_available = 1');

  const sql = `${SELECT_ITEM}
    ${where.length ? `WHERE ${where.join(' AND ')}` : ''}
    ORDER BY c.sort_order, m.name COLLATE NOCASE`;
  return getDb()
    .prepare(sql)
    .all(...params)
    .map(toMenuItem);
}

/** Parses and validates the query string of GET /api/menu. */
function parseListQuery(query) {
  const v = new Validator(query);
  v.string('category', { label: 'Category', required: false, max: 60 });
  v.string('search', { label: 'Search', required: false, max: 80 });
  v.boolean('bestseller', { label: 'bestseller' });
  v.boolean('featured', { label: 'featured' });
  v.boolean('available', { label: 'available' });
  return v.result();
}

function getItem(id) {
  const row = getDb().prepare(`${SELECT_ITEM} WHERE m.id = ?`).get(id);
  if (!row) throw notFound('Menu item not found');
  return toMenuItem(row);
}

const IMAGE_URL_RE = /^(?:\/images\/[A-Za-z0-9/_.-]+|https:\/\/[^\s<>"'\\]+)$/;

/** "185", "185.5" or "185.50" (pesos) → 18550 centavos, using string maths only. */
function pesosToCentavos(value) {
  const text = typeof value === 'number' ? String(value) : typeof value === 'string' ? value.trim() : '';
  const match = /^(\d{1,6})(?:\.(\d{1,2}))?$/.exec(text);
  if (!match) return null;
  return Number(match[1]) * 100 + Number((match[2] || '').padEnd(2, '0'));
}

/**
 * Validates admin input for creating (partial = false) or updating a menu item
 * and returns a map of column → value.
 */
function validateItemInput(input, { partial }) {
  const v = new Validator(input);
  const required = !partial;
  v.string('name', { label: 'Product name', required, min: 2, max: 80 });
  v.string('description', { label: 'Description', required, min: 5, max: 300 });
  v.integer('categoryId', { label: 'Category', required, min: 1 });
  v.string('imageUrl', {
    label: 'Image URL',
    required: false,
    max: 500,
    pattern: IMAGE_URL_RE,
    patternMessage: 'Image must be a path under /images/ or an https:// URL.',
  });
  v.boolean('isAvailable', { label: 'Availability' });
  v.boolean('isBestseller', { label: 'Bestseller' });
  v.boolean('isFeatured', { label: 'Featured' });

  // Price may be sent as integer centavos or as a peso amount such as "185.50".
  const source = input && typeof input === 'object' ? input : {};
  let priceCentavos;
  if (source.priceCentavos !== undefined && source.priceCentavos !== null && source.priceCentavos !== '') {
    v.integer('priceCentavos', { label: 'Price', min: 0, max: 99999999 });
    priceCentavos = v.values.priceCentavos;
  } else if (source.price !== undefined && source.price !== null && source.price !== '') {
    priceCentavos = pesosToCentavos(source.price);
    if (priceCentavos === null) v.fail('price', 'Price must be a non-negative amount with at most two decimals.');
  } else if (required) {
    v.fail('price', 'Price is required.');
  }

  const values = v.result();
  if (values.imageUrl && values.imageUrl.includes('..')) {
    throw validationError('Image URL is not valid.', { imageUrl: 'Image URL is not valid.' });
  }
  for (const key of ['name', 'description']) {
    if (values[key] === '') throw validationError('This field cannot be empty.', { [key]: 'This field cannot be empty.' });
  }

  const columns = {};
  if (values.name !== undefined) columns.name = values.name;
  if (values.description !== undefined) columns.description = values.description;
  if (values.categoryId !== undefined) columns.category_id = values.categoryId;
  if (priceCentavos !== undefined) columns.price_centavos = priceCentavos;
  if (values.imageUrl !== undefined) columns.image_url = values.imageUrl || null;
  if (values.isAvailable !== undefined) columns.is_available = values.isAvailable ? 1 : 0;
  if (values.isBestseller !== undefined) columns.is_bestseller = values.isBestseller ? 1 : 0;
  if (values.isFeatured !== undefined) columns.is_featured = values.isFeatured ? 1 : 0;

  if (columns.category_id !== undefined) {
    const exists = getDb().prepare('SELECT 1 AS ok FROM categories WHERE id = ?').get(columns.category_id);
    if (!exists) throw validationError('Category does not exist.', { categoryId: 'Category does not exist.' });
  }
  return columns;
}

function createItem(input) {
  const columns = validateItemInput(input, { partial: false });
  const now = nowIso();
  const result = getDb()
    .prepare(
      `INSERT INTO menu_items
         (category_id, name, description, price_centavos, image_url,
          is_available, is_bestseller, is_featured, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      columns.category_id,
      columns.name,
      columns.description,
      columns.price_centavos,
      columns.image_url ?? null,
      columns.is_available ?? 1,
      columns.is_bestseller ?? 0,
      columns.is_featured ?? 0,
      now,
      now
    );
  return getItem(Number(result.lastInsertRowid));
}

function updateItem(id, input) {
  getItem(id); // 404 when missing
  const columns = validateItemInput(input, { partial: true });
  const names = Object.keys(columns);
  if (names.length === 0) throw validationError('No valid fields were provided.');

  // Column names come from the fixed whitelist above, never from the request.
  const assignments = names.map((name) => `${name} = ?`).join(', ');
  getDb()
    .prepare(`UPDATE menu_items SET ${assignments}, updated_at = ? WHERE id = ?`)
    .run(...names.map((name) => columns[name]), nowIso(), id);
  return getItem(id);
}

function deleteItem(id) {
  const result = getDb().prepare('DELETE FROM menu_items WHERE id = ?').run(id);
  if (result.changes === 0) throw notFound('Menu item not found');
}

module.exports = {
  formatPeso,
  listCategories,
  listItems,
  parseListQuery,
  getItem,
  createItem,
  updateItem,
  deleteItem,
};
