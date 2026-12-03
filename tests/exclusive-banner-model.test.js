const test = require('node:test');
const assert = require('node:assert/strict');
const Banner = require('../src/models/Banner');

test('Exclusive banners support all clickable destination types', async () => {
  for (const [linkType, linkValue] of [['PRODUCT', 'sample-product'], ['CATEGORY', 'fungicides'], ['COLLECTION', 'bio-products'], ['URL', 'https://example.com/new']]) {
    const banner = new Banner({ type: 'exclusive', imageUrl: 'https://example.com/image.webp', linkType, linkValue });
    await banner.validate();
    assert.equal(banner.type, 'EXCLUSIVE');
  }
});

test('Exclusive banners reject unsafe external destinations', async () => {
  const banner = new Banner({ type: 'EXCLUSIVE', imageUrl: 'https://example.com/image.webp', linkType: 'URL', linkValue: 'javascript:alert(1)' });
  await assert.rejects(banner.validate(), /linkValue/);
});
