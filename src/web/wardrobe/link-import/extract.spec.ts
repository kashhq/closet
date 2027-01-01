import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  type ExtractedProduct,
  extractProduct,
  MAX_IMAGE_CANDIDATES,
  parsePrice,
} from './extract';
import { formPost, readGarmentForm } from '../garment-input';
import { importedForm } from './prefill';

const fixture = (name: string) =>
  readFileSync(join(__dirname, 'fixtures', name), 'utf8');

const NOTHING: ExtractedProduct = {
  source: null,
  confidence: 'title-only',
  name: null,
  brand: null,
  price: null,
  colors: [],
  category: null,
  type: null,
  materials: [],
  fabricWeight: null,
  warmth: null,
  sleeve: null,
  images: [],
};

const page = (head: string) => `<html><head>${head}</head></html>`;

describe('extractProduct', () => {
  it('reads a Shopify product page from its ProductGroup JSON-LD', () => {
    const page = new URL(
      'https://acme-supply.test/products/heavyweight-pocket-tee?variant=4401',
    );

    expect(extractProduct(fixture('shopify-product.html'), page)).toEqual({
      source: 'json-ld',
      confidence: 'product',
      name: 'Heavyweight Pocket Tee – Navy',
      brand: 'Acme Supply Co.',
      // On the variant only, as Shopify writes it.
      price: { amount: '48.00', currency: 'USD', regular: null },
      colors: ['blue'],
      category: 'tops',
      type: 't-shirt',
      materials: ['cotton'],
      fabricWeight: 240,
      // A stated weight leaves warmth to the form's presets.
      warmth: null,
      sleeve: null,
      images: [
        'https://acme-supply.test/cdn/shop/files/pocket-tee-navy-front.jpg?v=1712345678&width=1920',
        'https://acme-supply.test/cdn/shop/files/pocket-tee-navy-back.jpg?v=1712345678&width=1920',
        'https://acme-supply.test/cdn/shop/files/pocket-tee-navy-front.jpg?v=1712345678',
        'http://acme-supply.test/cdn/shop/files/pocket-tee-navy-front.jpg?v=1712345678',
      ],
    });
  });

  it('finds the Product in an @graph, repairing a raw newline in a string', () => {
    const page = new URL('https://irondenim.test/produkt/selvedge-jeans/');

    expect(extractProduct(fixture('woocommerce-graph.html'), page)).toEqual({
      source: 'json-ld',
      confidence: 'product',
      name: 'Selvedge Jeans 14 oz',
      brand: 'Iron Denim',
      price: { amount: '1299.00', currency: 'SEK', regular: null },
      colors: ['blue'],
      category: 'bottoms',
      type: 'jeans',
      materials: ['cotton', 'denim'],
      fabricWeight: 475,
      warmth: null,
      sleeve: null,
      images: [
        'https://irondenim.test/wp-content/uploads/2026/03/selvedge-jeans.jpg',
      ],
    });
  });

  it('falls back to Open Graph, resolving images against <base href>', () => {
    const page = new URL('https://knitwear.test/products/merino-crew');

    expect(extractProduct(fixture('open-graph-only.html'), page)).toEqual({
      source: 'open-graph',
      confidence: 'product',
      name: 'Merino Crew Sweater',
      brand: 'Knitwear Co.',
      price: { amount: '120.00', currency: 'EUR', regular: null },
      colors: ['grey'],
      category: 'tops',
      type: 'sweater',
      materials: ['merino'],
      fabricWeight: null,
      warmth: null,
      sleeve: null,
      images: [
        'https://cdn.knitwear.test/assets/images/merino-crew-charcoal.jpg',
        'https://cdn.knitwear.test/assets/images/merino-crew-detail.jpg',
      ],
    });
  });

  it('falls back to <title> without the site name', () => {
    const html =
      '<html><head><title>Linen Shirt Dress | Boutique</title></head></html>';

    expect(extractProduct(html, new URL('https://boutique.test/p/1'))).toEqual({
      ...NOTHING,
      source: 'title',
      confidence: 'title-only',
      name: 'Linen Shirt Dress',
      brand: 'Boutique',
      category: 'dresses',
      type: 'day-dress',
      materials: ['linen'],
    });
  });

  describe('confidence', () => {
    const jsonLd = `<script type="application/ld+json">{"@type":"Product","name":"Wool Coat","brand":"Acme"}</script>`;
    const ogOnly =
      '<meta property="og:title" content="Acme Outerwear"><meta property="og:image" content="/logo.png">';
    const appShell =
      '<html><head><title>Acme</title></head><body><div id="root"></div></body></html>';
    const product = new URL('https://acme.test/p/wool-coat-123');

    it.each([
      ['a JSON-LD Product', page(jsonLd), 'product'],
      [
        'Open Graph with product tags',
        page(`${ogOnly}<meta property="product:price:amount" content="9">`),
        'product',
      ],
      [
        'Open Graph typed as a product',
        page(`${ogOnly}<meta property="og:type" content="product">`),
        'product',
      ],
      ['Open Graph alone', page(ogOnly), 'page'],
      ['an app shell with only a title', appShell, 'title-only'],
      ['an empty page', '', 'title-only'],
    ] as const)('is read from %s', (_, html, confidence) => {
      expect(extractProduct(html, product).confidence).toBe(confidence);
    });

    it('is title-only when the link was redirected to the home page, whatever it says', () => {
      const home = new URL('https://acme.test/');
      expect(extractProduct(page(jsonLd), home, product).confidence).toBe(
        'title-only',
      );
      for (const landing of [
        'https://acme.test/en-us/',
        'https://acme.test/us',
      ]) {
        expect(
          extractProduct(page(jsonLd), new URL(landing), product).confidence,
        ).toBe('title-only');
      }
      // Another host's root: a consent or tracking redirect that ended at a home page.
      expect(
        extractProduct(page(jsonLd), new URL('https://www.acme.test/'), product)
          .confidence,
      ).toBe('title-only');
    });

    it('stays product when a shop tidies the address: a canonical redirect to an ancestor', () => {
      const asked = new URL('https://acme.test/product/123/wool-coat');
      for (const final of [
        'https://acme.test/product/123',
        'https://acme.test/product',
        'https://acme.test/en-us/product/123',
      ]) {
        expect(
          extractProduct(page(jsonLd), new URL(final), asked).confidence,
        ).toBe('product');
      }
    });

    it('keeps a null brand on a product read, the shop standing in only below it', () => {
      const store = new URL('https://www.nordstrom.test/p/1');
      expect(
        extractProduct(
          page(
            '<script type="application/ld+json">{"@type":"Product","name":"Wool Coat"}</script><meta property="og:site_name" content="Nordstrom">',
          ),
          store,
        ),
      ).toMatchObject({ confidence: 'product', brand: null });
      expect(
        extractProduct(
          page(
            '<meta property="og:title" content="Wool Coat"><meta property="og:site_name" content="Nordstrom">',
          ),
          store,
        ),
      ).toMatchObject({ confidence: 'page', brand: 'Nordstrom' });
    });

    it('is not lowered by a redirect that stayed as deep as the link was', () => {
      const locale = new URL('https://acme.test/us/p/wool-coat-123');
      expect(extractProduct(page(jsonLd), locale, product).confidence).toBe(
        'product',
      );
    });

    it('is not lowered when the link itself was the home page', () => {
      const home = new URL('https://acme.test/');
      expect(extractProduct(page(jsonLd), home).confidence).toBe('product');
    });
  });

  it('strips the site from a title and takes the brand from og:site_name', () => {
    const html = page(
      '<title>Mens Merino Sweater | UNIQLO US</title><meta property="og:site_name" content="UNIQLO">',
    );
    expect(
      extractProduct(html, new URL('https://www.uniqlo.com/us/p/1')),
    ).toMatchObject({ name: 'Mens Merino Sweater', brand: 'UNIQLO' });
  });

  it('strips a title suffix only when it is the site, so a variant stays', () => {
    // The Shopify fixture's own <title>: "Heavyweight Pocket Tee – Navy –
    // Acme Supply Co." loses only the site, and its og:site_name names it.
    const shopify = fixture('shopify-product.html')
      .replace(/<script type="application\/ld\+json"[\s\S]*?<\/script>/g, '')
      .replace(/<meta property="og:title"[^>]*>/g, '');
    expect(
      extractProduct(
        shopify,
        new URL('https://acme-supply.test/products/heavyweight-pocket-tee'),
      ).name,
    ).toBe('Heavyweight Pocket Tee – Navy');
    const variant = page(
      '<title>Pocket Tee – Navy</title><meta property="og:title" content="Pocket Tee – Navy"><meta property="og:site_name" content="Acme Supply Co.">',
    );
    const url = new URL('https://acme-supply.test/products/pocket-tee');
    expect(extractProduct(variant, url).name).toBe('Pocket Tee – Navy');
    const branded = page(
      '<meta property="og:title" content="Pocket Tee – Navy | Acme Supply Co.">' +
        '<meta property="og:site_name" content="Acme Supply Co.">',
    );
    expect(extractProduct(branded, url).name).toBe('Pocket Tee – Navy');
    // The domain's own name counts when the page gives no og:site_name.
    expect(
      extractProduct(page('<title>Pocket Tee | Acme-supply</title>'), url).name,
    ).toBe('Pocket Tee');
  });

  it.each([
    ['https://www.uniqlo.com/p/1', 'Uniqlo'],
    ['https://shop.example.co.uk/p/1', 'Example'],
    ['http://127.0.0.2/p/1', null],
    // A shop on a hosting platform is its subdomain, never the platform (#799).
    ['https://acme.myshopify.com/products/tee', 'Acme'],
    ['https://shop.acme.myshopify.com/products/tee', 'Acme'],
    ['https://acme-goods.squarespace.com/shop/tee', 'Acme-goods'],
    ['https://myshopify.com/', null],
  ])('falls back from a missing brand to the domain: %s', (url, brand) => {
    const html = page('<title>Tee | Shop</title>');
    expect(extractProduct(html, new URL(url)).brand).toBe(brand);
  });

  it('reads a colour from the address when the page names none', () => {
    const html = page(
      '<meta property="og:title" content="Merino Crew Sweater">',
    );
    expect(
      extractProduct(html, new URL('https://k.test/p/merino-crew-navy.html'))
        .colors,
    ).toEqual(['blue']);
    expect(
      extractProduct(html, new URL('https://k.test/p/merino-crew?Color=Olive'))
        .colors,
    ).toEqual(['green']);
    expect(
      extractProduct(html, new URL('https://k.test/p/merino-crew?color=olive'))
        .colors,
    ).toEqual(['green']);
  });

  it('keeps a product read without a colour when the address names a brand or style', () => {
    const html = page(
      '<meta property="og:title" content="Iron Ranger"><meta property="product:brand" content="Red Wing">',
    );
    const read = extractProduct(
      html,
      new URL('https://k.test/p/red-wing-boots'),
    );

    expect(read.confidence).toBe('product');
    expect(read.colors).toEqual([]);
    const ld = `<script type="application/ld+json">{"@type":"Product","name":"Flannel Shirt"}</script>`;
    expect(
      extractProduct(ld, new URL('https://k.test/p/blackwatch-plaid')).colors,
    ).toEqual([]);
  });

  it('reads an explicit colour parameter even on a product read', () => {
    const html = page(
      '<meta property="og:title" content="Iron Ranger"><meta property="product:brand" content="Red Wing">',
    );
    const read = extractProduct(
      html,
      new URL('https://k.test/p/red-wing-boots?Color=Olive'),
    );

    expect(read.confidence).toBe('product');
    expect(read.colors).toEqual(['green']);
  });

  it('finds nothing on a page without any of it', () => {
    const html = '<html><body><h1>Access denied</h1></body></html>';

    expect(extractProduct(html, new URL('https://shop.test/'))).toEqual(
      NOTHING,
    );
  });

  it('guesses warmth from "heavyweight" when no weight is stated', () => {
    const html = `<script type="application/ld+json">
      {"@type": "Product", "name": "Heavyweight Hoodie"}</script>`;

    expect(extractProduct(html, new URL('https://shop.test/'))).toMatchObject({
      category: 'tops',
      type: 'hoodie',
      fabricWeight: null,
      warmth: 4,
    });
  });

  it.each([
    ['an image string', '"https://cdn.test/a.jpg"', ['https://cdn.test/a.jpg']],
    [
      'an ImageObject list',
      '[{"@type": "ImageObject", "contentUrl": "/a.jpg"}, {"url": ["/b.jpg"]}]',
      ['https://shop.test/a.jpg', 'https://shop.test/b.jpg'],
    ],
    ['a number', '42', []],
  ])('reads %s as image candidates', (_label, image, expected) => {
    const html = `<script type="application/ld+json">
      {"@type": "Product", "name": "Tee", "image": ${image}}</script>`;

    expect(extractProduct(html, new URL('https://shop.test/p')).images).toEqual(
      expected,
    );
  });

  it(`keeps at most ${MAX_IMAGE_CANDIDATES} image candidates`, () => {
    const images = Array.from({ length: 20 }, (_, i) => `"/img/${i}.jpg"`);
    const html = `<script type="application/ld+json">
      {"@type": "Product", "name": "Tee", "image": [${images.join(',')}]}</script>`;

    expect(
      extractProduct(html, new URL('https://shop.test/')).images,
    ).toHaveLength(MAX_IMAGE_CANDIDATES);
  });

  it('reads a brand given as a plain string, a Brand, or a list', () => {
    for (const brand of [
      '"Acme"',
      '{"@type": "Brand", "name": "Acme"}',
      '[{"name": "Acme"}]',
    ]) {
      const html = `<script type="application/ld+json">
        {"@type": "Product", "name": "Tee", "brand": ${brand}}</script>`;
      expect(extractProduct(html, new URL('https://shop.test/')).brand).toBe(
        'Acme',
      );
    }
  });

  it('passes over an empty Product node to the one that says something', () => {
    const html = `
      <script type="application/ld+json">{"@type": "Product", "@id": "#product"}</script>
      <script type="application/ld+json">{"@graph": [
        {"@type": "Product", "@id": "#product"},
        {"@type": "Product", "name": "Oxford Shirt", "brand": "Acme"}
      ]}</script>`;

    expect(extractProduct(html, new URL('https://shop.test/'))).toMatchObject({
      source: 'json-ld',
      name: 'Oxford Shirt',
      brand: 'Acme',
    });
  });

  it('does not credit JSON-LD when its only Product is empty', () => {
    const html = `
      <script type="application/ld+json">{"@type": "Product", "@id": "#product"}</script>
      <meta property="og:title" content="Oxford Shirt">`;

    expect(extractProduct(html, new URL('https://shop.test/'))).toMatchObject({
      source: 'open-graph',
      name: 'Oxford Shirt',
    });
  });

  it.each([
    'application/ld+json; charset=utf-8',
    'Application/LD+JSON ;charset="UTF-8"',
  ])('reads JSON-LD typed %s', (type) => {
    const html = `<script type='${type}'>{"@type": "Product", "name": "Tee"}</script>`;

    expect(extractProduct(html, new URL('https://shop.test/'))).toMatchObject({
      source: 'json-ld',
      name: 'Tee',
    });
  });

  it('bounds the name to the form field', () => {
    const html = `<script type="application/ld+json">
      {"@type": "Product", "name": "${'Tee '.repeat(200)}"}</script>`;

    expect(
      extractProduct(html, new URL('https://shop.test/')).name!.length,
    ).toBeLessThanOrEqual(200);
  });

  describe('hostile or broken pages', () => {
    const page = new URL('https://shop.test/');

    it.each([
      [
        'JSON-LD that is not JSON',
        '<script type="application/ld+json">{"@type": "Product", "name": </script>',
      ],
      [
        'JSON-LD that is a string',
        '<script type="application/ld+json">"Product"</script>',
      ],
      [
        'JSON-LD that is null',
        '<script type="application/ld+json">null</script>',
      ],
      [
        'a Product without fields',
        '<script type="application/ld+json">{"@type": "Product"}</script>',
      ],
      [
        'fields of the wrong types',
        '<script type="application/ld+json">{"@type": "Product", "name": {"a": 1}, "brand": 7, "offers": "free", "image": {"url": {"x": 1}}, "hasVariant": 3, "material": {}}</script>',
      ],
      [
        'an @type that is not a string',
        '<script type="application/ld+json">{"@type": {"x": 1}, "@graph": 5}</script>',
      ],
      [
        'deep nesting',
        `<script type="application/ld+json">${'['.repeat(5000)}${']'.repeat(5000)}</script>`,
      ],
      [
        'a nested Product past the depth bound',
        `<script type="application/ld+json">${'{"a":'.repeat(50)}{"@type":"Product","name":"Deep"}${'}'.repeat(50)}</script>`,
      ],
      [
        'an unclosed script',
        '<script type="application/ld+json">{"@type": "Product", "name": "Tee"}',
      ],
      ['an unclosed tag', '<meta property="og:title" content="Tee'],
      ['an unclosed comment', '<!-- <title>Hidden</title>'],
      [
        'a prototype key',
        '<script type="application/ld+json">{"__proto__": {"@type": "Product"}, "constructor": 1}</script>',
      ],
      [
        'bad character references',
        '<title>&#xD800; &#99999999; &bogus;</title>',
      ],
      [
        'a base that is not http',
        '<base href="javascript:alert(1)"><meta property="og:image" content="/a.jpg">',
      ],
    ])('survives %s', (_label, html) => {
      expect(() => extractProduct(html, page)).not.toThrow();
    });

    it('ignores a base href that is not http(s)', () => {
      const html =
        '<base href="javascript:alert(1)"><meta property="og:image" content="/a.jpg">';

      expect(extractProduct(html, page).images).toEqual([
        'https://shop.test/a.jpg',
      ]);
    });

    it('stops at the depth bound instead of walking forever', () => {
      const html = `<script type="application/ld+json">${'{"a":'.repeat(50)}{"@type":"Product","name":"Deep"}${'}'.repeat(50)}</script>`;

      expect(extractProduct(html, page).source).toBeNull();
    });

    it('skips a broken block and reads the next', () => {
      const html = `
        <script type="application/ld+json">{"@type": "Product", "name": </script>
        <script type="application/ld+json">{"@type": "Product", "name": "Second"}</script>`;

      expect(extractProduct(html, page).name).toBe('Second');
    });

    it('does not read a title or JSON-LD out of a script, a style or a comment', () => {
      const html = `
        <script>var s = '<title>From script</title>';</script>
        <style>/* <title>From style</title> */</style>
        <!-- <script type="application/ld+json">{"@type":"Product","name":"From comment"}</script> -->
        <title>Real &amp; Proper</title>`;

      expect(extractProduct(html, page)).toMatchObject({
        source: 'title',
        name: 'Real & Proper',
      });
    });

    it('reads attributes in any quoting and order, with ">" inside a value', () => {
      const html = `<meta content='A > B Tee' property=og:title>`;

      expect(extractProduct(html, page).name).toBe('A > B Tee');
    });

    it('scans a large page in linear time', () => {
      // Many unterminated scripts and quotes: a backtracking scanner would
      // take minutes here.
      const html =
        '<script type="application/ld+json">'.repeat(20000) +
        '<a href="'.repeat(20000) +
        'x'.repeat(1024 * 1024);
      const started = performance.now();

      extractProduct(html, page);

      expect(performance.now() - started).toBeLessThan(1000);
    });
  });
});

describe('extractProduct with a variant in the link', () => {
  const base = 'https://shop.example/products/crew';
  const url = (variant: number) => new URL(`${base}?variant=${variant}`);
  const offer = (variant: number, price: string) => ({
    '@type': 'Offer',
    price,
    priceCurrency: 'USD',
    url: `${base}?variant=${variant}`,
  });
  const variant = (id: number, color: string, price: string) => ({
    '@type': 'Product',
    '@id': `/products/crew?variant=${id}#variant`,
    name: `Crew - ${color} / M`,
    image: `/${color.toLowerCase()}.jpg`,
    offers: offer(id, price),
  });
  const jsonLd = (node: object, head = '') =>
    page(
      `<script type="application/ld+json">${JSON.stringify(node)}</script>${head}`,
    );
  const group = (variants: object[]) =>
    jsonLd(
      { '@type': 'ProductGroup', name: 'Crew', hasVariant: variants },
      '<meta property="og:price:amount" content="120.00"><meta property="og:image" content="/black.jpg">',
    );
  const GROUP = group([
    variant(1, 'Black', '120.00'),
    variant(2, 'Navy', '80.00'),
  ]);
  const NAVY = {
    name: 'Crew',
    price: { amount: '80.00', currency: 'USD' },
    colors: ['blue'],
    images: ['https://shop.example/navy.jpg', 'https://shop.example/black.jpg'],
  };
  const OFFERS = jsonLd({
    '@type': 'Product',
    name: 'Crew',
    image: '/black.jpg',
    offers: [
      { ...offer(1, '120.00'), name: 'Black / M' },
      { ...offer(2, '80.00'), name: 'Navy / M' },
    ],
  });

  it('reads the named variant of a ProductGroup', () => {
    expect(extractProduct(GROUP, url(2))).toMatchObject(NAVY);
  });

  it('reads it when only the link asked for names it', () => {
    expect(extractProduct(GROUP, new URL(base), url(2))).toMatchObject(NAVY);
  });

  it('reads the named offer of one Product', () => {
    expect(extractProduct(OFFERS, url(2))).toMatchObject({
      name: 'Crew',
      price: { amount: '80.00', currency: 'USD' },
      colors: ['blue'],
    });
  });

  it("prefers the variant's colour and knows it by its sku", () => {
    const html = group([
      variant(1, 'Black', '120.00'),
      { sku: '2', color: 'Olive', offers: { price: '80.00' } },
    ]);
    expect(extractProduct(html, url(2))).toMatchObject({
      price: { amount: '80.00' },
      colors: ['green'],
    });
  });

  it("takes no colour from the product's own name in the variant's", () => {
    const named = (id: number, size: string) => ({
      ...variant(id, 'Black', '120.00'),
      name: `Red Wing Boot - ${size}`,
    });
    const html = jsonLd({
      '@type': 'ProductGroup',
      name: 'Red Wing Boot',
      color: 'Brown',
      hasVariant: [named(1, '9')],
    });
    expect(extractProduct(html, url(1)).colors).toEqual(['brown']);
  });

  it.each([
    ['no variant', new URL(base)],
    ['one no node names', url(3)],
  ])('reads the product as before with %s', (_, asked) => {
    for (const html of [GROUP, OFFERS]) {
      expect(extractProduct(html, asked)).toMatchObject({
        price: { amount: '120.00' },
        colors: [],
      });
    }
  });

  it("does not match a fragment-only @id by the page's own query", () => {
    const html = group([
      { '@id': '#black', offers: { price: '120.00' } },
      variant(2, 'Navy', '80.00'),
    ]);
    expect(extractProduct(html, url(2))).toMatchObject(NAVY);
  });

  // A matched variant without a price of its own.
  const unpriced = (offers: object | object[]) =>
    jsonLd({
      '@type': 'ProductGroup',
      name: 'Crew',
      hasVariant: [{ url: `${base}?variant=1` }, { url: `${base}?variant=2` }],
      offers,
    });

  it.each([
    [
      "the group's offer for it",
      [offer(1, '120.00'), offer(2, '80.00')],
      '80.00',
    ],
    ["the group's price for all", { lowPrice: '90.00' }, '90.00'],
    ["no other variant's price", [offer(1, '120.00')], undefined],
  ])('gives an unpriced variant %s', (_, offers, amount) => {
    expect(extractProduct(unpriced(offers), url(2)).price?.amount).toBe(amount);
  });

  it('finds one among thousands of hostile variants', () => {
    const junk = [null, 7, 'x', { url: 'http://[', offers: [null, []] }];
    const html = group([
      ...Array.from({ length: 2000 }, (_, i) => junk[i % junk.length]),
      ...Array.from({ length: 2000 }, (_, i) =>
        variant(i + 10, 'Black', '120.00'),
      ),
      variant(2, 'Navy', '80.00'),
    ] as object[]);
    const product = extractProduct(html, url(2));
    expect(product.price?.amount).toBe('80.00');
    expect(product.images).toEqual(NAVY.images);
  });
});

// A sale: the listed price is what it costs now, `regular` what it was.
describe('extractProduct on a sale', () => {
  const url = new URL('https://shop.test/p/tee');
  const jsonLd = (offers: object) =>
    page(
      `<script type="application/ld+json">${JSON.stringify({ '@type': 'Product', name: 'Tee', offers })}</script>`,
    );
  const tags = (properties: Record<string, string>) =>
    page(
      Object.entries(properties)
        .map(([key, value]) => `<meta property="${key}" content="${value}">`)
        .join(''),
    );
  const spec = (price: number, priceType?: string, rest: object = {}) => ({
    price,
    ...(priceType && { priceType }),
    ...rest,
  });
  const usd = (amount: string, regular: string | null = null) => ({
    amount,
    currency: 'USD',
    regular,
  });
  const OG = {
    'product:price:amount': '80.00',
    'product:price:currency': 'USD',
  };

  it.each([
    [
      "Meta's sale tags",
      tags({ ...OG, 'product:sale_price:amount': '40.00' }),
      usd('40.00', '80.00'),
    ],
    [
      'an original price tag',
      tags({ ...OG, 'product:original_price:amount': '100' }),
      usd('80.00', '100.00'),
    ],
    [
      'a sale price equal to the price',
      tags({ ...OG, 'product:sale_price:amount': '80.00' }),
      usd('80.00'),
    ],
    [
      'a sale price above the price',
      tags({ ...OG, 'product:sale_price:amount': '90' }),
      usd('80.00'),
    ],
    [
      'an original price below the price',
      tags({ ...OG, 'product:original_price:amount': '40' }),
      usd('80.00'),
    ],
    [
      'a sale price in another currency',
      tags({
        ...OG,
        'product:sale_price:amount': '40',
        'product:sale_price:currency': 'EUR',
      }),
      { amount: '40.00', currency: 'EUR', regular: null },
    ],
    [
      'a list price specification before the current one',
      jsonLd({
        priceCurrency: 'USD',
        priceSpecification: [
          spec(80, 'https://schema.org/ListPrice'),
          spec(40),
        ],
      }),
      usd('40.00', '80.00'),
    ],
    [
      "a strikethrough price beside the offer's own",
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: spec(80, 'https://schema.org/StrikethroughPrice'),
      }),
      usd('40.00', '80.00'),
    ],
    [
      'a bare SRP in any case',
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: spec(80, 'srp'),
      }),
      usd('40.00', '80.00'),
    ],
    [
      'a list price that is the only price',
      jsonLd({
        priceCurrency: 'USD',
        priceSpecification: spec(80, 'ListPrice'),
      }),
      usd('80.00'),
    ],
    [
      'an equal list price',
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: spec(40, 'ListPrice'),
      }),
      usd('40.00'),
    ],
    [
      'a list price below the listed one',
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: spec(30, 'ListPrice'),
      }),
      usd('40.00'),
    ],
    [
      'a list price in another currency',
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: spec(80, 'ListPrice', { priceCurrency: 'EUR' }),
      }),
      usd('40.00'),
    ],
    [
      'member and unit prices beside the price',
      jsonLd({
        priceCurrency: 'USD',
        priceSpecification: [
          spec(30, undefined, { validForMemberTier: { name: 'Gold' } }),
          spec(5, undefined, { referenceQuantity: { value: 1 } }),
          spec(90, 'ListPrice', { validForMemberTier: { name: 'Gold' } }),
          spec(40),
        ],
      }),
      usd('40.00'),
    ],
    [
      'a member price that is the only one',
      jsonLd({
        priceCurrency: 'USD',
        priceSpecification: spec(30, undefined, {
          validForMemberTier: { name: 'Gold' },
        }),
      }),
      usd('30.00'),
    ],
    [
      'a member list price that is the only one',
      jsonLd({
        priceCurrency: 'USD',
        priceSpecification: spec(30, 'ListPrice', {
          validForMemberTier: { name: 'Gold' },
        }),
      }),
      usd('30.00'),
    ],
    [
      "an AggregateOffer's range",
      jsonLd({
        '@type': 'AggregateOffer',
        lowPrice: 40,
        highPrice: 80,
        priceCurrency: 'USD',
      }),
      usd('40.00'),
    ],
    [
      'hostile specifications',
      jsonLd({
        price: 40,
        priceCurrency: 'USD',
        priceSpecification: [
          null,
          7,
          'x',
          [],
          { priceType: { a: 1 }, price: {} },
          spec(0, 'ListPrice'),
          spec(80, 'ListPrice'),
        ],
      }),
      usd('40.00', '80.00'),
    ],
  ])('reads %s', (_, html, price) => {
    expect(extractProduct(html, url).price).toEqual(price);
  });

  it("keeps each variant's regular price with its own price", () => {
    const offer = (variant: number, price: number, was?: number) => ({
      url: `${url.href}?variant=${variant}`,
      price,
      priceCurrency: 'USD',
      ...(was && { priceSpecification: spec(was, 'ListPrice') }),
    });
    const html = jsonLd([offer(1, 120, 150), offer(2, 40, 80), offer(3, 90)]);
    const read = (variant: number) =>
      extractProduct(html, new URL(`${url.href}?variant=${variant}`)).price;
    expect(read(2)).toEqual(usd('40.00', '80.00'));
    expect(read(3)).toEqual(usd('90.00'));
  });
});

// Every shape a page writes an amount in that parsePrice takes.
const ACCEPTED_PRICES: [string | number, string][] = [
  [48, '48.00'],
  [48.5, '48.50'],
  ['48.00', '48.00'],
  ['$1,299.00', '1299.00'],
  ['29,99', '29.99'],
  ['1,299', '1299.00'],
  ['USD 120', '120.00'],
  ['049.5', '49.50'],
  ['49.0000', '49.00'],
  ['49.990', '49.99'],
  ['1.290', '1.29'],
  ['19.9999', '20.00'],
  [49.989999999999995, '49.99'],
  [0.1 + 0.2, '0.30'],
  ['0.01', '0.01'],
  // #693: what numeric(10, 2) holds once rounded to cents.
  ['99999999.99', '99999999.99'],
  ['99999999.9900', '99999999.99'],
];

describe('parsePrice', () => {
  it.each(ACCEPTED_PRICES)('reads %j as %s', (value, expected) => {
    expect(parsePrice(value)).toBe(expected);
  });

  it.each(ACCEPTED_PRICES)(
    'gives the garment form an amount it saves, from %j',
    (value) => {
      const amount = parsePrice(value);
      expect(amount).not.toBeNull();
      const { values } = importedForm(
        {
          kind: 'page',
          product: {
            ...NOTHING,
            source: 'json-ld',
            confidence: 'product',
            category: 'tops',
            price: { amount: amount!, currency: 'USD', regular: null },
          },
          photo: undefined,
          choices: [],
        },
        'https://shop.test/p/1',
      );
      const read = readGarmentForm(formPost(values), { owner: true });
      expect(read).toMatchObject({ ok: true });
    },
  );

  it.each([0, '0.00', '', 'free', '1.299,00', -5, '1e9', null, undefined])(
    'refuses %j',
    (value) => {
      expect(parsePrice(value)).toBeNull();
    },
  );

  // Three digits after one separator may be thousands: no price is invented.
  it.each(['1.299', 1.299, '49.999', '0.005'])(
    'refuses the ambiguous %j',
    (value) => {
      expect(parsePrice(value)).toBeNull();
    },
  );

  it.each([
    '123456789',
    123456789,
    '100000000',
    '99999999.9950',
    '99999999.9999',
    '0.0040',
    '0.0001',
  ])('refuses %j, which the column would refuse or store as 0.00', (value) => {
    expect(parsePrice(value)).toBeNull();
  });
});
