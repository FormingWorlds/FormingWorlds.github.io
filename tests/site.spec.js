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

test('glyphs decode immediately in both themes and after switching with delayed images', async ({ page }) => {
  const pngGlyphRequests = [];
  await page.route('**/assets/img/brand/glyph_phase_*.png', (route) => {
    pngGlyphRequests.push(route.request().url());
    return route.continue();
  });

  // Delay WebP glyph responses to prove both theme variants load upfront.
  await page.route('**/assets/img/brand/glyph_phase_*.webp', async (route) => {
    await new Promise((r) => setTimeout(r, 900));
    return route.continue();
  });

  await page.emulateMedia({ colorScheme: 'light' });
  await page.goto('/', { waitUntil: 'load' });
  await page.waitForTimeout(100);

  const checkVisibleGlyphs = async () =>
    page.evaluate(() => {
      const header = document.querySelector('.nav-logo picture:not([style*="display: none"]) img');
      const imgs = [...document.querySelectorAll('.nav-logo img, .foot-lockup img')].filter((el) => {
        const pic = el.closest('picture') || el;
        return getComputedStyle(pic).display !== 'none';
      });
      return {
        hasHeader: !!header,
        items: imgs.map((el) => {
          const r = el.getBoundingClientRect();
          return {
            src: el.currentSrc,
            nw: el.naturalWidth,
            nh: el.naturalHeight,
            rw: r.width,
            rh: r.height,
          };
        }),
      };
    });

  // Initial light theme: visible header and footer glyphs are decoded.
  const lightInitial = await checkVisibleGlyphs();
  expect(lightInitial.items.length).toBe(2);
  for (const item of lightInitial.items) {
    expect(item.nw).toBeGreaterThan(0);
    expect(item.src).toContain('.webp');
  }
  const hdr = lightInitial.items[0];
  expect(Math.abs(hdr.rw / hdr.rh - 950 / 998)).toBeLessThan(0.01);

  // Switch to dark and check within 100 ms: no blank image despite 900 ms delay.
  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  const afterDark = await checkVisibleGlyphs();
  expect(afterDark.items.length).toBe(2);
  for (const item of afterDark.items) {
    expect(item.nw).toBeGreaterThan(0);
    expect(item.src).toContain('glyph_phase_dark');
  }

  // Switch back to light and check within 100 ms.
  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  const afterLight = await checkVisibleGlyphs();
  expect(afterLight.items.length).toBe(2);
  for (const item of afterLight.items) {
    expect(item.nw).toBeGreaterThan(0);
    expect(item.src).toContain('glyph_phase_light');
  }

  // Check 404 glyph aspect ratio and decoding in both themes.
  await page.goto('/404.html', { waitUntil: 'load' });
  const check404 = async () =>
    page.evaluate(() => {
      const imgs = [...document.querySelectorAll('.error-glyph')].filter((el) => {
        const pic = el.closest('picture') || el;
        return getComputedStyle(pic).display !== 'none';
      });
      return imgs.map((el) => {
        const r = el.getBoundingClientRect();
        return { src: el.currentSrc, nw: el.naturalWidth, rw: r.width, rh: r.height };
      });
    });

  const g404Light = await check404();
  expect(g404Light.length).toBe(1);
  expect(g404Light[0].nw).toBeGreaterThan(0);
  expect(Math.abs(g404Light[0].rw / g404Light[0].rh - 950 / 998)).toBeLessThan(0.01);

  await page.click('.theme-toggle');
  await page.waitForTimeout(100);
  const g404Dark = await check404();
  expect(g404Dark.length).toBe(1);
  expect(g404Dark[0].nw).toBeGreaterThan(0);

  expect(pngGlyphRequests).toEqual([]);
});

test('license tables have no overflow and keep 6 column headers at narrow widths', async ({ page }) => {
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable');

  for (const width of [320, 360, 560, 561]) {
    await page.setViewportSize({ width, height: 900 });
    await page.goto('/license/', { waitUntil: 'load' });

    const layout = await page.evaluate(() => {
      const tables = [...document.querySelectorAll('table.lic-table')].map((t) => {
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
      });
      return {
        sw: document.documentElement.scrollWidth,
        cw: document.documentElement.clientWidth,
        tables,
      };
    });

    expect(layout.sw - layout.cw, `overflow at ${width}px`).toBe(0);
    expect(layout.tables.length).toBe(2);
    for (const t of layout.tables) {
      expect(t.labelsMatch, `data-label mismatch at ${width}px`).toBe(true);
      for (const h of t.headers) expect(h.scope).toBe('col');
    }

    if (width <= 560) {
      const ax = await cdp.send('Accessibility.getFullAXTree');
      const colHeaders = ax.nodes.filter((n) => n.role?.value === 'columnheader' && !n.ignored);
      expect(colHeaders.length, `columnheader count at ${width}px`).toBe(6);
    }
  }
});

test('DOMContentLoaded does not wait for held Cloudflare script and each page has one async script', async ({ page }) => {
  await page.unroute('**/*');
  await page.route('**/*', async (route) => {
    const url = route.request().url();
    if (/googletagmanager\.com|google-analytics\.com/.test(url)) return route.abort();
    if (url.includes('static.cloudflareinsights.com/beacon.min.js')) {
      await new Promise((r) => setTimeout(r, 3000));
      return route.fulfill({ status: 200, contentType: 'application/javascript', body: '' });
    }
    return route.continue();
  });

  const t0 = Date.now();
  await page.goto('/', { waitUntil: 'domcontentloaded', timeout: 5000 });
  const dcl = Date.now() - t0;
  expect(dcl).toBeLessThan(1000);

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

test('robots.txt names a sitemap file that exists in dist', async () => {
  const robots = fs.readFileSync(path.resolve('dist/robots.txt'), 'utf8');
  const match = robots.match(/^Sitemap:\s*https:\/\/[^/]+\/(\S+)/m);
  expect(match).not.toBeNull();
  const sitemapPath = path.resolve('dist', match[1]);
  expect(fs.existsSync(sitemapPath), `${sitemapPath} missing`).toBe(true);
});
