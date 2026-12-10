/**
 * The synced ledger document and the edits that can be made to it.
 *
 * Edits are kept as operations (not whole documents) so that when Dropbox reports a
 * conflict we can pull the newer file and re-apply just this edit on top of it,
 * instead of overwriting another device's changes.
 *
 * Items are keyed by name (case-insensitive), like the original single-file app.
 */

export interface Lot {
  id: string;
  qty: number;
  priceAtAdd: number;
  dateAdded: string;
}

export interface LedgerItem {
  /** Grand Exchange item id, when known (used for the icon). */
  id?: number | string | null;
  name: string;
  /** Last known GE price when this item was saved. Live prices are refreshed per device. */
  priceNow?: number;
  lots: Lot[];
}

export interface LedgerDocument {
  app: 'rs3pt';
  version: 1;
  items: LedgerItem[];
}

export type LedgerOp =
  | { type: 'addLot'; name: string; id?: number | string | null; priceNow?: number; lot: Lot }
  | { type: 'setLots'; name: string; lots: Lot[] }
  | { type: 'removeItem'; name: string }
  | { type: 'importItems'; items: LedgerItem[] };

export function emptyDocument(): LedgerDocument {
  return { app: 'rs3pt', version: 1, items: [] };
}

const key = (name: string) => name.trim().toLowerCase();

function num(value: unknown): number {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function randomId() {
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}

export function normalizeLot(raw: unknown, fallbackDate?: string): Lot | null {
  if (!raw || typeof raw !== 'object') return null;
  const lot = raw as Record<string, unknown>;
  // Accept both the stored shape ({qty}) and the Export JSON shape ({quantity}).
  const qty = Math.max(1, Math.round(num(lot.qty ?? lot.quantity)) || 1);
  const priceAtAdd = Math.max(0, Math.round(num(lot.priceAtAdd)));
  const dateAdded =
    typeof lot.dateAdded === 'string' && lot.dateAdded ? lot.dateAdded : fallbackDate || new Date().toISOString();
  return { id: typeof lot.id === 'string' && lot.id ? lot.id : randomId(), qty, priceAtAdd, dateAdded };
}

/** Accepts the app's own items, its old flat items ({qty, priceAtAdd}) and its Export JSON rows. */
export function normalizeItem(raw: unknown): LedgerItem | null {
  if (!raw || typeof raw !== 'object') return null;
  const item = raw as Record<string, unknown>;
  if (typeof item.name !== 'string' || !item.name.trim()) return null;
  const fallbackDate = typeof item.dateAdded === 'string' ? item.dateAdded : undefined;
  let lots: Lot[];
  if (Array.isArray(item.lots) && item.lots.length) {
    lots = item.lots.map((lot) => normalizeLot(lot, fallbackDate)).filter((lot): lot is Lot => lot !== null);
  } else {
    const flat = normalizeLot({ qty: item.qty ?? item.quantity, priceAtAdd: item.priceAtAdd, dateAdded: item.dateAdded });
    lots = flat ? [flat] : [];
  }
  if (!lots.length) return null;
  const out: LedgerItem = { name: item.name.trim(), lots };
  if (item.id !== undefined && item.id !== null && item.id !== '') out.id = item.id as number | string;
  if (num(item.priceNow)) out.priceNow = Math.round(num(item.priceNow));
  return out;
}

/** Normalizes a list of items and merges duplicate names (the old app did the same on load). */
export function normalizeItems(raw: unknown): LedgerItem[] {
  if (!Array.isArray(raw)) return [];
  const byName = new Map<string, LedgerItem>();
  raw.forEach((value) => {
    const item = normalizeItem(value);
    if (!item) return;
    const prev = byName.get(key(item.name));
    if (!prev) {
      byName.set(key(item.name), item);
      return;
    }
    prev.lots.push(...item.lots);
    if (!prev.id && item.id) prev.id = item.id;
    if (item.priceNow) prev.priceNow = item.priceNow;
  });
  return [...byName.values()];
}

export function isLedgerDocument(value: unknown): value is LedgerDocument {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<LedgerDocument>;
  return candidate.app === 'rs3pt' && Array.isArray(candidate.items);
}

const sameLot = (a: Lot, b: Lot) =>
  a.id === b.id || (a.qty === b.qty && a.priceAtAdd === b.priceAtAdd && a.dateAdded === b.dateAdded);

export function applyOp(document: LedgerDocument, op: LedgerOp): LedgerDocument {
  const items = document.items;
  switch (op.type) {
    case 'addLot': {
      const existing = items.find((item) => key(item.name) === key(op.name));
      if (!existing) {
        const item: LedgerItem = { name: op.name, lots: [op.lot] };
        if (op.id !== undefined && op.id !== null) item.id = op.id;
        if (op.priceNow) item.priceNow = op.priceNow;
        return { ...document, items: [...items, item] };
      }
      // Idempotent: re-applying the same add after a conflict never duplicates the buy.
      if (existing.lots.some((lot) => lot.id === op.lot.id)) return document;
      const next: LedgerItem = {
        ...existing,
        id: existing.id ?? op.id ?? undefined,
        priceNow: op.priceNow || existing.priceNow,
        lots: [...existing.lots, op.lot],
      };
      if (next.id === undefined) delete next.id;
      if (!next.priceNow) delete next.priceNow;
      return { ...document, items: items.map((item) => (item === existing ? next : item)) };
    }
    case 'setLots': {
      if (!op.lots.length) return applyOp(document, { type: 'removeItem', name: op.name });
      const existing = items.find((item) => key(item.name) === key(op.name));
      // If another device removed the item meanwhile, this edit brings it back.
      if (!existing) return { ...document, items: [...items, { name: op.name, lots: op.lots }] };
      return { ...document, items: items.map((item) => (item === existing ? { ...item, lots: op.lots } : item)) };
    }
    case 'removeItem':
      return { ...document, items: items.filter((item) => key(item.name) !== key(op.name)) };
    case 'importItems': {
      let next = [...items];
      for (const incoming of op.items) {
        const index = next.findIndex((item) => key(item.name) === key(incoming.name));
        if (index === -1) {
          next = [...next, incoming];
          continue;
        }
        const current = next[index];
        // Merge buys, skipping ones already in the ledger, so importing twice is harmless.
        const newLots = incoming.lots.filter((lot) => !current.lots.some((have) => sameLot(have, lot)));
        const merged: LedgerItem = { ...current, lots: [...current.lots, ...newLots] };
        if (!merged.id && incoming.id) merged.id = incoming.id;
        if (!merged.priceNow && incoming.priceNow) merged.priceNow = incoming.priceNow;
        next[index] = merged;
      }
      return { ...document, items: next };
    }
  }
}

function canonical(document: LedgerDocument) {
  const items = [...document.items]
    .map((item) => ({ name: key(item.name), lots: [...item.lots].map((l) => [l.qty, l.priceAtAdd, l.dateAdded]).sort() }))
    .sort((a, b) => a.name.localeCompare(b.name));
  return JSON.stringify(items);
}

/** Same holdings (ignores cached prices, ids and order). */
export function documentsEqual(a: LedgerDocument, b: LedgerDocument) {
  return canonical(a) === canonical(b);
}

export function opTargetName(op: LedgerOp): string {
  return op.type === 'importItems' ? '*import*' : key(op.name);
}

export function describeOp(op: LedgerOp): string {
  switch (op.type) {
    case 'addLot':
      return `“${op.name}”`;
    case 'setLots':
      return `the changes to “${op.name}”`;
    case 'removeItem':
      return `the removal of “${op.name}”`;
    case 'importItems':
      return 'the import';
  }
}
