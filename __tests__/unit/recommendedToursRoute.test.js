const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '../..');

/**
 * `/tours/recommended` is a static sibling of `/tours/:slug`. If it is
 * registered after the dynamic route, Express matches it as a slug and the
 * booking workspace gets a 404 "Tour not found" instead of recommendations.
 */
describe('TravioGhana recommended tours route', () => {
  const source = fs.readFileSync(path.join(ROOT, 'src/brands/ghana/routes.js'), 'utf8');

  it('is registered before /tours/:slug can shadow it', () => {
    const recommended = source.indexOf(
      "router.get('/tours/recommended', travioGhanaController.getRecommendedTours);"
    );
    const slug = source.indexOf("router.get('/tours/:slug',");

    expect(recommended).toBeGreaterThan(-1);
    expect(slug).toBeGreaterThan(-1);
    expect(recommended).toBeLessThan(slug);
  });
});
