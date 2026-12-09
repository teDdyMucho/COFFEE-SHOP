'use strict';

/**
 * Seed data and first-administrator provisioning.
 *
 *   npm run seed
 *
 * Safe to run repeatedly: each block only fills a table that is still empty,
 * so it never overwrites changes made through the admin dashboard.
 * The server also calls initialiseDatabase() on startup.
 */

const fs = require('node:fs');
const path = require('node:path');
const bcrypt = require('bcrypt');
const config = require('../config');
const { getDb, transaction, nowIso, closeDb } = require('./db');
const settingsService = require('../services/settings.service');
const logger = require('../utils/logger');
const { EMAIL_RE } = require('../middleware/validation');

const BCRYPT_ROUNDS = 12;
const MIN_ADMIN_PASSWORD_LENGTH = 12;

const CATEGORIES = [
  { name: 'Hot Coffee', image: '/images/menu/hot-coffee.svg' },
  { name: 'Iced Coffee', image: '/images/menu/iced-coffee.svg' },
  { name: 'Non-Coffee Drinks', image: '/images/menu/non-coffee.svg' },
  { name: 'Pastries', image: '/images/menu/pastries.svg' },
  { name: 'Meals', image: '/images/menu/meals.svg' },
  { name: 'Desserts', image: '/images/menu/desserts.svg' },
];

// [category, name, description, price in centavos, flags]
const MENU_ITEMS = [
  ['Hot Coffee', 'Espresso', 'A double shot of our house blend with a thick, golden crema.', 12000, {}],
  ['Hot Coffee', 'Americano', 'Double espresso lengthened with hot water for a clean, bold cup.', 13000, {}],
  ['Hot Coffee', 'Cappuccino', 'Equal parts espresso, steamed milk and velvety foam.', 15500, { bestseller: true }],
  ['Hot Coffee', 'Café Latte', 'Smooth espresso with steamed milk and a thin layer of microfoam.', 16000, { bestseller: true, featured: true }],
  ['Hot Coffee', 'Flat White', 'Ristretto shots with silky steamed milk for a stronger coffee flavour.', 16500, {}],
  ['Hot Coffee', 'Caramel Macchiato', 'Vanilla-sweetened milk marked with espresso and a caramel drizzle.', 18000, { featured: true }],
  ['Iced Coffee', 'Iced Americano', 'Double espresso over ice and cold water. Crisp and refreshing.', 14000, {}],
  ['Iced Coffee', 'Iced Spanish Latte', 'Espresso, fresh milk and condensed milk over ice. Sweet and creamy.', 18500, { bestseller: true, featured: true }],
  ['Iced Coffee', 'Cold Brew', 'Steeped for eighteen hours for a smooth, low-acid finish.', 16500, {}],
  ['Iced Coffee', 'Iced Mocha', 'Espresso and dark chocolate over ice, finished with cold milk.', 18500, {}],
  ['Iced Coffee', 'Sea Salt Caramel Cold Brew', 'Cold brew topped with caramel and a sea-salt cream cap.', 19500, { bestseller: true }],
  ['Non-Coffee Drinks', 'Matcha Latte', 'Ceremonial-grade matcha whisked with steamed milk.', 18000, { featured: true }],
  ['Non-Coffee Drinks', 'Dark Chocolate', 'Rich dark chocolate melted into steamed milk.', 16500, {}],
  ['Non-Coffee Drinks', 'Chai Tea Latte', 'Black tea with cinnamon, cardamom and ginger, topped with milk.', 17000, {}],
  ['Non-Coffee Drinks', 'Calamansi Honey Iced Tea', 'Brewed black tea with fresh calamansi and wild honey.', 14000, { soldOut: true }],
  ['Pastries', 'Butter Croissant', 'Flaky, all-butter croissant baked fresh every morning.', 11000, { bestseller: true }],
  ['Pastries', 'Pain au Chocolat', 'Laminated pastry wrapped around two bars of dark chocolate.', 13000, {}],
  ['Pastries', 'Ensaymada', 'Soft brioche topped with buttercream and aged cheese.', 9500, { featured: true }],
  ['Pastries', 'Blueberry Muffin', 'Moist vanilla muffin loaded with blueberries and a crumb top.', 10500, {}],
  ['Meals', 'Chicken Pesto Panini', 'Grilled chicken, basil pesto and mozzarella on pressed ciabatta.', 26500, {}],
  ['Meals', 'Beef Tapa Rice Bowl', 'House-cured beef tapa, garlic rice and a sunny-side-up egg.', 28500, { bestseller: true, featured: true }],
  ['Meals', 'Truffle Mushroom Pasta', 'Linguine in a creamy mushroom sauce finished with truffle oil.', 29500, {}],
  ['Meals', 'Classic Breakfast Plate', 'Two eggs, bacon, toasted sourdough and a side salad.', 27500, {}],
  ['Desserts', 'Basque Burnt Cheesecake', 'Caramelised on the outside, creamy and custard-like inside.', 19500, { bestseller: true, featured: true }],
  ['Desserts', 'Tiramisu', 'Espresso-soaked ladyfingers layered with mascarpone cream.', 18500, {}],
  ['Desserts', 'Chocolate Fudge Cake', 'Three layers of moist chocolate sponge and fudge frosting.', 17500, {}],
];

const TABLES = [
  ['Table 01', 2],
  ['Table 02', 2],
  ['Table 03', 4],
  ['Table 04', 4],
  ['Table 05', 6],
  ['Table 06', 8],
  ['Table 07', 2],
  ['Table 08', 2],
  ['Table 09', 4],
  ['Table 10', 4],
];

/** "Café Latte" → "cafe-latte": file name of a product photo. */
function productSlug(name) {
  return name
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-|-$/g, '');
}

function isEmpty(db, table) {
  return db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get().n === 0;
}

/** Inserts sample categories, menu items, tables and settings where missing. */
function seedReferenceData() {
  const summary = { categories: 0, menuItems: 0, tables: 0 };

  transaction((db) => {
    const now = nowIso();

    if (isEmpty(db, 'categories')) {
      const insert = db.prepare('INSERT INTO categories (name, sort_order, created_at) VALUES (?, ?, ?)');
      CATEGORIES.forEach((category, index) => insert.run(category.name, index + 1, now));
      summary.categories = CATEGORIES.length;
    }

    if (isEmpty(db, 'menu_items')) {
      const categoryId = db.prepare('SELECT id FROM categories WHERE name = ?');
      const insert = db.prepare(
        `INSERT INTO menu_items
           (category_id, name, description, price_centavos, image_url,
            is_available, is_bestseller, is_featured, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      );
      for (const [categoryName, name, description, price, flags] of MENU_ITEMS) {
        const category = categoryId.get(categoryName);
        if (!category) continue;
        // Real product photo when one exists, otherwise the category illustration.
        const photo = `/images/menu/items/${productSlug(name)}.jpg`;
        const image = fs.existsSync(path.join(__dirname, '..', 'public', photo))
          ? photo
          : CATEGORIES.find((c) => c.name === categoryName).image;
        insert.run(
          category.id,
          name,
          description,
          price,
          image,
          flags.soldOut ? 0 : 1,
          flags.bestseller ? 1 : 0,
          flags.featured ? 1 : 0,
          now,
          now
        );
        summary.menuItems += 1;
      }
    }

    if (isEmpty(db, 'tables')) {
      const insert = db.prepare(
        'INSERT INTO tables (table_number, capacity, is_active, created_at, updated_at) VALUES (?, ?, 1, ?, ?)'
      );
      for (const [tableNumber, capacity] of TABLES) insert.run(tableNumber, capacity, now, now);
      summary.tables = TABLES.length;
    }
  });

  settingsService.seedDefaults();
  return summary;
}

/**
 * Creates the first administrator from ADMIN_USERNAME / ADMIN_EMAIL /
 * ADMIN_INITIAL_PASSWORD when the admins table is empty. The plaintext
 * password is hashed with bcrypt and never stored or logged.
 *
 * @returns {Promise<'created'|'exists'|'skipped'>}
 */
async function provisionAdmin() {
  const db = getDb();
  if (!isEmpty(db, 'admins')) return 'exists';

  const { username, email, initialPassword } = config.adminBootstrap;
  if (!username || !email || !initialPassword) return 'skipped';

  if (!/^[A-Za-z0-9._-]{3,40}$/.test(username)) {
    throw new Error('ADMIN_USERNAME must be 3–40 characters: letters, digits, dot, underscore or hyphen.');
  }
  if (!EMAIL_RE.test(email)) throw new Error('ADMIN_EMAIL is not a valid email address.');
  if (initialPassword.length < MIN_ADMIN_PASSWORD_LENGTH) {
    throw new Error(`ADMIN_INITIAL_PASSWORD must be at least ${MIN_ADMIN_PASSWORD_LENGTH} characters.`);
  }
  // bcrypt only reads the first 72 bytes; refuse longer input instead of silently truncating it.
  if (Buffer.byteLength(initialPassword, 'utf8') > 72) {
    throw new Error('ADMIN_INITIAL_PASSWORD must be at most 72 bytes.');
  }

  const passwordHash = await bcrypt.hash(initialPassword, config.isTest ? 4 : BCRYPT_ROUNDS);
  db.prepare(
    'INSERT INTO admins (username, email, password_hash, is_active, created_at) VALUES (?, ?, ?, 1, ?)'
  ).run(username, email.toLowerCase(), passwordHash, nowIso());
  return 'created';
}

/** Schema (applied by getDb), reference data and administrator provisioning. */
async function initialiseDatabase() {
  const seeded = seedReferenceData();
  const admin = await provisionAdmin();
  return { seeded, admin };
}

module.exports = { initialiseDatabase, seedReferenceData, provisionAdmin, CATEGORIES, MENU_ITEMS, TABLES };

if (require.main === module) {
  initialiseDatabase()
    .then(({ seeded, admin }) => {
      logger.info('seed.completed', { ...seeded, admin, database: config.databasePath });
      if (admin === 'skipped') {
        logger.warn('seed.admin_not_created', {
          reason: 'Set ADMIN_USERNAME, ADMIN_EMAIL and ADMIN_INITIAL_PASSWORD in .env, then run npm run seed again.',
        });
      }
      closeDb();
    })
    .catch((error) => {
      process.stderr.write(`Seeding failed: ${error.message}\n`);
      closeDb();
      process.exitCode = 1;
    });
}
