'use strict';

const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { startServer, shutdown, getDb, loginAsAdmin } = require('./helpers');

const CATEGORY_NAMES = ['Hot Coffee', 'Iced Coffee', 'Non-Coffee Drinks', 'Pastries', 'Meals', 'Desserts'];

let request;

before(async () => {
  ({ request } = await startServer());
});
after(shutdown);

test('GET /api/health reports a healthy server and database', async () => {
  const res = await request('GET', '/api/health');
  assert.equal(res.status, 200);
  assert.equal(res.body.success, true);
  assert.equal(res.body.data.database, 'ok');
});

test('GET /api/categories returns the six PRD categories in order', async () => {
  const res = await request('GET', '/api/categories');
  assert.equal(res.status, 200);
  assert.deepEqual(res.body.data.categories.map((c) => c.name), CATEGORY_NAMES);
});

test('GET /api/menu returns at least 20 products with the required fields', async () => {
  const res = await request('GET', '/api/menu');
  assert.equal(res.status, 200);
  const { items } = res.body.data;
  assert.ok(items.length >= 20, `expected ≥ 20 items, got ${items.length}`);
  for (const item of items) {
    assert.equal(typeof item.id, 'number');
    assert.ok(item.name && item.description);
    assert.ok(Number.isInteger(item.priceCentavos) && item.priceCentavos >= 0);
    assert.match(item.priceFormatted, /^₱\d{1,3}(,\d{3})*\.\d{2}$/);
    assert.ok(CATEGORY_NAMES.includes(item.category.name));
    assert.equal(typeof item.isAvailable, 'boolean');
    assert.equal(typeof item.isBestseller, 'boolean');
  }
});

test('prices and availability match the database records', async () => {
  const res = await request('GET', '/api/menu');
  const rows = getDb().prepare('SELECT id, price_centavos, is_available FROM menu_items').all();
  const byId = new Map(rows.map((row) => [row.id, row]));
  assert.equal(res.body.data.items.length, rows.length);
  for (const item of res.body.data.items) {
    assert.equal(item.priceCentavos, byId.get(item.id).price_centavos);
    assert.equal(item.isAvailable, byId.get(item.id).is_available === 1);
  }
});

test('QA-003 category filter returns only products of that category', async () => {
  for (const name of CATEGORY_NAMES) {
    const res = await request('GET', `/api/menu?category=${encodeURIComponent(name)}`);
    assert.equal(res.status, 200);
    assert.ok(res.body.data.items.length > 0, `${name} should have items`);
    assert.ok(res.body.data.items.every((item) => item.category.name === name));
  }
  const categories = (await request('GET', '/api/categories')).body.data.categories;
  const byId = await request('GET', `/api/menu?category=${categories[3].id}`);
  assert.ok(byId.body.data.items.every((item) => item.category.id === categories[3].id));
});

test('QA-002 search matches product name or description, case-insensitively', async () => {
  const byName = await request('GET', '/api/menu?search=LATTE');
  assert.ok(byName.body.data.items.length >= 2);
  assert.ok(byName.body.data.items.every((i) => /latte/i.test(i.name + i.description)));

  const byDescription = await request('GET', '/api/menu?search=mascarpone');
  assert.deepEqual(byDescription.body.data.items.map((i) => i.name), ['Tiramisu']);

  const none = await request('GET', '/api/menu?search=zzzz-no-such-product');
  assert.equal(none.status, 200);
  assert.equal(none.body.data.items.length, 0);
});

test('search treats LIKE wildcards literally', async () => {
  const res = await request('GET', '/api/menu?search=%25');
  assert.equal(res.status, 200);
  assert.equal(res.body.data.items.length, 0);
});

test('sold-out products are flagged', async () => {
  const res = await request('GET', '/api/menu');
  const soldOut = res.body.data.items.filter((item) => !item.isAvailable);
  assert.ok(soldOut.length >= 1);
  assert.ok(soldOut.every((item) => item.status === 'sold_out'));
  const available = await request('GET', '/api/menu?available=true');
  assert.ok(available.body.data.items.every((item) => item.isAvailable));
});

test('featured and bestseller filters come from the database', async () => {
  const featured = await request('GET', '/api/menu?featured=true');
  assert.ok(featured.body.data.items.length > 0 && featured.body.data.items.every((i) => i.isFeatured));
  const best = await request('GET', '/api/menu?bestseller=true');
  assert.ok(best.body.data.items.length > 0 && best.body.data.items.every((i) => i.isBestseller));
});

test('GET /api/menu/:id returns one product, 404 for unknown or malformed ids', async () => {
  const list = await request('GET', '/api/menu');
  const first = list.body.data.items[0];
  const one = await request('GET', `/api/menu/${first.id}`);
  assert.equal(one.status, 200);
  assert.deepEqual(one.body.data.item, first);

  for (const bad of ['999999', 'abc', '1%20OR%201=1']) {
    const res = await request('GET', `/api/menu/${bad}`);
    assert.equal(res.status, 404);
    assert.equal(res.body.success, false);
    assert.equal(res.body.error.code, 'NOT_FOUND');
  }
});

test('QA-021 SQL injection in search and category cannot alter the database', async () => {
  const before = getDb().prepare('SELECT COUNT(*) AS n FROM menu_items').get().n;
  const payload = encodeURIComponent("'; DROP TABLE menu_items; --");
  const union = encodeURIComponent("x' UNION SELECT password_hash,2,3,4,5,6,7,8,9,10,11,12,13 FROM admins --");
  for (const query of [`search=${payload}`, `category=${payload}`, `search=${union}`]) {
    const res = await request('GET', `/api/menu?${query}`);
    assert.equal(res.status, 200);
    assert.equal(res.body.data.items.length, 0);
  }
  assert.equal(getDb().prepare('SELECT COUNT(*) AS n FROM menu_items').get().n, before);
});

test('GET /api/business-info returns configurable business details', async () => {
  const res = await request('GET', '/api/business-info');
  assert.equal(res.status, 200);
  const info = res.body.data;
  assert.equal(info.name, 'The Daily Brew Café');
  assert.equal(info.openingTime, '08:00');
  assert.equal(info.closingTime, '22:00');
  assert.equal(info.reservationDurationMinutes, 90);
  assert.equal(info.timezone, 'Asia/Manila');
  assert.ok(info.address && info.phone && info.email);
});

test('QA-004 / FR-010 admin menu changes are reflected on the public menu', async () => {
  const auth = await loginAsAdmin(request);
  const categories = (await request('GET', '/api/categories')).body.data.categories;

  const created = await request('POST', '/api/admin/menu', {
    headers: auth,
    body: { name: 'Test Affogato', description: 'Vanilla gelato drowned in espresso.', price: '185.50', categoryId: categories[5].id },
  });
  assert.equal(created.status, 201);
  const { id } = created.body.data.item;
  assert.equal(created.body.data.item.priceCentavos, 18550);
  assert.equal(created.body.data.item.priceFormatted, '₱185.50');

  const soldOut = await request('PATCH', `/api/admin/menu/${id}`, {
    headers: auth,
    body: { isAvailable: false, isBestseller: true, price: '190', categoryId: categories[0].id },
  });
  assert.equal(soldOut.status, 200);

  const publicView = (await request('GET', `/api/menu/${id}`)).body.data.item;
  assert.equal(publicView.isAvailable, false);
  assert.equal(publicView.status, 'sold_out');
  assert.equal(publicView.isBestseller, true);
  assert.equal(publicView.priceCentavos, 19000);
  assert.equal(publicView.category.id, categories[0].id);

  const invalid = [
    { price: '-5' },
    { price: '12.345' },
    { priceCentavos: 10.5 },
    { name: 'x' },
    { categoryId: 99999 },
    { imageUrl: 'javascript:alert(1)' },
    { imageUrl: 'http://insecure.example/a.png' },
    { isAvailable: 'maybe' },
  ];
  for (const body of invalid) {
    const res = await request('PATCH', `/api/admin/menu/${id}`, { headers: auth, body });
    assert.equal(res.status, 400, `expected 400 for ${JSON.stringify(body)}`);
    assert.equal(res.body.error.code, 'VALIDATION_ERROR');
  }
  const missing = await request('POST', '/api/admin/menu', { headers: auth, body: { name: 'Only a name' } });
  assert.equal(missing.status, 400);
  assert.ok(missing.body.error.fields.description && missing.body.error.fields.price);

  const removed = await request('DELETE', `/api/admin/menu/${id}`, { headers: auth });
  assert.equal(removed.status, 200);
  assert.equal((await request('GET', `/api/menu/${id}`)).status, 404);
});
