'use strict';

const express = require('express');
const menuService = require('../services/menu.service');
const { parseId } = require('../middleware/validation');
const { ok } = require('../utils/respond');

const router = express.Router();

// GET /api/menu?category=&search=&bestseller=&featured=&available=
router.get('/menu', (req, res) => {
  const filters = menuService.parseListQuery(req.query);
  const items = menuService.listItems(filters);
  ok(res, { items, count: items.length });
});

// GET /api/menu/:id
router.get('/menu/:id', (req, res) => {
  ok(res, { item: menuService.getItem(parseId(req.params.id)) });
});

// GET /api/categories
router.get('/categories', (req, res) => {
  ok(res, { categories: menuService.listCategories() });
});

module.exports = router;
