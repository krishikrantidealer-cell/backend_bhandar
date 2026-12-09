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

test('all banner placements accept an optional HTTPS click-through URL', async () => {
  for (const type of ['HOME', 'CATEGORY', 'EXCLUSIVE', 'PROMOTIONAL', 'PROMOTIONAL_HOME_FOOTER', 'PROMOTIONAL_CUSTOM']) {
    const banner = new Banner({
      type,
      imageUrl: 'https://example.com/image.webp',
      linkType: type === 'CATEGORY' ? 'CATEGORY' : 'NONE',
      linkValue: type === 'CATEGORY' ? 'insecticides' : '',
      externalUrl: 'https://example.com/offer?source=banner',
    });
    await banner.validate();
    assert.equal(banner.externalUrl, 'https://example.com/offer?source=banner');
  }
});

test('banner external URL rejects insecure and credential-bearing URLs', async () => {
  for (const externalUrl of ['http://example.com', 'https://user:pass@example.com']) {
    const banner = new Banner({
      type: 'HOME', imageUrl: 'https://example.com/image.webp', externalUrl,
    });
    await assert.rejects(banner.validate(), /externalUrl/);
  }
});
