import { beforeAll, describe, expect, it, vi } from 'vitest';

// Boots the real page in jsdom with invented holdings and invented price history (no network, no Dropbox).
const PAGE_HTML = Object.values(import.meta.glob<string>('../index.html', { query: '?raw', import: 'default', eager: true }))[0];
const DAY = 86_400_000;
const HOUR = 3_600_000;

// Each item: current price, price ~24h ago, price ~7d ago, price ~30d ago.
// "Big GP" gains +100M (+5%); "Big pct" gains +10M (+50%). GP order and % order disagree on purpose.
const SPEC: Record<string, { now: number; d1: number; d7: number; d30: number; qty: number }> = {
  'Big GP': { now: 2_100_000_000, d1: 2_000_000_000, d7: 2_000_000_000, d30: 2_000_000_000, qty: 1 },
  'Big pct': { now: 30_000_000, d1: 20_000_000, d7: 20_000_000, d30: 20_000_000, qty: 3 },
  'Small loss': { now: 480_000_000, d1: 500_000_000, d7: 500_000_000, d30: 500_000_000, qty: 2 },
};
const ITEMS = Object.entries(SPEC).map(([name, s], i) => ({
  name, priceNow: s.now, lots: [{ id: `l${i}`, qty: s.qty, priceAtAdd: s.now, dateAdded: '2026-01-01T00:00:00Z' }],
}));

function historyFor(name: string) {
  const s = SPEC[name];
  const now = Date.now();
  return [
    { timestamp: now - 30 * DAY, price: s.d30 },
    { timestamp: now - 7 * DAY, price: s.d7 },
    { timestamp: now - 24 * HOUR, price: s.d1 },
    { timestamp: now - HOUR, price: s.now },
  ];
}

const order = () => [...document.querySelectorAll<HTMLElement>('tr.item-row')].map((tr) => tr.dataset.item!);
const tick = (ms = 0) => new Promise((r) => setTimeout(r, ms));

async function sortByDesktopHeader(label: string, dir: 'descending' | 'ascending') {
  for (let i = 0; i < 3; i++) {
    const th = [...document.querySelectorAll<HTMLTableCellElement>('#itemsHead th')].find((h) => h.textContent!.trim() === label)!;
    if (th.getAttribute('aria-sort') === dir) return;
    th.querySelector<HTMLButtonElement>('button')!.click();
    await tick();
  }
  throw new Error(`could not sort ${label} ${dir}`);
}

beforeAll(async () => {
  document.documentElement.innerHTML = PAGE_HTML.replace(/<script[\s\S]*?<\/script>/g, '');
  // Desktop layout so every column header is available.
  window.matchMedia = ((q: string) => ({
    matches: false, media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    onchange: null, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.includes('/last90d') || url.includes('/all')) {
      const name = decodeURIComponent(url.split('name=')[1] || '');
      const body = SPEC[name] ? { [name]: historyFor(name) } : {};
      return new Response(JSON.stringify(body), { status: 200, headers: { 'Content-Type': 'application/json' } });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  }));
  localStorage.setItem('rs3pt-ledger-cache', JSON.stringify({ app: 'rs3pt', version: 1, items: ITEMS }));
  // @ts-expect-error ledger.js is plain JavaScript without type declarations.
  await import('../src/ledger.js');
  await tick(200);
});

describe('change columns sort by GP amount, not percentage', () => {
  it('history loaded and cells show GP amount plus percentage', () => {
    const row = [...document.querySelectorAll('tr.item-row')].find((tr) => (tr as HTMLElement).dataset.item === 'Big pct')!;
    expect(row.textContent).toMatch(/\+10\.00M/);
    expect(row.textContent).toMatch(/\+50\.0%/);
  });

  for (const label of ['24h', '7d']) {
    it(`${label}: descending puts +100M (+5%) above +10M (+50%)`, async () => {
      await sortByDesktopHeader(label, 'descending');
      expect(order()).toEqual(['Big GP', 'Big pct', 'Small loss']);
    });
    it(`${label}: ascending puts the biggest GP loss first`, async () => {
      await sortByDesktopHeader(label, 'ascending');
      expect(order()).toEqual(['Small loss', 'Big pct', 'Big GP']);
    });
  }

  it('30d trend sorts by the 30-day GP change', async () => {
    await sortByDesktopHeader('30d', 'descending');
    expect(order()).toEqual(['Big GP', 'Big pct', 'Small loss']);
  });

});
