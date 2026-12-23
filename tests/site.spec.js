import { test, expect } from '@playwright/test';
import fs from 'node:fs';
import path from 'node:path';

// Block external analytics requests so tests stay local and deterministic.
test.beforeEach(async ({ page }) => {
  await page.route('**/*', (route) => {
    const url = route.request().url();
    if (/googletagmanager\.com|google-analytics\.com|cloudflareinsights\.com/.test(url)) {
      return route.abort();
    }
    return route.continue();
  });
});

test('glyphs decode and match theme in header, hero, footer, and 404', async ({ page }) => {
  const pngGlyphRequests = [];
  await page.route('**/assets/img/brand/glyph_phase_*.png', (route) => {
    pngGlyphRequests.push(route.request().url());
    return route.continue();
  });
  await page.route('**/assets/img/brand/glyph_phase_*.webp', async (route) => {
    await new Promise((r) => setTimeout(r, 900));
    return route.continue();
  });

  const visibleInfo = async (selector) =>
    page.evaluate((sel) =>
      [...document.querySelectorAll(sel)]
        .filter((el) => getComputedStyle(el.closest('picture') || el).display !== 'none')
        .map((el) => {
          const r = el.getBoundingClientRect();
          return {
            src: el.currentSrc,
            display: getComputedStyle(el).display,
            nw: el.naturalWidth,
            rw: r.width,
            rh: r.height,
          };
        }),
    selector);

  const expectGlyph = (items, expectedVariant, checkRatio = false) => {
    expect(items.length).toBe(1);
    const g = items[0];
    expect(g.display).not.toBe('none');
    expect(g.rw).toBeGreaterThan(0);
    expect(g.rh).toBeGreaterThan(0);
    expect(g.nw).toBeGreaterThan(0);
    expect(g.src).toContain('.webp');
    expect(g.src).toContain(expectedVariant);
    if (checkRatio) expect(Math.abs(g.rw / g.rh - 950 / 998)).toBeLessThan(0.01);
  };

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForTimeout(100);
  expectGlyph(await visibleInfo('.nav-logo img'), 'glyph_phase_light', true);
  expectGlyph(await visibleInfo('.hero-lockup img'), 'glyph_phase_dark');
  expectGlyph(await visibleInfo('.foot-lockup img'), 'glyph_phase_light');

  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  expectGlyph(await visibleInfo('.nav-logo img'), 'glyph_phase_dark', true);
  expectGlyph(await visibleInfo('.hero-lockup img'), 'glyph_phase_dark');
  expectGlyph(await visibleInfo('.foot-lockup img'), 'glyph_phase_dark');

  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  expectGlyph(await visibleInfo('.nav-logo img'), 'glyph_phase_light', true);
  expectGlyph(await visibleInfo('.hero-lockup img'), 'glyph_phase_dark');
  expectGlyph(await visibleInfo('.foot-lockup img'), 'glyph_phase_light');

  await page.goto('/404.html', { waitUntil: 'load' });
  expectGlyph(await visibleInfo('.error-glyph'), 'glyph_phase_light', true);
  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  expectGlyph(await visibleInfo('.error-glyph'), 'glyph_phase_dark', true);

  expect(pngGlyphRequests).toEqual([]);
});

test('license tables have no overflow, 3 column headers each, and clean cell names', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable');
  const expected = [
    ['License', 'Type', 'Examples'],
    ['Asset', 'License', 'What it means'],
  ];

  for (const width of [320, 360, 560, 561]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/license/', { waitUntil: 'load' });

    const layout = await page.evaluate(() => ({
      sw: document.documentElement.scrollWidth,
      cw: document.documentElement.clientWidth,
      tables: [...document.querySelectorAll('table.lic-table')].map((t) => {
        const headers = [...t.querySelectorAll('thead th')].map((th) => ({
          text: th.textContent.trim(),
          scope: th.getAttribute('scope'),
        }));
        const labelsMatch = [...t.querySelectorAll('tbody tr')].every((tr) =>
          [...tr.querySelectorAll('td')].every(
            (td, idx) => td.getAttribute('data-label') === headers[idx]?.text
          )
        );
        return { headers, labelsMatch };
      }),
    }));

    expect(layout.sw - layout.cw, `overflow at ${width}px`).toBe(0);
    expect(layout.tables.length).toBe(2);
    layout.tables.forEach((t, i) => {
      expect(t.labelsMatch, `data-label mismatch at ${width}px`).toBe(true);
      expect(t.headers.map((h) => h.text)).toEqual(expected[i]);
      t.headers.forEach((h) => expect(h.scope).toBe('col'));
    });

    if (width <= 560) {
      const { nodes } = await cdp.send('Accessibility.getFullAXTree');
      const byId = new Map(nodes.map((n) => [n.nodeId, n]));
      const tables = nodes.filter((n) => n.role?.value === 'table' && !n.ignored);
      expect(tables.length, `table count at ${width}px`).toBe(2);
      const subtree = (root) => {
        const out = [];
        const queue = [root];
        while (queue.length) {
          const cur = queue.shift();
          out.push(cur);
          for (const cid of cur.childIds || []) {
            if (byId.has(cid)) queue.push(byId.get(cid));
          }
        }
        return out;
      };
      tables.forEach((tbl, i) => {
        const sub = subtree(tbl);
        const cols = sub
          .filter((n) => n.role?.value === 'columnheader' && !n.ignored)
          .map((n) => (n.name?.value || '').toUpperCase());
        expect(cols, `table ${i} headers at ${width}px`).toEqual(expected[i].map((s) => s.toUpperCase()));
      });
      const firstCell = subtree(tables[0]).find((n) => n.role?.value === 'cell' && !n.ignored);
      expect(firstCell?.name?.value, `first body cell at ${width}px`).toBe('Apache 2.0');
    }
  }
});

test('DOMContentLoaded fires while Cloudflare script is held and each page has one async script', async ({ page }) => {
  await page.unroute('**/*');
  let markArrived;
  let releaseBeacon;
  let released = false;
  const beaconArrived = new Promise((r) => { markArrived = r; });
  const beaconHold = new Promise((r) => { releaseBeacon = () => { released = true; r(); }; });

  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (/googletagmanager\.com|google-analytics\.com/.test(url)) return route.abort();
    if (url.includes('static.cloudflareinsights.com/beacon.min.js')) {
      markArrived();
      await beaconHold;
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    }
    return route.continue();
  });

  await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 5000 });
  await beaconArrived;
  expect(released).toBe(false);
  releaseBeacon();

  const routes = ['/', '/modules/', '/demos/', '/validation/', '/publications/', '/license/', '/people/', '/404.html'];
  for (const r of routes) {
    await page.goto(r, { waitUntil: 'domcontentloaded', timeout: 5000 });
    const scripts = await page.evaluate(() =>
      [...document.querySelectorAll('script[src*="static.cloudflareinsights.com/beacon.min.js"]')].map((s) => ({
        async: s.hasAttribute('async'),
        type: s.getAttribute('type'),
        token: JSON.parse(s.getAttribute('data-cf-beacon') || '{}').token,
      }))
    );
    expect(scripts.length, `script count on ${r}`).toBe(1);
    expect(scripts[0].async, `async missing on ${r}`).toBe(true);
    expect(scripts[0].type, `type module missing on ${r}`).toBe('module');
    expect(scripts[0].token, `token missing on ${r}`).toBe('190f9c6686104e63976f71fd72d84ce2');
  }
});

test('robots.txt names an XML sitemap on proteus-framework.org that exists in dist', async () => {
  const robots = fs.readFileSync(path.resolve('dist/robots.txt'), 'utf8');
  const match = robots.match(/^Sitemap:\s*(https:\/\/[^/\s]+)\/(\S+)/m);
  expect(match).not.toBeNull();
  expect(match[1]).toBe('https://proteus-framework.org');
  const sitemapPath = path.resolve('dist', match[2]);
  expect(fs.existsSync(sitemapPath), `${sitemapPath} missing`).toBe(true);
  expect(fs.readFileSync(sitemapPath, 'utf8').trimStart().startsWith('<?xml')).toBe(true);
});

test('publications and validation interactive links meet 24px target height', async ({ page }) => {
  await page.setViewportSize({ width: 360, height: 740 });
  await page.goto('/publications/', { waitUntil: 'load' });
  const pubLinks = await page.evaluate(() =>
    [...document.querySelectorAll('.pub-links a')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    })
  );
  const pubAbstracts = await page.evaluate(() =>
    [...document.querySelectorAll('.pub-abstract summary')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    })
  );
  expect(pubLinks.length).toBeGreaterThan(15);
  expect(pubAbstracts.length).toBeGreaterThan(10);
  expect(pubLinks.filter((x) => x.w < 24 || x.h < 24)).toEqual([]);
  expect(pubAbstracts.filter((x) => x.w < 24 || x.h < 24)).toEqual([]);

  await page.goto('/validation/', { waitUntil: 'load' });
  const valLinks = await page.evaluate(() =>
    [...document.querySelectorAll('.coverage-table td a')].map((el) => {
      const r = el.getBoundingClientRect();
      return { w: r.width, h: r.height };
    })
  );
  expect(valLinks.length).toBeGreaterThan(20);
  expect(valLinks.filter((x) => x.w < 24 || x.h < 24)).toEqual([]);
});

test('pages have main landmark, accessible lockups, contentinfo h2 headings, and underlined lede links', async ({ page }) => {
  for (const route of ['/', '/people/', '/publications/', '/validation/', '/404.html']) {
    await page.goto(route, { waitUntil: 'load' });
    await expect(page.getByRole('main')).toHaveCount(1);
    const footer = page.getByRole('contentinfo');
    await expect(footer.getByRole('heading', { level: 2 })).toHaveCount(3);
    const footLockup = footer.locator('.foot-lockup');
    await expect(footLockup).toHaveAccessibleName('PROTEUS framework');
    await expect(footLockup.getByRole('img')).toHaveCount(0);
  }
  await page.goto('/', { waitUntil: 'load' });
  const heroLockup = page.locator('.hero-lockup');
  await expect(heroLockup).toHaveAccessibleName('PROTEUS framework');
  await expect(heroLockup.getByRole('img')).toHaveCount(0);

  await page.goto('/people/', { waitUntil: 'load' });
  const ledeDeco = await page.locator('.page-hero .lede a').first().evaluate((el) => getComputedStyle(el).textDecorationLine);
  expect(ledeDeco).toContain('underline');
});
