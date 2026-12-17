import { beforeAll, describe, expect, it, vi } from 'vitest';


// Boots the real page markup + ledger.js in jsdom with a phone-sized matchMedia,
// using invented in-memory holdings only (no Dropbox sign-in, no network).
// Loaded through Vite so the test needs no Node type declarations.
const PAGE_HTML = Object.values(import.meta.glob<string>('../index.html', { query: '?raw', import: 'default', eager: true }))[0];

const ITEMS = [
  { name: 'Blue partyhat', id: 1042, priceNow: 2_150_000_000, lots: [{ id: 'f1', qty: 1, priceAtAdd: 1_900_000_000, dateAdded: '2026-08-01T00:00:00Z' }] },
  { name: 'Christmas cracker', id: 962, priceNow: 1_480_000_000, lots: [{ id: 'f2', qty: 2, priceAtAdd: 1_520_000_000, dateAdded: '2026-10-01T00:00:00Z' }] },
  { name: 'Santa hat', id: 1050, priceNow: 96_000_000, lots: [{ id: 'f3', qty: 3, priceAtAdd: 80_000_000, dateAdded: '2026-10-15T00:00:00Z' }, { id: 'f4', qty: 1, priceAtAdd: 90_000_000, dateAdded: '2026-11-20T00:00:00Z' }] },
  { name: 'Red halloween mask', id: 1057, priceNow: 41_500_000, lots: [{ id: 'f5', qty: 5, priceAtAdd: 44_000_000, dateAdded: '2026-11-01T00:00:00Z' }] },
];

const $ = <T extends HTMLElement = HTMLElement>(sel: string) => document.querySelector(sel) as unknown as T;
const order = () => [...document.querySelectorAll<HTMLElement>('tr.item-row')].map((tr) => tr.dataset.item!);
const metricHead = () => document.querySelectorAll<HTMLTableCellElement>('#itemsHead th')[1];
const itemHead = () => document.querySelectorAll<HTMLTableCellElement>('#itemsHead th')[0];
const tick = () => new Promise((r) => setTimeout(r, 0));

async function chooseMetric(label: string) {
  $('#metricBtn').click();
  const opt = [...document.querySelectorAll<HTMLButtonElement>('#metricMenu [role=menuitemradio]')].find((b) => b.textContent!.trim() === label);
  expect(opt, `menu option ${label}`).toBeTruthy();
  opt!.click();
  await tick();
}

beforeAll(async () => {
  document.documentElement.innerHTML = PAGE_HTML.replace(/<script[\s\S]*?<\/script>/g, '');
  window.matchMedia = ((q: string) => ({
    matches: /max-width:\s*(640|760)px/.test(q), media: q,
    addEventListener() {}, removeEventListener() {}, addListener() {}, removeListener() {},
    onchange: null, dispatchEvent: () => false,
  })) as unknown as typeof window.matchMedia;
  vi.stubGlobal('fetch', vi.fn(async () => new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } })));
  localStorage.setItem('rs3pt-ledger-cache', JSON.stringify({ app: 'rs3pt', version: 1, items: ITEMS }));
  // @ts-expect-error ledger.js is plain JavaScript without type declarations.
  await import('../src/ledger.js');
  await new Promise((r) => setTimeout(r, 50));
});

describe('mobile column switcher + sorting', () => {
  it('renders the phone table (Item + second column)', () => {
    expect($('table.ledger').classList.contains('is-mobile')).toBe(true);
    expect(document.querySelectorAll('#itemsHead th')).toHaveLength(2);
    expect(order()).toHaveLength(4);
  });

  const choices = ['Qty', 'Entry Price', 'Guide Price', 'Live Price', 'Live Instant Buy', 'Live Instant Sell', 'Cost Basis', '24h Price Change', '7d Price Change', '30-day Price Trend', 'Portfolio Allocation (%)', 'Value', 'Gain / Loss'];
  for (const label of choices) {
    it(`switching to ${label} keeps its header visible and sortable`, async () => {
      await chooseMetric(label);
      const th = metricHead();
      // Long menu names get a compact header on phones so the table never scrolls sideways.
      const compact: Record<string, string> = { '24h Price Change': '24h', '7d Price Change': '7d', '30-day Price Trend': '30d', 'Live Instant Buy': 'Instant Buy', 'Live Instant Sell': 'Instant Sell', 'Portfolio Allocation (%)': 'Allocation' };
      expect(th.textContent!.trim()).toBe(compact[label] ?? label);
      // col-extra headers are display:none at ≤760px, which made them untappable on phones.
      expect(th.classList.contains('col-extra')).toBe(false);
      expect(th.classList.contains('col-keep')).toBe(true);
      expect($('#metricMenu').hidden).toBe(true);

      const btn = th.querySelector<HTMLButtonElement>('button.th-sort')!;
      btn.click();
      await tick();
      const first = metricHead().getAttribute('aria-sort');
      expect(['ascending', 'descending']).toContain(first);
      expect(metricHead().querySelector('button.th-sort')!.classList.contains('active')).toBe(true);
      const orderA = order();

      metricHead().querySelector<HTMLButtonElement>('button.th-sort')!.click();
      await tick();
      const second = metricHead().getAttribute('aria-sort');
      expect(second).toBe(first === 'ascending' ? 'descending' : 'ascending');
      // Switching direction reverses the rows (ties broken by name keep their relative order).
      const orderB = order();
      if (label === 'Qty') {
        expect(orderA).not.toEqual(orderB);
      }
      expect(metricHead().classList.contains('col-extra')).toBe(false);
    });
  }

  it('sorts Qty ascending and descending correctly', async () => {
    await chooseMetric('Qty');
    // First tap on a numeric column sorts descending.
    if (metricHead().getAttribute('aria-sort') !== 'descending') {
      if (metricHead().getAttribute('aria-sort') === 'ascending') metricHead().querySelector<HTMLButtonElement>('button')!.click();
      else metricHead().querySelector<HTMLButtonElement>('button')!.click();
      await tick();
    }
    expect(metricHead().getAttribute('aria-sort')).toBe('descending');
    const qty = () => [...document.querySelectorAll('tr.item-row')].map((tr) => Number(tr.children[1].textContent!.trim()));
    expect(qty()).toEqual([5, 4, 2, 1]);
    metricHead().querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(metricHead().getAttribute('aria-sort')).toBe('ascending');
    expect(qty()).toEqual([1, 2, 4, 5]);
  });

  it('still lets the Item column sort by name on mobile', async () => {
    itemHead().querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(itemHead().getAttribute('aria-sort')).toBe('ascending');
    expect(order()).toEqual([...order()].sort((a, b) => a.localeCompare(b)));
    itemHead().querySelector<HTMLButtonElement>('button')!.click();
    await tick();
    expect(itemHead().getAttribute('aria-sort')).toBe('descending');
    expect(order()).toEqual([...order()].sort((a, b) => b.localeCompare(a)));
  });
});
