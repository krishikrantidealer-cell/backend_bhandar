const test = require('node:test');
const assert = require('node:assert/strict');
const Banner = require('../src/models/Banner');
const { Counter } = require('../src/models/Counter');
const gcs = require('../src/config/gcs');
const { bannerFolderForPlacement } = require('../src/services/adminImageUpload');
const { enforceHomeBannerLimit, enforcePromotionalPlacementLimit, validateHomeBannerAssets, validatePromotionalBannerAssets, MAX_HOME_BANNERS } = require('../src/controllers/bannerController');

test('Home banner limit serializes a create and allows slots below six', async t => {
  let lockFilter;
  let countQuery;
  t.mock.method(Counter, 'findOneAndUpdate', async (filter, update, options) => {
    lockFilter = filter;
    assert.equal(update.$inc.seq, 1);
    assert.ok(options.session);
  });
  t.mock.method(Banner, 'countDocuments', query => {
    countQuery = query;
    return { session: async () => 5 };
  });
  const session = {};
  await enforceHomeBannerLimit('home', session);
  assert.equal(lockFilter._id, 'home-banner-limit-lock');
  assert.deepEqual(countQuery.type.$in, ['HOME', 'home', 'HERO', 'hero']);
});

test('Home banner limit rejects a seventh record and ignores other placements', async t => {
  t.mock.method(Counter, 'findOneAndUpdate', async () => {});
  t.mock.method(Banner, 'countDocuments', query => ({ session: async () => 6 }));
  await assert.rejects(enforceHomeBannerLimit('HOME', {}), error =>
    error.status === 409 && error.code === 'HOME_BANNER_LIMIT');
  await enforceHomeBannerLimit('CATEGORY', {});
  assert.equal(MAX_HOME_BANNERS, 6);
});

test('Home hero artwork must be paired full and medium files in the configured banner bucket folder', () => {
  const base = 'https://storage.googleapis.com/krishi-bhandar-banners-promotions-media-us/home%20carousel_banner/123e4567-e89b-12d3-a456-426614174000';
  assert.doesNotThrow(() => validateHomeBannerAssets({ type: 'HOME', imageUrl: `${base}_full.webp`, imageUrlMedium: `${base}_med.webp` }));
  assert.throws(() => validateHomeBannerAssets({ type: 'HOME', imageUrl: 'https://example.com/hero.webp', imageUrlMedium: 'https://example.com/mobile.webp' }), { code: 'INVALID_HOME_BANNER_ASSET' });
  assert.doesNotThrow(() => validateHomeBannerAssets({ type: 'CATEGORY', imageUrl: 'https://example.com/category.webp' }));
});

test('Promotional banner artwork must be a matching full and medium pair in promotional_banners', () => {
  const base = 'https://storage.googleapis.com/krishi-bhandar-banners-promotions-media-us/promotional_banners/123e4567-e89b-12d3-a456-426614174000';
  assert.doesNotThrow(() => validatePromotionalBannerAssets({
    type: 'PROMOTIONAL', imageUrl: `${base}_full.webp`, imageUrlMedium: `${base}_med.webp`,
  }));
  assert.doesNotThrow(() => validatePromotionalBannerAssets({
    type: 'PROMOTIONAL_SIDEBAR', imageUrl: `${base}_full.webp`, imageUrlMedium: `${base}_med.webp`,
  }));
  assert.equal(bannerFolderForPlacement('Promotional Sidebar'), 'promotional_banners');
  assert.throws(() => validatePromotionalBannerAssets({
    type: 'PROMOTIONAL', imageUrl: `${base}_full.webp`,
  }), { code: 'INVALID_PROMOTIONAL_BANNER_ASSET' });
  assert.throws(() => validatePromotionalBannerAssets({
    type: 'PROMOTIONAL', imageUrl: `${base}_full.webp`,
    imageUrlMedium: base.replace('123e4567-e89b-12d3-a456-426614174000', '123e4567-e89b-12d3-a456-426614174001') + '_med.webp',
  }), { code: 'INVALID_PROMOTIONAL_BANNER_ASSET' });
});

test('a promotional placement allows only one active banner and serializes competing writes', async t => {
  let lockFilter;
  let countQuery;
  let activeBannerCount = 0;
  t.mock.method(Counter, 'findOneAndUpdate', async filter => { lockFilter = filter; });
  t.mock.method(Banner, 'countDocuments', query => {
    countQuery = query;
    return { session: async () => activeBannerCount };
  });
  const session = {};
  await enforcePromotionalPlacementLimit('Promotional Sidebar', true, session);
  assert.equal(lockFilter._id, 'banner-placement:PROMOTIONAL_SIDEBAR');
  assert.deepEqual(countQuery.type.$in, ['PROMOTIONAL_SIDEBAR', 'promotional_sidebar']);
  assert.equal(countQuery.isActive, true);

  activeBannerCount = 1;
  await assert.rejects(
    enforcePromotionalPlacementLimit('PROMOTIONAL_SIDEBAR', true, session),
    error => error.status === 409 && error.code === 'PROMOTIONAL_PLACEMENT_ALREADY_ACTIVE'
  );
  await enforcePromotionalPlacementLimit('PROMOTIONAL_SIDEBAR', false, session);
});

test('promotional banner signed URLs are reused while remaining valid for the browser cache window', async t => {
  const objectId = '123e4567-e89b-12d3-a456-426614174000';
  const objectUrl = `https://storage.googleapis.com/krishi-bhandar-banners-promotions-media-us/promotional_banners/${objectId}_full.webp`;
  let signingCalls = 0;
  t.mock.method(gcs.bannerBucket, 'file', () => ({
    getSignedUrl: async () => {
      signingCalls += 1;
      return [`https://storage.googleapis.com/signed/${objectId}`];
    },
  }));
  const [first, second] = await Promise.all([
    gcs.signCatalogImage(objectUrl),
    gcs.signCatalogImage(objectUrl),
  ]);
  assert.equal(first, second);
  assert.equal(signingCalls, 1);
  assert.equal(gcs.BANNER_IMAGE_CACHE_CONTROL, 'private, max-age=3600');
});
