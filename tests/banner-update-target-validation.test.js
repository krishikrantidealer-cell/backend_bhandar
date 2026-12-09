const test = require('node:test');
const assert = require('node:assert/strict');
const Banner = require('../src/models/Banner');
const Product = require('../src/models/Product');
const { validateTarget } = require('../src/controllers/bannerController');

test('editing banner artwork validates banner fields without requiring an unchanged target to remain available', async t => {
  t.mock.method(Product, 'exists', async () => {
    throw new Error('unchanged product target must not be queried');
  });
  const banner = new Banner({
    type: 'EXCLUSIVE', title: 'Exclusive promotion',
    imageUrl: 'https://storage.googleapis.com/example/full.webp',
    imageUrlMedium: 'https://storage.googleapis.com/example/medium.webp',
    linkType: 'PRODUCT', linkValue: 'retired-product-slug', displayOrder: 1, isActive: true,
  });
  await validateTarget(banner, { checkReference: false });
});

test('changing or activating a banner target still checks that the destination exists', async t => {
  t.mock.method(Product, 'exists', async () => null);
  const banner = new Banner({
    type: 'EXCLUSIVE', title: 'Exclusive promotion',
    imageUrl: 'https://storage.googleapis.com/example/full.webp',
    linkType: 'PRODUCT', linkValue: 'missing-product-slug', displayOrder: 1, isActive: true,
  });
  await assert.rejects(validateTarget(banner), error => error.status === 400);
});
