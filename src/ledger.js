import { createSyncEngine } from './sync/syncEngine';
import { normalizeItems } from './sync/ledgerOps';
import { newestTradeTime, isStaleTrade } from './liveStale';

// Dropbox is the source of truth for the ledger; this device keeps a read-only cache.
const sync = createSyncEngine();

// Live GE prices are per device (refreshed on open); the synced ledger only stores holdings.
const PRICE_CACHE_KEY = 'rs3pt-prices';
const PREFS_KEY = 'rares-ledger-prefs';
const EXCHANGE_URL = 'https://api.weirdgloop.org/exchange/history/rs/latest?name=';
const HISTORY_URL = 'https://api.weirdgloop.org/exchange/history/rs/last90d?name=';
const HISTORY_ALL_URL = 'https://api.weirdgloop.org/exchange/history/rs/all?name=';
const WIKI_SEARCH_URL = 'https://runescape.wiki/api.php?action=query&list=search&format=json&origin=*&srnamespace=0&srlimit=10&srsearch=';
const ICON_URL = id => `https://secure.runescape.com/m=itemdb_rs/obj_sprite.gif?id=${id}`;
const SVG_NS = 'http://www.w3.org/2000/svg';
const DAY = 86400000;
const HOUR = 3600000;

const ADVANCED_COLUMN_IDS = ['change24h', 'change7d', 'trend30', 'cost', 'allocation'];
const COLUMN_DEFS = [
  { id: 'dateAdded', label: 'Date Added', menu: 'Date Added', numeric: false, sortKey: 'dateAdded', optional: true },
  { id: 'entry', label: 'Entry Price', numeric: true, sortKey: 'entry' },
  { id: 'current', label: 'Current Price', menu: 'Guide Price (GE)', numeric: true, sortKey: 'current' },
  { id: 'live', label: 'Live Price', menu: 'Live Price (GE trades)', numeric: true, sortKey: 'live', optional: true, defaultOn: true },
  { id: 'liveBuy', label: 'Instant Buy', menu: 'Live Instant Buy', numeric: true, sortKey: 'liveBuy', optional: true },
  { id: 'liveSell', label: 'Instant Sell', menu: 'Live Instant Sell', numeric: true, sortKey: 'liveSell', optional: true },
  { id: 'qty', label: 'Qty', numeric: true, sortKey: 'qty' },
  { id: 'change24h', label: '24h', menu: '24h Price Change', numeric: true, sortKey: 'change24h', optional: true, defaultOn: true },
  { id: 'change7d', label: '7d', menu: '7d Price Change', numeric: true, sortKey: 'change7d', optional: true, defaultOn: true },
  { id: 'trend30', label: '30d', menu: '30-day Price Trend', numeric: true, sortKey: 'trend30', optional: true, defaultOn: true },
  { id: 'cost', label: 'Cost Basis', numeric: true, sortKey: 'cost', optional: true, defaultOn: true },
  { id: 'total', label: 'Total Value', numeric: true, sortKey: 'value', emphasis: true },
  { id: 'allocation', label: 'Allocation', menu: 'Portfolio Allocation (%)', numeric: true, sortKey: 'allocation', optional: true, defaultOn: true },
  { id: 'gain', label: 'Gain / Loss', numeric: true, sortKey: 'gain' }
];

const CHANGE_WINDOWS = {
  change24h: [20 * HOUR, 50 * HOUR],
  change7d: [6 * DAY, 9 * DAY],
  trend30: [26 * DAY, 38 * DAY]
};

let portfolio = [];
let prefs = null;
let sortState = { key: 'value', dir: 'desc' };
let selectedItem = null;
let activeSuggestions = [];
let searchTimer = null;
let refreshing = false;
let historyCache = new Map();
let historyGen = 0;
let historyRange = 'all';
let historyName = null;
const HISTORY_RANGES = [
  { id: '24h', label: '24h', ms: 24 * HOUR },
  { id: '7d', label: '7d', ms: 7 * DAY },
  { id: '30d', label: '30d', ms: 30 * DAY },
  { id: '90d', label: '90d', ms: 90 * DAY },
  { id: '1y', label: '1y', ms: 365 * DAY },
  { id: 'all', label: 'All', ms: null }
];
let expanded = new Set();
let renderQueued = false;
let rowMenuAnchor = null;
let rowMenuItem = null;
let rowMenuMode = 'main';
let editName = null;
let lastFocus = null;
let adderOpen = true;

const $ = sel => document.querySelector(sel);
const itemNameInput = $('#itemName');
const itemQtyInput = $('#itemQty');
const addBtn = $('#addBtn');
const addForm = $('#addForm');
const statusMsg = $('#statusMsg');
const suggestionsEl = $('#suggestions');
const picked = $('#picked');
const adderToggle = $('#adderToggle');
const itemsHead = $('#itemsHead');
const itemsBody = $('#itemsBody');
const tableWrap = $('#tableWrap');
const emptyState = $('#emptyState');
const totalValueEl = $('#totalValue');
const totalExactEl = $('#totalExact');
const totalCostEl = $('#totalCost');
const totalGainEl = $('#totalGain');
const totalReturnEl = $('#totalReturn');
const lastUpdatedEl = $('#lastUpdated');
const refreshBtn = $('#refreshBtn');
const exportBtn = $('#exportBtn');
const exportMenu = $('#exportMenu');
const exportWrap = $('#exportWrap');
const columnsBtn = $('#columnsBtn');
const advancedBtn = $('#advancedBtn');
const columnsMenu = $('#columnsMenu');
const columnsWrap = $('#columnsWrap');
const rowMenu = $('#rowMenu');
const editDialog = $('#editDialog');
const editItemName = $('#editItemName');
const editLots = $('#editLots');
const editAverage = $('#editAverage');
const editMarket = $('#editMarket');
const editError = $('#editError');
const historyDialog = $('#historyDialog');
const historyTitle = $('#historyTitle');
const historyBody = $('#historyBody');

function el(tag, cls, text){
  const node = document.createElement(tag);
  if(cls) node.className = cls;
  if(text != null) node.textContent = text;
  return node;
}
function num(n){
  const x = Number(n);
  return Number.isFinite(x) ? x : 0;
}
function formatNumber(n){
  return Math.round(num(n)).toLocaleString('en-US');
}
function abbreviate(n){
  const x = Number(n);
  if(!Number.isFinite(x)) return '—';
  const abs = Math.abs(x);
  const sign = x < 0 ? '-' : '';
  if(abs >= 1e9) return sign + (abs / 1e9).toFixed(2) + 'B';
  if(abs >= 1e6) return sign + (abs / 1e6).toFixed(2) + 'M';
  if(abs >= 1e3) return sign + (abs / 1e3).toFixed(2) + 'K';
  return formatNumber(x);
}
function formatSigned(n){
  if(n > 0) return '+' + abbreviate(n);
  return abbreviate(n);
}
function exactGp(n){ return formatNumber(n) + ' gp'; }
function formatPct(n){
  if(n == null || !Number.isFinite(Number(n))) return '—';
  const rounded = Math.round(Number(n) * 10) / 10;
  if(rounded === 0) return '0.0%';
  return (rounded > 0 ? '+' : '') + rounded.toFixed(1) + '%';
}
function gainClass(n){
  if(!Number.isFinite(n) || n === 0) return 'flat';
  return n > 0 ? 'pos' : 'neg';
}
function formatDate(iso){
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {year:'numeric', month:'short', day:'numeric'});
}
function formatDateShort(iso){
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return '';
  return d.toLocaleDateString('en-US', {month:'short', day:'numeric', year:'2-digit'});
}
function formatPortfolioPrimary(n){
  if(Math.abs(n) >= 1000) return abbreviate(n);
  return exactGp(n);
}
function formatSummaryAmount(n, signed){
  if(Math.abs(n) < 1000){
    if(signed && n > 0) return '+' + exactGp(n);
    return exactGp(n);
  }
  return signed ? formatSigned(n) : abbreviate(n);
}
function percentChange(base, next){
  if(!base) return next === 0 ? 0 : null;
  return ((next - base) / base) * 100;
}
function itemLots(p){ return Array.isArray(p.lots) ? p.lots : []; }
function itemQty(p){ return itemLots(p).reduce((sum, lot) => sum + num(lot.qty), 0); }
function itemCost(p){ return itemLots(p).reduce((sum, lot) => sum + num(lot.qty) * num(lot.priceAtAdd), 0); }
function entryPrice(p){
  const qty = itemQty(p);
  return qty ? itemCost(p) / qty : 0;
}
function earliestIso(p){
  let best = '';
  let bestT = Infinity;
  itemLots(p).forEach(lot => {
    const t = Date.parse(lot.dateAdded);
    if(Number.isFinite(t) && t < bestT){
      bestT = t;
      best = lot.dateAdded;
    }
  });
  return best || p.dateAdded || '';
}
function syncItem(p){
  p.qty = itemQty(p);
  p.priceAtAdd = Math.round(entryPrice(p));
  const earliest = earliestIso(p);
  if(earliest) p.dateAdded = earliest;
}
function lotId(){
  return Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
}
function dateInputValue(iso){
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return '';
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, '0');
  const day = String(d.getDate()).padStart(2, '0');
  return y + '-' + m + '-' + day;
}
function dateFromInput(value, previousIso){
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(value || ''));
  if(!match) return null;
  if(previousIso && dateInputValue(previousIso) === value) return previousIso;
  const y = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const dt = new Date(y, month - 1, day, 12, 0, 0);
  if(dt.getFullYear() !== y || dt.getMonth() !== month - 1 || dt.getDate() !== day) return null;
  return dt.toISOString();
}
/* ---- Live GE prices (RuneScape Wiki real-time API, CORS-enabled) ---- */
const LIVE_URL = 'https://prices.runescape.wiki/api/v2/rs/latest';
const LIVE_TTL = 60000;
const LIVE_CACHE_KEY = 'rs3pt-live-cache';
const BASIS_KEY = 'rs3pt-price-basis';
// Live prices whose newest GE trade is older than this are marked "stale" (the live midpoint is still used).
const LIVE_STALE_DAYS = 7;
const LIVE_STALE_MS = LIVE_STALE_DAYS * 86400000;
let liveData = null;   // { fetchedAt, data: { [id]: {high, highTime, low, lowTime} } }
let liveFetch = null;
try{ const c = JSON.parse(localStorage.getItem(LIVE_CACHE_KEY)); if(c && c.data) liveData = c; }catch(e){}
function useLiveBasis(){ try{ return localStorage.getItem(BASIS_KEY) === 'live'; }catch(e){ return false; } }
function liveFor(p){
  if(!liveData || p.id == null || p.id === '') return null;
  const d = liveData.data[String(p.id)];
  if(!d) return null;
  const high = num(d.high), low = num(d.low);
  const mid = high && low ? Math.round((high + low) / 2) : (high || low);
  return mid ? { high, low, mid, highTime: num(d.highTime) * 1000, lowTime: num(d.lowTime) * 1000 } : null;
}
function livePrice(p){ const l = liveFor(p); return l ? l.mid : null; }
/** Time (ms) of the newer of the last instant buy and last instant sell, or 0 if unknown. */
function liveTradeTime(l){ return l ? newestTradeTime(l.highTime, l.lowTime) : 0; }
function isLiveStale(l, nowMs){ return !!l && isStaleTrade(l.highTime, l.lowTime, LIVE_STALE_MS, nowMs || Date.now()); }
function staleTitle(l){ return 'Last GE trade ' + agoText(liveTradeTime(l)); }
function staleTag(l){
  const tag = el('span', 'stale-tag', 'stale');
  tag.title = staleTitle(l);
  return tag;
}
/** Price used for value / gain / allocation / summary: live midpoint when the toggle is on and a live price exists. */
function valuePrice(p){
  if(useLiveBasis()){ const l = livePrice(p); if(l) return l; }
  return num(p.priceNow);
}
function agoText(ms){
  if(!ms) return '';
  const s = Math.max(0, (Date.now() - ms) / 1000);
  if(s < 90) return 'just now';
  if(s < 5400) return Math.round(s / 60) + 'm ago';
  if(s < 129600) return Math.round(s / 3600) + 'h ago';
  return Math.round(s / 86400) + 'd ago';
}
/** One request for every item, cached for a minute (memory + this device). */
async function fetchLive(force){
  if(!force && liveData && Date.now() - liveData.fetchedAt < LIVE_TTL) return liveData;
  if(liveFetch) return liveFetch;
  liveFetch = (async () => {
    try{
      const res = await fetch(LIVE_URL);
      if(!res.ok) throw new Error('live ' + res.status);
      const body = await res.json();
      const all = body && body.data ? body.data : {};
      // Keep only what the ledger needs so the device cache stays small.
      const data = {};
      portfolio.forEach(p => { if(p.id != null && all[String(p.id)]) data[String(p.id)] = all[String(p.id)]; });
      liveData = { fetchedAt: Date.now(), data, all };
      try{ localStorage.setItem(LIVE_CACHE_KEY, JSON.stringify({ fetchedAt: liveData.fetchedAt, data })); }catch(e){}
    }catch(e){
      // Keep the last known live prices; guide prices still work.
    }finally{
      liveFetch = null;
    }
    scheduleRender();
    return liveData;
  })();
  return liveFetch;
}
function positionValue(p){ return valuePrice(p) * itemQty(p); }
function positionCost(p){ return itemCost(p); }
function positionGain(p){ return positionValue(p) - positionCost(p); }

const PREFS_VERSION = 2;
function defaultColumns(){
  const columns = {};
  COLUMN_DEFS.forEach(col => { columns[col.id] = !col.optional || col.defaultOn === true; });
  return columns;
}
function loadPrefs(){
  let stored = {};
  try{
    stored = JSON.parse(localStorage.getItem(PREFS_KEY)) || {};
  }catch(e){ stored = {}; }
  const columns = defaultColumns();
  if(stored.columns && typeof stored.columns === 'object'){
    COLUMN_DEFS.forEach(col => {
      if(typeof stored.columns[col.id] === 'boolean') columns[col.id] = stored.columns[col.id];
    });
  }
  // Older saves hid 24h, 7d, 30d, cost basis, and allocation. Show them once.
  const migrated = stored.version !== PREFS_VERSION;
  if(migrated){
    COLUMN_DEFS.forEach(col => { if(col.defaultOn) columns[col.id] = true; });
  }
  const validKeys = new Set(['name', ...COLUMN_DEFS.map(col => col.sortKey)]);
  const sortKey = validKeys.has(stored.sortKey) ? stored.sortKey : 'value';
  const sortDir = stored.sortDir === 'asc' || stored.sortDir === 'desc' ? stored.sortDir : 'desc';
  return {
    columns,
    sortKey,
    sortDir,
    lastUpdated: typeof stored.lastUpdated === 'string' ? stored.lastUpdated : null,
    migrated
  };
}
function savePrefs(){
  try{
    localStorage.setItem(PREFS_KEY, JSON.stringify({
      version: PREFS_VERSION,
      columns: prefs.columns,
      sortKey: sortState.key,
      sortDir: sortState.dir,
      lastUpdated: prefs.lastUpdated || null
    }));
  }catch(e){ console.error('Could not save preferences', e); }
}
function readPriceCache(){
  try{ return JSON.parse(localStorage.getItem(PRICE_CACHE_KEY)) || {}; }catch(e){ return {}; }
}
/** Saves this device's latest market prices (not synced; holdings are saved through Dropbox). */
function savePortfolio(){
  const cache = readPriceCache();
  portfolio.forEach(p => {
    if(num(p.priceNow)) cache[p.name.toLowerCase()] = { price: num(p.priceNow), id: p.id || null };
  });
  try{ localStorage.setItem(PRICE_CACHE_KEY, JSON.stringify(cache)); }
  catch(e){ console.error('Could not save prices', e); }
}
function lotFromFlat(source){
  return {
    id: lotId(),
    qty: Math.max(1, Math.round(num(source.qty)) || 1),
    priceAtAdd: Math.max(0, Math.round(num(source.priceAtAdd))),
    dateAdded: typeof source.dateAdded === 'string' && source.dateAdded ? source.dateAdded : new Date().toISOString()
  };
}
/** Builds the in-memory table rows from the synced ledger plus this device's cached prices. */
function loadPortfolio(){
  const cache = readPriceCache();
  portfolio = normalizeItems(JSON.parse(JSON.stringify(sync.getDocument().items))).map(item => {
    const cached = cache[item.name.toLowerCase()];
    const p = { ...item, priceNow: cached && num(cached.price) ? cached.price : num(item.priceNow) };
    if(!p.id && cached && cached.id) p.id = cached.id;
    syncItem(p);
    return p;
  });
}

function visibleColumns(){
  return COLUMN_DEFS.filter(col => prefs.columns[col.id]);
}
function colClass(id){
  if(id === 'item' || id === 'total' || id === 'gain' || id === 'actions') return 'col-keep';
  return 'col-extra';
}

async function lookupPrices(names){
  if(names.length === 0) return {};
  const query = names.map(n => encodeURIComponent(n)).join('|');
  const res = await fetch(EXCHANGE_URL + query);
  if(!res.ok) throw new Error('Grand Exchange lookup failed (' + res.status + ')');
  const data = await res.json();
  const map = {};
  for(const key of Object.keys(data)){
    const entry = data[key];
    if(!entry || typeof entry.price === 'undefined') continue;
    const resolvedName = (entry.name || key || '').toString().toLowerCase();
    map[resolvedName] = { id: entry.id, price: Number(entry.price), name: entry.name || key };
  }
  return map;
}

function normalizeTs(ts){
  if(typeof ts === 'string' && ts.indexOf('-') !== -1){
    const parsed = Date.parse(ts);
    return Number.isFinite(parsed) ? parsed : NaN;
  }
  const n = Number(ts);
  if(!Number.isFinite(n)) return NaN;
  return n < 1e12 ? n * 1000 : n;
}
function extractSeries(data){
  if(!data || typeof data !== 'object') return null;
  const raw = Object.values(data).find(v => Array.isArray(v));
  if(!raw) return null;
  const points = [];
  raw.forEach(pt => {
    let t, price;
    if(Array.isArray(pt)){
      t = normalizeTs(pt[0]);
      price = Number(pt[1]);
    }else if(pt && typeof pt === 'object'){
      t = normalizeTs(pt.timestamp);
      price = Number(pt.price);
    }else return;
    if(Number.isFinite(t) && Number.isFinite(price)) points.push({ t, price });
  });
  points.sort((a, b) => a.t - b.t);
  return points.length ? points : null;
}
function historyStatus(name){
  if(!historyCache.has(name)) return 'loading';
  const entry = historyCache.get(name);
  if(entry && entry.points && entry.points.length) return 'ready';
  return 'empty';
}
// A price outside the requested age window is not used as a stand-in.
function referencePoint(points, minAge, maxAge){
  if(!points || !points.length) return null;
  const now = Date.now();
  const newestOk = now - minAge;
  const oldestOk = now - maxAge;
  let found = null;
  for(const pt of points){
    if(pt.t <= newestOk && pt.t >= oldestOk) found = pt;
  }
  return found;
}
function periodChange(name, minAge, maxAge){
  const entry = historyCache.get(name);
  const points = entry && entry.points;
  if(!points || !points.length) return null;
  const ref = referencePoint(points, minAge, maxAge);
  if(!ref || !ref.price) return null;
  const item = portfolio.find(p => p.name === name);
  const nowPrice = item ? num(item.priceNow) : points[points.length - 1].price;
  return { delta: nowPrice - ref.price, pct: ((nowPrice - ref.price) / ref.price) * 100 };
}
function refreshHistories(){
  const gen = ++historyGen;
  const names = portfolio.map(p => p.name);
  for(const key of [...historyCache.keys()]){
    if(!names.includes(key)) historyCache.delete(key);
  }
  if(names.length === 0) return;
  const queue = names.slice();
  const worker = async () => {
    while(queue.length){
      if(gen !== historyGen) return;
      const name = queue.shift();
      try{
        const res = await fetch(HISTORY_URL + encodeURIComponent(name));
        if(gen !== historyGen) return;
        if(!res.ok) throw new Error('history ' + res.status);
        const data = await res.json();
        if(gen !== historyGen) return;
        const entry = historyCache.get(name) || blankHistory();
        entry.points = extractSeries(data);
        entry.error = false;
        historyCache.set(name, entry);
      }catch(e){
        if(gen !== historyGen) return;
        if(!historyCache.has(name)) historyCache.set(name, blankHistory(true));
      }
      scheduleRender();
    }
  };
  worker();
  worker();
}

async function searchTitles(query){
  const res = await fetch(WIKI_SEARCH_URL + encodeURIComponent(query));
  if(!res.ok) throw new Error('Search failed (' + res.status + ')');
  const data = await res.json();
  const results = (data.query && data.query.search) || [];
  return results.map(r => r.title).filter(t => t && !t.includes(':')).slice(0, 8);
}
function hideSuggestions(){ suggestionsEl.hidden = true; }
function setStatus(kind, text){
  statusMsg.className = 'status-msg' + (kind ? ' ' + kind : '');
  statusMsg.textContent = text || '';
}
itemNameInput.addEventListener('input', () => {
  clearTimeout(searchTimer);
  selectedItem = null;
  addBtn.disabled = true;
  clearPicked();
  const q = itemNameInput.value.trim();
  if(q.length < 2){
    hideSuggestions();
    setStatus('', '');
    return;
  }
  setStatus('pending', 'Searching…');
  searchTimer = setTimeout(() => runSearch(q), 400);
});
itemNameInput.addEventListener('focus', () => {
  if(activeSuggestions.length > 0) suggestionsEl.hidden = false;
});
async function runSearch(query){
  try{
    const titles = await searchTitles(query);
    if(itemNameInput.value.trim() !== query) return;
    if(titles.length === 0){
      setStatus('err', 'No matching items found on the wiki. Try a shorter or different spelling.');
      activeSuggestions = [];
      suggestionsEl.replaceChildren();
      hideSuggestions();
      return;
    }
    const priceMap = await lookupPrices(titles);
    if(itemNameInput.value.trim() !== query) return;
    const withPrices = titles.map(title => {
      const match = priceMap[title.toLowerCase()];
      return match ? { id: match.id, name: match.name || title, price: match.price } : null;
    }).filter(Boolean);
    if(withPrices.length === 0){
      setStatus('err', 'Found matching pages, but none are tradeable on the Grand Exchange.');
      activeSuggestions = [];
      suggestionsEl.replaceChildren();
      hideSuggestions();
      return;
    }
    setStatus('', '');
    activeSuggestions = withPrices;
    renderSuggestions(withPrices);
  }catch(e){
    setStatus('err', 'Could not reach the price API right now — try again in a moment.');
    activeSuggestions = [];
    suggestionsEl.replaceChildren();
    hideSuggestions();
  }
}
function renderSuggestions(list){
  suggestionsEl.replaceChildren();
  list.forEach(item => {
    const row = el('div', 'suggestion-row');
    if(item.id) row.appendChild(iconImg(item.id, item.name));
    else row.appendChild(fallbackIcon(item.name));
    row.appendChild(el('div', 'suggestion-name', item.name));
    const priceEl = el('div', 'suggestion-price', abbreviate(item.price));
    priceEl.title = exactGp(item.price);
    row.appendChild(priceEl);
    row.addEventListener('click', () => selectItem(item));
    suggestionsEl.appendChild(row);
  });
  suggestionsEl.hidden = false;
}
function selectItem(item){
  selectedItem = item;
  itemNameInput.value = item.name;
  hideSuggestions();
  addBtn.disabled = false;
  setStatus('', '');
  showPicked(item);
}
function showPicked(item){
  picked.replaceChildren();
  if(item.id) picked.appendChild(iconImg(item.id, item.name));
  else picked.appendChild(fallbackIcon(item.name));
  const price = el('span', null, abbreviate(item.price));
  price.title = exactGp(item.price);
  picked.appendChild(price);
  picked.hidden = false;
}
function clearPicked(){
  picked.hidden = true;
  picked.replaceChildren();
}
function iconImg(id, name){
  const img = document.createElement('img');
  img.className = 'icon';
  img.alt = '';
  img.src = ICON_URL(id);
  img.addEventListener('error', () => { img.replaceWith(fallbackIcon(name)); });
  return img;
}
function fallbackIcon(name){
  const node = el('div', 'icon-fallback', (name || '?').trim().charAt(0).toUpperCase() || '?');
  return node;
}

addForm.addEventListener('submit', (e) => {
  e.preventDefault();
  if(!selectedItem || addBtn.disabled) return;
  const qty = Math.max(1, parseInt(itemQtyInput.value, 10) || 1);
  if(!addToPortfolio({ id: selectedItem.id, name: selectedItem.name, qty, price: selectedItem.price })) return;
  itemNameInput.value = '';
  itemQtyInput.value = 1;
  selectedItem = null;
  activeSuggestions = [];
  addBtn.disabled = true;
  clearPicked();
  hideSuggestions();
  setStatus('', '');
});
function addToPortfolio({id, name, qty, price}){
  const lot = {
    id: lotId(),
    qty,
    priceAtAdd: price,
    dateAdded: new Date().toISOString()
  };
  const existing = portfolio.find(p => p.name.toLowerCase() === name.toLowerCase());
  const op = { type: 'addLot', name: existing ? existing.name : name, priceNow: price, lot };
  if(id || (existing && existing.id)) op.id = (existing && existing.id) || id;
  if(!sync.commit(op)) return false;
  rememberPrice(op.name, price, op.id);
  refreshHistories();
  return true;
}
function rememberPrice(name, price, id){
  const cache = readPriceCache();
  cache[name.toLowerCase()] = { price, id: id || null };
  try{ localStorage.setItem(PRICE_CACHE_KEY, JSON.stringify(cache)); }catch(e){}
}
function removeItem(name){
  if(!sync.commit({ type: 'removeItem', name })) return false;
  expanded.delete(name);
  historyCache.delete(name);
  if(portfolio.length === 0) setAdderOpen(true);
  return true;
}

function setAdderOpen(open){
  adderOpen = open;
  addForm.hidden = !open;
  adderToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  adderToggle.textContent = (open ? '– ' : '+ ') + 'Add a rare';
}
adderToggle.addEventListener('click', () => setAdderOpen(!adderOpen));

async function refreshAll(){
  if(refreshing) return;
  fetchLive(true);
  refreshing = true;
  refreshBtn.disabled = true;
  setRefreshLabel('Refreshing…');
  refreshBtn.setAttribute('aria-busy', 'true');
  try{
    const names = portfolio.map(p => p.name);
    if(names.length > 0){
      const map = await lookupPrices(names);
      portfolio.forEach(p => {
        const match = map[p.name.toLowerCase()];
        if(match){
          p.priceNow = match.price;
          if(!p.id && match.id) p.id = match.id;
        }
      });
      savePortfolio();
    }
    prefs.lastUpdated = new Date().toISOString();
    savePrefs();
    delete lastUpdatedEl.dataset.lock;
  }catch(e){
    lastUpdatedEl.dataset.lock = 'error';
    lastUpdatedEl.textContent = 'Refresh failed — showing last known prices';
  }finally{
    refreshing = false;
    refreshBtn.disabled = false;
    setRefreshLabel('Refresh prices');
    refreshBtn.removeAttribute('aria-busy');
    render();
  }
  refreshHistories();
}
refreshBtn.addEventListener('click', refreshAll);

function downloadFile(filename, content, mimeType){
  const blob = new Blob([content], {type: mimeType});
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
}
function todayStamp(){ return new Date().toISOString().slice(0, 10); }
function exportJson(){
  const payload = portfolio.map(p => ({
    name: p.name,
    quantity: itemQty(p),
    dateAdded: earliestIso(p),
    priceAtAdd: Math.round(entryPrice(p)),
    priceNow: num(p.priceNow),
    valueNow: positionValue(p),
    profit: positionGain(p),
    lots: itemLots(p).map(lot => ({
      quantity: lot.qty,
      dateAdded: lot.dateAdded,
      priceAtAdd: lot.priceAtAdd
    }))
  }));
  downloadFile('rares-ledger-' + todayStamp() + '.json', JSON.stringify(payload, null, 2), 'application/json');
}
function exportCsv(){
  const header = ['Name','Quantity','Date added','Price at add','Price now','% change','Value now','Profit'];
  const rows = [];
  portfolio.forEach(p => {
    itemLots(p).forEach(lot => {
      const pct = lot.priceAtAdd ? (((num(p.priceNow) - num(lot.priceAtAdd)) / num(lot.priceAtAdd)) * 100).toFixed(1) : '0.0';
      const profit = (num(p.priceNow) - num(lot.priceAtAdd)) * num(lot.qty);
      const added = lot.dateAdded ? dateInputValue(lot.dateAdded) : '';
      rows.push([
        '"' + String(p.name).replace(/"/g, '""') + '"',
        lot.qty,
        added,
        lot.priceAtAdd,
        num(p.priceNow),
        pct + '%',
        num(p.priceNow) * num(lot.qty),
        profit
      ].join(','));
    });
  });
  downloadFile('rares-ledger-' + todayStamp() + '.csv', [header.join(','), ...rows].join('\n'), 'text/csv');
}

function closeExport(){
  exportMenu.hidden = true;
  exportBtn.setAttribute('aria-expanded', 'false');
}
function closeColumns(){
  columnsMenu.hidden = true;
  columnsBtn.setAttribute('aria-expanded', 'false');
}
function toggleExport(){
  const open = exportMenu.hidden;
  closeColumns();
  closeRowMenu();
  exportMenu.hidden = !open;
  exportBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
function toggleColumns(){
  const open = columnsMenu.hidden;
  closeExport();
  closeRowMenu();
  columnsMenu.hidden = !open;
  columnsBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
}
exportBtn.addEventListener('click', toggleExport);
columnsBtn.addEventListener('click', toggleColumns);
exportMenu.addEventListener('click', (e) => {
  const btn = e.target.closest('[data-export]');
  if(!btn) return;
  if(btn.dataset.export === 'json') exportJson();
  else if(btn.dataset.export === 'import') startImport();
  else exportCsv();
  closeExport();
});
function buildColumnMenu(){
  columnsMenu.replaceChildren();
  COLUMN_DEFS.filter(col => !col.optional).forEach(col => columnsMenu.appendChild(columnCheck(col)));
  columnsMenu.appendChild(el('div', 'menu-label', 'Optional'));
  COLUMN_DEFS.filter(col => col.optional).forEach(col => columnsMenu.appendChild(columnCheck(col)));
  columnsMenu.appendChild(el('div', 'menu-note', 'History columns stay empty when the Grand Exchange has no price in that window. Item and actions stay visible.'));
}
function advancedColumnsOn(){
  return ADVANCED_COLUMN_IDS.every(id => prefs.columns[id]);
}
function syncAdvancedButton(){
  const on = advancedColumnsOn();
  advancedBtn.classList.toggle('is-on', on);
  advancedBtn.setAttribute('aria-pressed', on ? 'true' : 'false');
}
function setAdvanced(on){
  ADVANCED_COLUMN_IDS.forEach(id => { prefs.columns[id] = on; });
  savePrefs();
  syncAdvancedButton();
  buildColumnMenu();
  render();
}
function columnCheck(col){
  const label = el('label', 'check-row');
  const input = document.createElement('input');
  input.type = 'checkbox';
  input.checked = !!prefs.columns[col.id];
  input.addEventListener('change', () => {
    prefs.columns[col.id] = input.checked;
    savePrefs();
    syncAdvancedButton();
    render();
  });
  label.append(input, el('span', null, col.menu || col.label));
  return label;
}
advancedBtn.addEventListener('click', () => setAdvanced(!advancedColumnsOn()));

function closeRowMenu(){
  if(rowMenuAnchor && rowMenuAnchor.isConnected) rowMenuAnchor.setAttribute('aria-expanded', 'false');
  const wasOpen = !rowMenu.hidden;
  rowMenu.hidden = true;
  rowMenuAnchor = null;
  rowMenuItem = null;
  rowMenuMode = 'main';
  if(wasOpen && renderQueued) render();
}
function toggleRowMenu(btn, item){
  if(rowMenuAnchor === btn && !rowMenu.hidden){
    closeRowMenu();
    return;
  }
  closeExport();
  closeColumns();
  rowMenuAnchor = btn;
  rowMenuItem = item;
  rowMenuMode = 'main';
  btn.setAttribute('aria-expanded', 'true');
  buildRowMenu();
  positionRowMenu();
}
function bindMenuButton(button, onClick){
  button.type = 'button';
  button.setAttribute('role', 'menuitem');
  button.addEventListener('click', (e) => {
    e.stopPropagation();
    onClick();
  });
}
function buildRowMenu(){
  const item = rowMenuItem;
  rowMenu.replaceChildren();
  if(!item) return;
  if(rowMenuMode === 'confirm'){
    rowMenu.appendChild(el('div', 'menu-note', 'Remove ' + item.name + ' from the ledger?'));
    const yes = el('button', null, 'Confirm remove');
    bindMenuButton(yes, () => { const name = item.name; closeRowMenu(); removeItem(name); });
    const no = el('button', null, 'Cancel');
    bindMenuButton(no, () => { rowMenuMode = 'main'; buildRowMenu(); positionRowMenu(); });
    rowMenu.append(yes, no);
    return;
  }
  const edit = el('button', null, 'Edit');
  bindMenuButton(edit, () => { const current = item; closeRowMenu(); if(sync.ensureCanEdit()) openEdit(current); });
  rowMenu.appendChild(edit);
  const hist = historyCache.get(item.name);
  if(hist && hist.points && hist.points.length){
    const historyBtn = el('button', null, 'Price History');
    bindMenuButton(historyBtn, () => { const current = item; closeRowMenu(); openHistory(current); });
    rowMenu.appendChild(historyBtn);
  }
  const remove = el('button', null, 'Remove');
  bindMenuButton(remove, () => { if(!sync.ensureCanEdit()){ closeRowMenu(); return; } rowMenuMode = 'confirm'; buildRowMenu(); positionRowMenu(); });
  rowMenu.appendChild(remove);
}
function positionRowMenu(){
  if(!rowMenuAnchor) return;
  rowMenu.hidden = false;
  rowMenu.style.visibility = 'hidden';
  const rect = rowMenuAnchor.getBoundingClientRect();
  const mw = rowMenu.offsetWidth;
  const mh = rowMenu.offsetHeight;
  let top = rect.bottom + 4;
  let left = rect.right - mw;
  if(top + mh > window.innerHeight - 8) top = Math.max(8, rect.top - mh - 4);
  if(left < 8) left = 8;
  if(left + mw > window.innerWidth - 8) left = Math.max(8, window.innerWidth - mw - 8);
  rowMenu.style.top = top + 'px';
  rowMenu.style.left = left + 'px';
  rowMenu.style.visibility = '';
}

function parseGp(str){
  const cleaned = String(str).trim().replace(/[,_\s]/g, '').replace(/gp$/i, '');
  if(!/^\d+(\.\d+)?$/.test(cleaned)) return null;
  const n = Number(cleaned);
  if(!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}
function readEditDraft(){
  return [...editLots.querySelectorAll('.lot')].map(row => ({
    id: row.dataset.lotId,
    qtyRaw: row.querySelector('[data-field="qty"]').value,
    priceRaw: row.querySelector('[data-field="entry"]').value,
    dateRaw: row.querySelector('[data-field="date"]').value,
    previous: row.dataset.previous || ''
  }));
}
function updateEditPreview(){
  const drafts = readEditDraft();
  if(!drafts.length){
    editAverage.textContent = 'Removing every buy deletes this item from the ledger.';
    return;
  }
  let qty = 0;
  let cost = 0;
  let complete = true;
  drafts.forEach(draft => {
    const lotQty = parseInt(String(draft.qtyRaw).replace(/[,_\s]/g, ''), 10);
    const price = parseGp(draft.priceRaw);
    if(!Number.isInteger(lotQty) || lotQty < 1 || price == null){
      complete = false;
      return;
    }
    qty += lotQty;
    cost += lotQty * price;
  });
  if(!complete || !qty){
    editAverage.textContent = drafts.length > 1
      ? 'The table entry price is the average of these buys, weighted by quantity.'
      : 'Entry price is the cost basis for this buy.';
    return;
  }
  const avg = cost / qty;
  editAverage.textContent = drafts.length > 1
    ? 'Average entry ' + abbreviate(avg) + ' (' + exactGp(avg) + ') across ' + qty.toLocaleString('en-US') + '.'
    : 'Entry price is the cost basis for this buy.';
}
function paintEditLots(lots){
  editLots.replaceChildren();
  const many = lots.length > 1;
  lots.forEach((lot, index) => {
    const card = el('div', 'lot');
    card.dataset.lotId = lot.id || lotId();
    card.dataset.previous = lot.previous || '';
    if(many){
      const head = el('div', 'lot-head');
      head.appendChild(el('span', null, 'Buy ' + (index + 1)));
      const remove = el('button', 'lot-remove', 'Remove');
      remove.type = 'button';
      remove.addEventListener('click', () => {
        const current = readEditDraft();
        current.splice(index, 1);
        paintEditLots(current);
      });
      head.appendChild(remove);
      card.appendChild(head);
    }
    const grid = el('div', 'lot-grid');
    const dateLabel = el('label', 'full', 'Date added');
    const dateInput = document.createElement('input');
    dateInput.type = 'date';
    dateInput.dataset.field = 'date';
    dateInput.value = lot.dateRaw || '';
    dateInput.required = true;
    dateLabel.appendChild(dateInput);
    const qtyLabel = el('label', null, 'Quantity');
    const qtyInput = document.createElement('input');
    qtyInput.dataset.field = 'qty';
    qtyInput.inputMode = 'numeric';
    qtyInput.autocomplete = 'off';
    qtyInput.value = lot.qtyRaw || '';
    qtyLabel.appendChild(qtyInput);
    const entryLabel = el('label', null, 'Entry price (gp)');
    const entryInput = document.createElement('input');
    entryInput.dataset.field = 'entry';
    entryInput.inputMode = 'numeric';
    entryInput.autocomplete = 'off';
    entryInput.value = lot.priceRaw || '';
    entryLabel.appendChild(entryInput);
    grid.append(dateLabel, qtyLabel, entryLabel);
    card.appendChild(grid);
    editLots.appendChild(card);
  });
  editLots.querySelectorAll('input').forEach(input => {
    input.addEventListener('input', updateEditPreview);
  });
  updateEditPreview();
}
function openEdit(item){
  lastFocus = document.activeElement;
  editName = item.name;
  editItemName.textContent = item.name;
  const count = itemLots(item).length;
  editMarket.textContent = 'Current market price ' + exactGp(num(item.priceNow)) + '. '
    + (count > 1
      ? 'Each buy keeps its own entry price and date. The table shows the average entry price.'
      : 'Entry price is the cost basis per item.');
  editError.textContent = '';
  const lots = itemLots(item).slice().sort((a, b) => Date.parse(a.dateAdded) - Date.parse(b.dateAdded));
  paintEditLots(lots.map(lot => ({
    id: lot.id,
    qtyRaw: String(lot.qty),
    priceRaw: formatNumber(lot.priceAtAdd),
    dateRaw: dateInputValue(lot.dateAdded),
    previous: lot.dateAdded
  })));
  editDialog.hidden = false;
  const first = editLots.querySelector('input');
  if(first){
    first.focus();
    if(first.select) first.select();
  }
}
function closeEdit(){
  editDialog.hidden = true;
  editName = null;
  if(lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
}
function saveEdit(){
  const item = portfolio.find(p => p.name === editName);
  if(!item){ closeEdit(); return; }
  const drafts = readEditDraft();
  if(!drafts.length){
    const name = item.name;
    if(removeItem(name)) closeEdit();
    return;
  }
  const lots = [];
  for(const draft of drafts){
    const qty = parseInt(String(draft.qtyRaw).replace(/[,_\s]/g, ''), 10);
    const price = parseGp(draft.priceRaw);
    const dateAdded = dateFromInput(draft.dateRaw, draft.previous);
    if(!Number.isInteger(qty) || qty < 1){
      editError.textContent = 'Each buy needs a quantity of at least 1.';
      return;
    }
    if(price == null){
      editError.textContent = 'Each buy needs an entry price of 0 gp or more.';
      return;
    }
    if(!dateAdded){
      editError.textContent = 'Each buy needs the date it was added.';
      return;
    }
    lots.push({
      id: draft.id || lotId(),
      qty,
      priceAtAdd: price,
      dateAdded
    });
  }
  if(!sync.commit({ type: 'setLots', name: item.name, lots })) return;
  closeEdit();
}
$('#editCancel').addEventListener('click', closeEdit);
$('#editSave').addEventListener('click', saveEdit);
editDialog.addEventListener('click', (e) => { if(e.target === editDialog) closeEdit(); });
editDialog.addEventListener('keydown', (e) => {
  if(e.key === 'Enter' && e.target.closest('#editLots')){
    e.preventDefault();
    saveEdit();
  }
});

function blankHistory(failed){
  return { points: null, error: !!failed, allPoints: null, allError: false, allLoading: false };
}
function historyRangeSpec(id){
  return HISTORY_RANGES.find(range => range.id === id) || HISTORY_RANGES[HISTORY_RANGES.length - 1];
}
function filterHistory(points, spec){
  if(!points || !points.length) return [];
  if(!spec.ms) return points;
  const cutoff = Date.now() - spec.ms;
  return points.filter(pt => pt.t >= cutoff);
}
function pointsForRange(name, rangeId){
  const entry = historyCache.get(name);
  const spec = historyRangeSpec(rangeId);
  const needsAll = !spec.ms || spec.ms > 90 * DAY;
  if(!entry) return { status: 'loading', points: [] };
  if(needsAll){
    if(entry.allPoints && entry.allPoints.length) return { status: 'ready', points: filterHistory(entry.allPoints, spec) };
    if(entry.allError) return { status: 'error', points: [] };
    return { status: 'loading', points: [] };
  }
  const source = (entry.allPoints && entry.allPoints.length) ? entry.allPoints : entry.points;
  if(source && source.length) return { status: 'ready', points: filterHistory(source, spec) };
  if(entry.error) return { status: 'error', points: [] };
  return { status: 'loading', points: [] };
}
async function ensureFullHistory(name){
  const entry = historyCache.get(name) || blankHistory();
  historyCache.set(name, entry);
  if(entry.allPoints && entry.allPoints.length) return;
  if(entry.allLoading) return;
  entry.allLoading = true;
  try{
    const res = await fetch(HISTORY_ALL_URL + encodeURIComponent(name));
    if(!res.ok) throw new Error('history ' + res.status);
    const data = await res.json();
    const current = historyCache.get(name) || entry;
    current.allPoints = extractSeries(data);
    current.allError = !(current.allPoints && current.allPoints.length);
    current.allLoading = false;
    historyCache.set(name, current);
  }catch(e){
    const current = historyCache.get(name) || entry;
    current.allError = true;
    current.allLoading = false;
    historyCache.set(name, current);
  }
  if(historyName === name && !historyDialog.hidden) fillHistory(name);
}
function openHistory(item){
  lastFocus = document.activeElement;
  historyName = item.name;
  historyRange = 'all';
  historyTitle.textContent = item.name;
  historyDialog.hidden = false;
  fillHistory(item.name);
  ensureFullHistory(item.name);
  $('#historyClose').focus();
}
function closeHistory(){
  historyDialog.hidden = true;
  historyName = null;
  if(lastFocus && typeof lastFocus.focus === 'function') lastFocus.focus();
}
function historySpanLabel(ms){
  const days = Math.round(ms / DAY);
  if(days >= 2) return days + ' days';
  if(days === 1) return '1 day';
  const hours = Math.max(1, Math.round(ms / HOUR));
  return hours === 1 ? '1 hour' : hours + ' hours';
}
function fillHistory(name){
  historyBody.replaceChildren();
  const ranges = el('div', 'history-ranges');
  ranges.setAttribute('role', 'tablist');
  ranges.setAttribute('aria-label', 'Time range');
  HISTORY_RANGES.forEach(range => {
    const on = historyRange === range.id;
    const btn = el('button', 'btn history-range' + (on ? ' is-on' : ''), range.label);
    btn.type = 'button';
    btn.setAttribute('role', 'tab');
    btn.setAttribute('aria-selected', on ? 'true' : 'false');
    btn.addEventListener('click', () => {
      if(historyRange === range.id) return;
      historyRange = range.id;
      fillHistory(name);
    });
    ranges.appendChild(btn);
  });
  historyBody.appendChild(ranges);
  const result = pointsForRange(name, historyRange);
  if(result.status === 'loading'){
    historyBody.appendChild(el('p', 'modal-note', 'Loading price history…'));
    return;
  }
  if(result.status === 'error'){
    historyBody.appendChild(el('p', 'modal-note', 'Could not load price history for this range.'));
    return;
  }
  const points = result.points;
  if(!points.length){
    historyBody.appendChild(el('p', 'modal-note', 'No prices recorded in this window.'));
    return;
  }
  if(points.length < 2){
    const only = points[0];
    historyBody.appendChild(el('p', null, formatDate(new Date(only.t).toISOString()) + ' · ' + exactGp(only.price)));
    historyBody.appendChild(el('p', 'modal-note', 'Only one recorded price is available in this window.'));
    return;
  }
  const wrap = el('div', 'chart-wrap');
  const readout = el('div', 'chart-readout');
  const show = pt => {
    readout.textContent = formatDate(new Date(pt.t).toISOString()) + ' · ' + exactGp(pt.price);
  };
  show(points[points.length - 1]);
  const svg = buildHistoryChart(points, (pt) => show(pt || points[points.length - 1]));
  wrap.append(svg, readout);
  historyBody.appendChild(wrap);
  const stats = seriesStats(points);
  const grid = el('div', 'history-stats');
  [['First', stats.start], ['Latest', stats.end], ['High', stats.high], ['Low', stats.low]].forEach(([label, pt]) => {
    const block = el('div');
    block.appendChild(el('dt', null, label));
    const dd = el('dd');
    const price = el('div', null, abbreviate(pt.price));
    price.title = exactGp(pt.price);
    dd.appendChild(price);
    dd.appendChild(el('div', 'sub', formatDate(new Date(pt.t).toISOString())));
    block.appendChild(dd);
    grid.appendChild(block);
  });
  historyBody.appendChild(grid);
  const delta = stats.end.price - stats.start.price;
  const pct = stats.start.price ? (delta / stats.start.price) * 100 : null;
  const line = el('p', 'modal-note ' + gainClass(delta));
  line.textContent = 'Change over ' + historySpanLabel(stats.end.t - stats.start.t) + ': ' + formatSigned(delta) + (pct == null ? '' : ' (' + formatPct(pct) + ')');
  historyBody.appendChild(line);
}
function closestPoint(points, t){
  let lo = 0;
  let hi = points.length - 1;
  while(lo < hi){
    const mid = (lo + hi) >> 1;
    if(points[mid].t < t) lo = mid + 1;
    else hi = mid;
  }
  if(lo > 0 && Math.abs(points[lo - 1].t - t) < Math.abs(points[lo].t - t)) return lo - 1;
  return lo;
}
function seriesStats(points){
  let high = points[0], low = points[0];
  points.forEach(pt => {
    if(pt.price > high.price) high = pt;
    if(pt.price < low.price) low = pt;
  });
  return { start: points[0], end: points[points.length - 1], high, low };
}
function buildHistoryChart(points, onHover){
  const w = 560, h = 140;
  const pad = { l: 4, r: 4, t: 8, b: 8 };
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  svg.setAttribute('class', 'chart');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', 'Price history');
  const prices = points.map(pt => pt.price);
  const min = Math.min.apply(null, prices);
  const max = Math.max.apply(null, prices);
  const span = max - min || 1;
  const t0 = points[0].t;
  const t1 = points[points.length - 1].t;
  const spanT = t1 - t0 || 1;
  const innerW = w - pad.l - pad.r;
  const innerH = h - pad.t - pad.b;
  const xOf = pt => pad.l + ((pt.t - t0) / spanT) * innerW;
  const yOf = pt => pad.t + (1 - (pt.price - min) / span) * innerH;
  const d = points.map((pt, i) => {
    return (i === 0 ? 'M' : 'L') + xOf(pt).toFixed(1) + ',' + yOf(pt).toFixed(1);
  }).join(' ');
  const path = document.createElementNS(SVG_NS, 'path');
  path.setAttribute('d', d);
  path.style.fill = 'none';
  path.style.strokeWidth = '1.75';
  const start = prices[0];
  const end = prices[prices.length - 1];
  path.style.stroke = end > start ? 'var(--green)' : end < start ? 'var(--red)' : 'var(--muted)';
  const guide = document.createElementNS(SVG_NS, 'line');
  guide.setAttribute('class', 'chart-guide');
  guide.setAttribute('y1', String(pad.t));
  guide.setAttribute('y2', String(pad.t + innerH));
  const dot = document.createElementNS(SVG_NS, 'circle');
  dot.setAttribute('class', 'chart-dot');
  dot.setAttribute('r', '4');
  const hit = document.createElementNS(SVG_NS, 'rect');
  hit.setAttribute('x', '0');
  hit.setAttribute('y', '0');
  hit.setAttribute('width', String(w));
  hit.setAttribute('height', String(h));
  hit.setAttribute('fill', 'transparent');
  const place = pt => {
    const x = xOf(pt).toFixed(1);
    const y = yOf(pt).toFixed(1);
    guide.setAttribute('x1', x);
    guide.setAttribute('x2', x);
    dot.setAttribute('cx', x);
    dot.setAttribute('cy', y);
    guide.style.display = '';
    dot.style.display = '';
  };
  const hide = () => {
    guide.style.display = 'none';
    dot.style.display = 'none';
  };
  hide();
  svg.append(path, guide, dot, hit);
  svg.addEventListener('pointermove', (e) => {
    const rect = svg.getBoundingClientRect();
    if(!rect.width) return;
    const vx = ((e.clientX - rect.left) / rect.width) * w;
    const rel = Math.min(1, Math.max(0, (vx - pad.l) / innerW));
    const pt = points[closestPoint(points, t0 + rel * spanT)];
    place(pt);
    if(onHover) onHover(pt);
  });
  svg.addEventListener('pointerleave', () => {
    hide();
    if(onHover) onHover(null);
  });
  return svg;
}
$('#historyClose').addEventListener('click', closeHistory);
historyDialog.addEventListener('click', (e) => { if(e.target === historyDialog) closeHistory(); });

document.addEventListener('click', (e) => {
  if(!suggestionsEl.contains(e.target) && e.target !== itemNameInput) hideSuggestions();
  if(!exportWrap.contains(e.target)) closeExport();
  if(!columnsWrap.contains(e.target)) closeColumns();
  if(!rowMenu.hidden && !rowMenu.contains(e.target) && !e.target.closest('.row-menu-btn')) closeRowMenu();
});
document.addEventListener('keydown', (e) => {
  if(e.key !== 'Escape') return;
  hideSuggestions();
  closeExport();
  closeColumns();
  closeRowMenu();
  if(!editDialog.hidden) closeEdit();
  if(!historyDialog.hidden) closeHistory();
});
window.addEventListener('resize', () => { if(!rowMenu.hidden) closeRowMenu(); });
window.addEventListener('scroll', () => { if(!rowMenu.hidden) closeRowMenu(); }, true);

function portfolioTotals(){
  let total = 0, cost = 0;
  portfolio.forEach(p => {
    total += positionValue(p);
    cost += positionCost(p);
  });
  return { total, cost, gain: total - cost };
}
function formatUpdated(iso){
  if(!iso) return portfolio.length ? 'Showing saved prices' : 'Not loaded yet';
  const d = new Date(iso);
  if(Number.isNaN(d.getTime())) return 'Showing saved prices';
  return 'Updated ' + d.toLocaleString('en-US', {month:'short', day:'numeric', hour:'numeric', minute:'2-digit'});
}
function updateUpdatedLabel(){
  if(lastUpdatedEl.dataset.lock === 'error') return;
  lastUpdatedEl.textContent = formatUpdated(prefs.lastUpdated);
}
function updateSummary(){
  const totals = portfolioTotals();
  const ret = totals.cost > 0 ? (totals.gain / totals.cost) * 100 : (totals.total === 0 ? 0 : null);
  totalValueEl.textContent = formatPortfolioPrimary(totals.total);
  totalValueEl.title = exactGp(totals.total);
  if(Math.abs(totals.total) >= 1000){
    totalExactEl.hidden = false;
    totalExactEl.textContent = exactGp(totals.total);
  }else{
    totalExactEl.hidden = true;
    totalExactEl.textContent = '';
  }
  totalCostEl.textContent = formatSummaryAmount(totals.cost, false);
  totalCostEl.title = exactGp(totals.cost);
  totalCostEl.className = 'metric-value';
  totalGainEl.textContent = formatSummaryAmount(totals.gain, true);
  totalGainEl.title = (totals.gain > 0 ? '+' : '') + exactGp(totals.gain);
  totalGainEl.className = 'metric-value ' + gainClass(totals.gain);
  if(ret == null){
    totalReturnEl.textContent = '—';
    totalReturnEl.className = 'metric-value flat';
    totalReturnEl.title = 'Overall return needs a cost basis';
  }else{
    totalReturnEl.textContent = formatPct(ret);
    totalReturnEl.className = 'metric-value ' + gainClass(totals.gain);
    totalReturnEl.removeAttribute('title');
  }
}

function sortValue(p, key, totalValue){
  switch(key){
    case 'name': return p.name.toLowerCase();
    case 'qty': return itemQty(p);
    case 'dateAdded': {
      const t = Date.parse(earliestIso(p));
      return Number.isFinite(t) ? t : null;
    }
    case 'entry': return entryPrice(p);
    case 'current': return num(p.priceNow);
    case 'live': return livePrice(p);
    case 'liveBuy': { const l = liveFor(p); return l && l.high ? l.high : null; }
    case 'liveSell': { const l = liveFor(p); return l && l.low ? l.low : null; }
    case 'value': return positionValue(p);
    case 'gain': return positionGain(p);
    case 'cost': return positionCost(p);
    case 'allocation': return totalValue > 0 ? positionValue(p) / totalValue : null;
    case 'change24h':
    case 'change7d':
    case 'trend30': {
      const window = CHANGE_WINDOWS[key];
      const change = periodChange(p.name, window[0], window[1]);
      // Sort by the GP amount shown in the cell (the price change), not by the percentage.
      return change ? change.delta : null;
    }
    default: return null;
  }
}
function compareItems(a, b, totalValue){
  const av = sortValue(a, sortState.key, totalValue);
  const bv = sortValue(b, sortState.key, totalValue);
  const aNull = av == null || av === '';
  const bNull = bv == null || bv === '';
  if(aNull || bNull){
    if(aNull && bNull) return a.name.localeCompare(b.name);
    return aNull ? 1 : -1;
  }
  let cmp = 0;
  if(typeof av === 'string' || typeof bv === 'string') cmp = String(av).localeCompare(String(bv));
  else cmp = av < bv ? -1 : av > bv ? 1 : 0;
  if(cmp === 0) cmp = a.name.localeCompare(b.name);
  return sortState.dir === 'asc' ? cmp : -cmp;
}
function setSort(key){
  if(sortState.key === key) sortState.dir = sortState.dir === 'asc' ? 'desc' : 'asc';
  else{
    sortState.key = key;
    sortState.dir = (key === 'name' || key === 'dateAdded') ? 'asc' : 'desc';
  }
  savePrefs();
  render();
}
function setRefreshLabel(text){
  const label = refreshBtn.querySelector('.btn-label');
  if(label) label.textContent = text;
  else refreshBtn.textContent = text;
}
function sortGlyph(active, dir){
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 10 14');
  svg.setAttribute('class', 'sort-ind');
  svg.setAttribute('aria-hidden', 'true');
  const up = document.createElementNS(SVG_NS, 'path');
  const down = document.createElementNS(SVG_NS, 'path');
  up.setAttribute('d', 'M2 5.6 5 2.8 8 5.6');
  down.setAttribute('d', 'M2 8.4 5 11.2 8 8.4');
  [up, down].forEach(p => {
    p.setAttribute('fill', 'none');
    p.setAttribute('stroke', 'currentColor');
    p.setAttribute('stroke-width', '1.3');
    p.setAttribute('stroke-linecap', 'round');
    p.setAttribute('stroke-linejoin', 'round');
  });
  if(active && dir === 'asc') down.setAttribute('opacity', '.35');
  if(active && dir === 'desc') up.setAttribute('opacity', '.35');
  svg.append(up, down);
  return svg;
}
function headerCell(col){
  const th = document.createElement('th');
  th.scope = 'col';
  const numeric = !!col.numeric;
  th.className = [numeric ? 'num' : 'text', colClass(col.id), col.id === 'actions' ? 'actions' : ''].filter(Boolean).join(' ');
  if(!col.sortKey){
    th.appendChild(el('span', 'sr-only', col.label));
    return th;
  }
  const active = sortState.key === col.sortKey;
  th.setAttribute('aria-sort', active ? (sortState.dir === 'asc' ? 'ascending' : 'descending') : 'none');
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'th-sort' + (active ? ' active' : '');
  if(col.menu && col.menu !== col.label) btn.title = col.menu;
  btn.addEventListener('click', () => setSort(col.sortKey));
  btn.append(el('span', null, col.label), sortGlyph(active, sortState.dir));
  th.appendChild(btn);
  return th;
}
function moneyNode(amount, signed){
  const text = signed ? (amount === 0 ? '0' : formatSigned(amount)) : abbreviate(amount);
  const node = el('span', null, text);
  node.title = (signed && amount > 0 ? '+' : '') + exactGp(amount);
  return node;
}
function gainStack(amount, pct){
  const stack = el('span', 'stack ' + gainClass(amount));
  stack.title = (amount > 0 ? '+' : '') + exactGp(amount);
  const amt = el('span', null, amount === 0 ? '0' : formatSigned(amount));
  stack.appendChild(amt);
  if(pct != null) stack.appendChild(el('span', 'sub', formatPct(pct)));
  return stack;
}
function unavailableNode(name){
  const node = el('span', 'flat', historyStatus(name) === 'loading' ? '…' : '—');
  const entry = historyCache.get(name);
  if(historyStatus(name) === 'loading') node.title = 'Loading price history';
  else if(entry && entry.error) node.title = 'Price history could not be loaded';
  return node;
}
function changeNode(name, key){
  if(historyStatus(name) !== 'ready') return unavailableNode(name);
  const window = CHANGE_WINDOWS[key];
  const change = periodChange(name, window[0], window[1]);
  if(!change) return unavailableNode(name);
  return gainStack(change.delta, change.pct);
}
function sparklineNode(name){
  if(historyStatus(name) !== 'ready') return unavailableNode(name);
  const entry = historyCache.get(name);
  const recent = (entry.points || []).filter(pt => pt.t >= Date.now() - 30 * DAY);
  if(recent.length < 2) return unavailableNode(name);
  const w = 76, h = 18;
  const prices = recent.map(pt => pt.price);
  const min = Math.min.apply(null, prices);
  const max = Math.max.apply(null, prices);
  const span = max - min || 1;
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 ' + w + ' ' + h);
  svg.setAttribute('width', String(w));
  svg.setAttribute('height', String(h));
  svg.setAttribute('class', 'spark');
  svg.setAttribute('aria-hidden', 'true');
  const coords = recent.map((pt, i) => {
    const x = (i / (recent.length - 1)) * (w - 2) + 1;
    const y = (h - 2) - ((pt.price - min) / span) * (h - 4) + 1;
    return x.toFixed(1) + ',' + y.toFixed(1);
  }).join(' ');
  const poly = document.createElementNS(SVG_NS, 'polyline');
  poly.setAttribute('points', coords);
  poly.setAttribute('fill', 'none');
  poly.setAttribute('stroke-width', '1.25');
  const start = prices[0], end = prices[prices.length - 1];
  poly.style.stroke = end > start ? 'var(--green)' : end < start ? 'var(--red)' : 'var(--muted)';
  svg.appendChild(poly);
  const wrap = el('span', 'spark-wrap');
  wrap.title = '30-day range ' + exactGp(min) + ' – ' + exactGp(max);
  wrap.appendChild(svg);
  return wrap;
}
function dataContent(col, p, totalValue){
  if(col.id === 'qty') return el('span', null, Math.round(itemQty(p)).toLocaleString('en-US'));
  if(col.id === 'dateAdded'){
    const text = formatDate(earliestIso(p));
    const node = text ? el('span', null, text) : el('span', 'flat', '—');
    if(itemLots(p).length > 1) node.title = lotSummary(p);
    return node;
  }
  if(col.id === 'entry'){
    const node = moneyNode(entryPrice(p), false);
    if(itemLots(p).length > 1) node.title = 'Average entry ' + exactGp(entryPrice(p));
    return node;
  }
  if(col.id === 'current') return moneyNode(num(p.priceNow), false);
  if(col.id === 'live' || col.id === 'liveBuy' || col.id === 'liveSell'){
    const l = liveFor(p);
    const amount = !l ? 0 : (col.id === 'live' ? l.mid : (col.id === 'liveBuy' ? l.high : l.low));
    if(!l || !amount) return el('span', 'flat', '—');
    const stack = el('span', 'stack live-stack');
    const priceLine = el('span', 'live-price-line');
    priceLine.appendChild(el('span', null, abbreviate(amount)));
    if(isLiveStale(l)) priceLine.appendChild(staleTag(l));
    stack.appendChild(priceLine);
    const when = col.id === 'live' ? Math.max(l.highTime, l.lowTime) : (col.id === 'liveBuy' ? l.highTime : l.lowTime);
    stack.appendChild(el('span', 'sub flat', agoText(when)));
    stack.title = col.id === 'live'
      ? 'Live midpoint ' + exactGp(l.mid) + '\nInstant buy ' + exactGp(l.high) + ' (' + agoText(l.highTime) + ')\nInstant sell ' + exactGp(l.low) + ' (' + agoText(l.lowTime) + ')'
      : exactGp(amount) + ' · ' + agoText(when);
    return stack;
  }
  if(col.id === 'change24h' || col.id === 'change7d') return changeNode(p.name, col.id);
  if(col.id === 'trend30') return sparklineNode(p.name);
  if(col.id === 'cost') return moneyNode(positionCost(p), false);
  if(col.id === 'total') return moneyNode(positionValue(p), false);
  if(col.id === 'allocation'){
    if(!(totalValue > 0)) return el('span', 'flat', '—');
    const pct = positionValue(p) / totalValue * 100;
    const node = el('span', null, pct.toFixed(1) + '%');
    node.title = pct.toFixed(1) + '% of portfolio · ' + exactGp(positionValue(p));
    return node;
  }
  if(col.id === 'gain'){
    const cost = positionCost(p);
    const gain = positionGain(p);
    const pct = cost > 0 ? (gain / cost) * 100 : (positionValue(p) === 0 ? 0 : null);
    return gainStack(gain, pct);
  }
  return el('span', 'flat', '—');
}
function dataCell(col, p, totalValue){
  const td = document.createElement('td');
  td.className = [
    col.numeric ? 'num' : 'text',
    colClass(col.id),
    (col.id === 'entry' || col.id === 'cost') ? 'muted' : '',
    col.id === 'total' ? 'emph' : ''
  ].filter(Boolean).join(' ');
  const content = dataContent(col, p, totalValue);
  td.appendChild(content);
  if(content.title) td.title = content.title;
  return td;
}
function itemCell(p, canExpand){
  const td = document.createElement('td');
  td.className = 'text col-keep item';
  const main = el('div', 'item-main');
  if(canExpand){
    const open = expanded.has(p.name);
    const exp = document.createElement('button');
    exp.type = 'button';
    exp.className = 'expand-btn';
    exp.setAttribute('aria-expanded', open ? 'true' : 'false');
    exp.setAttribute('aria-label', (open ? 'Hide' : 'Show') + ' details for ' + p.name);
    exp.textContent = open ? '▾' : '▸';
    exp.addEventListener('click', (e) => {
      e.stopPropagation();
      toggleExpanded(p.name);
    });
    main.appendChild(exp);
  }
  if(p.id) main.appendChild(iconImg(p.id, p.name));
  else main.appendChild(fallbackIcon(p.name));
  const text = el('div', 'item-text');
  const name = el('div', 'item-name', p.name);
  name.title = p.name;
  text.appendChild(name);
  const shortDate = formatDateShort(earliestIso(p));
  if(shortDate){
    const buys = itemLots(p).length;
    const date = el('div', 'item-date', buys > 1 ? shortDate + ' · ' + buys + ' buys' : shortDate);
    date.title = buys > 1 ? lotSummary(p) : formatDate(earliestIso(p));
    text.appendChild(date);
  }
  main.appendChild(text);
  td.appendChild(main);
  return td;
}
function actionsCell(p){
  const td = document.createElement('td');
  td.className = 'actions col-keep num';
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'row-menu-btn';
  btn.setAttribute('aria-haspopup', 'menu');
  btn.setAttribute('aria-expanded', 'false');
  btn.setAttribute('aria-label', 'Actions for ' + p.name);
  btn.textContent = '⋮';
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    toggleRowMenu(btn, p);
  });
  td.appendChild(btn);
  return td;
}
function detailRow(p, extras, span, totalValue){
  const tr = document.createElement('tr');
  tr.className = 'detail-row';
  if(!expanded.has(p.name)) tr.hidden = true;
  const td = document.createElement('td');
  td.colSpan = span;
  const grid = el('div', 'detail-grid');
  extras.forEach(col => {
    const block = el('div');
    block.appendChild(el('dt', null, col.menu || col.label));
    const dd = el('dd');
    dd.appendChild(dataContent(col, p, totalValue));
    block.appendChild(dd);
    grid.appendChild(block);
  });
  td.appendChild(grid);
  tr.appendChild(td);
  return tr;
}
function toggleExpanded(name){
  if(expanded.has(name)) expanded.delete(name);
  else expanded.add(name);
  render();
}
/* ---------------- Mobile table (≤640px) ---------------- */
const MOBILE_QUERY = window.matchMedia('(max-width: 640px)');
const METRIC_KEY = 'rs3pt-mobile-metric';
const tableTools = $('#tableTools');
const metricBtn = $('#metricBtn');
const metricBtnLabel = $('#metricBtnLabel');
const metricMenu = $('#metricMenu');
const metricWrap = $('#metricWrap');
const advancedMobileBtn = $('#advancedMobileBtn');
function isMobile(){ return MOBILE_QUERY.matches; }
/** On phones every column is available (Advanced decides whether the advanced ones are included). */
function mobileColumns(){
  const adv = advancedColumnsOn();
  return COLUMN_DEFS.filter(col => !ADVANCED_COLUMN_IDS.includes(col.id) || adv);
}
function metricOptions(){ return mobileColumns().filter(col => col.numeric); }
function mobileMetric(){
  let id = 'gain';
  try{ id = localStorage.getItem(METRIC_KEY) || 'gain'; }catch(e){}
  return metricOptions().find(col => col.id === id) || COLUMN_DEFS.find(col => col.id === 'gain');
}
function metricLabel(col){ return col.id === 'total' ? 'Value' : (col.id === 'current' ? 'Guide Price' : (col.id === 'live' ? 'Live Price' : (col.menu || col.label))); }
/** Compact header text for the phone table, so long names ("Portfolio Allocation (%)") never widen the table. */
function mobileHeaderLabel(col){
  if(col.id === 'liveBuy') return 'Instant Buy';
  if(col.id === 'liveSell') return 'Instant Sell';
  if(col.id === 'allocation') return 'Allocation';
  if(col.id === 'total') return 'Value';
  if(col.id === 'current') return 'Guide Price';
  return col.label;
}
function setMobileMetric(id){
  try{ localStorage.setItem(METRIC_KEY, id); }catch(e){}
  closeMetricMenu();
  render();
}
function closeMetricMenu(){
  metricMenu.hidden = true;
  metricBtn.setAttribute('aria-expanded', 'false');
}
function buildMetricMenu(){
  const current = mobileMetric();
  metricMenu.replaceChildren(el('div', 'menu-note', 'Show in the second column'));
  metricOptions().forEach(col => {
    const b = el('button', null, metricLabel(col));
    b.type = 'button';
    b.setAttribute('role', 'menuitemradio');
    b.setAttribute('aria-checked', col.id === current.id ? 'true' : 'false');
    b.dataset.metric = col.id;
    b.addEventListener('click', (e) => { e.stopPropagation(); setMobileMetric(col.id); });
    metricMenu.appendChild(b);
  });
}
metricBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = metricMenu.hidden;
  closeExport();
  closeColumns();
  closeRowMenu();
  if(open) buildMetricMenu();
  metricMenu.hidden = !open;
  metricBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
});
advancedMobileBtn.addEventListener('click', () => setAdvanced(!advancedColumnsOn()));
document.addEventListener('click', (e) => { if(!metricWrap.contains(e.target)) closeMetricMenu(); });
document.addEventListener('keydown', (e) => { if(e.key === 'Escape') closeMetricMenu(); });
MOBILE_QUERY.addEventListener('change', () => { closeMetricMenu(); closeRowMenu(); render(); });

function detailActions(p){
  const bar = el('div', 'detail-actions');
  const edit = el('button', 'btn', 'Edit');
  edit.type = 'button';
  edit.addEventListener('click', (e) => { e.stopPropagation(); if(sync.ensureCanEdit()) openEdit(p); });
  bar.appendChild(edit);
  const hist = historyCache.get(p.name);
  if(hist && hist.points && hist.points.length){
    const h = el('button', 'btn', 'Price history');
    h.type = 'button';
    h.addEventListener('click', (e) => { e.stopPropagation(); openHistory(p); });
    bar.appendChild(h);
  }
  const remove = el('button', 'btn btn-danger', 'Remove');
  remove.type = 'button';
  remove.setAttribute('aria-label', 'Remove ' + p.name);
  remove.addEventListener('click', (e) => {
    e.stopPropagation();
    if(!sync.ensureCanEdit()) return;
    // Inline confirm (a floating menu would close as soon as the phone scrolls).
    const note = el('span', 'detail-confirm', 'Remove ' + p.name + ' from the ledger?');
    const yes = el('button', 'btn btn-danger', 'Confirm remove');
    yes.type = 'button';
    yes.addEventListener('click', (ev) => { ev.stopPropagation(); removeItem(p.name); });
    const no = el('button', 'btn', 'Cancel');
    no.type = 'button';
    no.addEventListener('click', (ev) => { ev.stopPropagation(); bar.replaceWith(detailActions(p)); });
    bar.replaceChildren(note, yes, no);
    yes.focus();
  });
  bar.appendChild(remove);
  return bar;
}
function renderMobileTable(){
  const totals = portfolioTotals();
  const metric = mobileMetric();
  metricBtnLabel.textContent = metricLabel(metric);
  const adv = advancedColumnsOn();
  advancedMobileBtn.setAttribute('aria-pressed', adv ? 'true' : 'false');
  const headRow = document.createElement('tr');
  headRow.appendChild(headerCell({ id: 'item', label: 'Item', numeric: false, sortKey: 'name' }));
  const metricHead = headerCell({ ...metric, label: mobileHeaderLabel(metric) });
  if(metric.menu) metricHead.querySelector('button').title = metricLabel(metric);
  // The chosen second column is always shown on phones. Without this, columns tagged
  // col-extra (everything except Value and Gain / Loss) are hidden by the ≤760px rule
  // ".ledger .col-extra{display:none}", so their header could not be tapped to sort.
  metricHead.classList.remove('col-extra');
  metricHead.classList.add('col-keep');
  headRow.appendChild(metricHead);
  itemsHead.replaceChildren(headRow);
  const details = mobileColumns();
  const sorted = portfolio.slice().sort((a, b) => compareItems(a, b, totals.total));
  const body = document.createDocumentFragment();
  sorted.forEach(p => {
    const tr = document.createElement('tr');
    const pending = sync.getState().pendingIds[p.name.toLowerCase()] || sync.getState().pendingIds['*import*'];
    tr.className = 'item-row' + (expanded.has(p.name) ? ' is-open' : '') + (pending ? ' is-pending' : '');
    tr.dataset.item = p.name;
    tr.appendChild(itemCell(p, true));
    const td = dataCell(metric, p, totals.total);
    td.classList.remove('col-extra');
    td.classList.add('col-keep');
    tr.appendChild(td);
    tr.addEventListener('click', (e) => {
      if(e.target.closest('button, a, input')) return;
      toggleExpanded(p.name);
    });
    body.appendChild(tr);
    const detail = detailRow(p, details, 2, totals.total);
    detail.querySelector('td').appendChild(detailActions(p));
    body.appendChild(detail);
  });
  itemsBody.replaceChildren(body);
  const hasItems = portfolio.length > 0;
  tableWrap.hidden = !hasItems;
  tableTools.hidden = !hasItems;
  emptyState.hidden = hasItems;
}

function renderTable(){
  const ledgerTable = itemsHead.closest('table');
  ledgerTable.classList.toggle('is-mobile', isMobile());
  if(isMobile()){
    renderMobileTable();
    return;
  }
  tableTools.hidden = true;
  const cols = visibleColumns();
  const totals = portfolioTotals();
  const headRow = document.createElement('tr');
  headRow.appendChild(headerCell({ id: 'item', label: 'Item', numeric: false, sortKey: 'name' }));
  cols.forEach(col => headRow.appendChild(headerCell(col)));
  headRow.appendChild(headerCell({ id: 'actions', label: 'Actions', numeric: false }));
  itemsHead.replaceChildren(headRow);

  const extras = cols.filter(col => col.id !== 'total' && col.id !== 'gain');
  const sorted = portfolio.slice().sort((a, b) => compareItems(a, b, totals.total));
  const body = document.createDocumentFragment();
  sorted.forEach(p => {
    const tr = document.createElement('tr');
    tr.className = 'item-row' + (expanded.has(p.name) ? ' is-open' : '') + (sync.getState().pendingIds[p.name.toLowerCase()] || sync.getState().pendingIds['*import*'] ? ' is-pending' : '');
    tr.dataset.item = p.name;
    tr.appendChild(itemCell(p, extras.length > 0));
    cols.forEach(col => tr.appendChild(dataCell(col, p, totals.total)));
    tr.appendChild(actionsCell(p));
    if(extras.length){
      tr.addEventListener('click', (e) => {
        if(!window.matchMedia('(max-width: 760px)').matches) return;
        if(e.target.closest('button, a, input')) return;
        toggleExpanded(p.name);
      });
    }
    body.appendChild(tr);
    if(extras.length) body.appendChild(detailRow(p, extras, cols.length + 2, totals.total));
  });
  itemsBody.replaceChildren(body);
  const hasItems = portfolio.length > 0;
  tableWrap.hidden = !hasItems;
  emptyState.hidden = hasItems;
}
function render(){
  renderLiveToggle();
  updateSummary();
  updateUpdatedLabel();
  if(!rowMenu.hidden){
    renderQueued = true;
    return;
  }
  renderQueued = false;
  renderTable();
}
let renderScheduled = false;
function scheduleRender(){
  if(renderScheduled) return;
  renderScheduled = true;
  requestAnimationFrame(() => {
    renderScheduled = false;
    render();
  });
}

function lotSummary(p){
  return itemLots(p).slice().sort((a, b) => Date.parse(a.dateAdded) - Date.parse(b.dateAdded)).map(lot => {
    return formatDate(lot.dateAdded) + ' · ' + exactGp(lot.priceAtAdd) + ' × ' + lot.qty;
  }).join('\n');
}
/* ---------------- Dropbox sync UI ---------------- */
const syncStatusBtn = $('#syncStatus');
const syncStatusText = $('#syncStatusText');
const signInBtn = $('#signInBtn');
const accountWrap = $('#accountWrap');
const accountBtn = $('#accountBtn');
const accountMenu = $('#accountMenu');
const accountNameEl = $('#accountName');
const accountInfo = $('#accountInfo');
const readonlyNote = $('#readonlyNote');
const toastsEl = $('#toasts');
const importFile = $('#importFile');

const PHASE_LABELS = {
  unconfigured: ['Sync not set up', 'err'],
  'signed-out': ['Read-only', 'warn'],
  syncing: ['Syncing…', 'busy'],
  synced: ['Synced', 'ok'],
  pulled: ['Updated from Dropbox', 'ok'],
  offline: ['Offline · read-only', 'warn'],
  error: ['Sync problem', 'err']
};
let lastPending = null;
let shownToasts = new Set();
function renderSync(state){
  const [label, tone] = PHASE_LABELS[state.phase] || ['', 'warn'];
  syncStatusText.textContent = label;
  syncStatusBtn.dataset.tone = tone;
  const detail = [state.message, state.error].filter(Boolean).join(' ');
  syncStatusBtn.title = detail + (state.lastSyncedAt ? ' Last synced ' + new Date(state.lastSyncedAt).toLocaleString() + '.' : '');
  signInBtn.hidden = state.isSignedIn;
  accountWrap.hidden = !state.isSignedIn;
  readonlyNote.hidden = state.isSignedIn;
  accountNameEl.textContent = state.accountName || 'Dropbox';
  accountInfo.replaceChildren();
  const strong = el('strong', null, state.accountName || 'Dropbox account');
  accountInfo.append(strong, document.createTextNode(state.accountEmail || ''));
  if(state.pendingIds !== lastPending){
    lastPending = state.pendingIds;
    scheduleRender();
  }
  renderToasts(state.toasts);
}
function renderToasts(toasts){
  const ids = new Set(toasts.map(t => t.id));
  toastsEl.querySelectorAll('.toast').forEach(node => { if(!ids.has(Number(node.dataset.id))) node.remove(); });
  toasts.forEach(toast => {
    if(toastsEl.querySelector('[data-id="' + toast.id + '"]')) return;
    const node = el('div', 'toast');
    node.dataset.id = String(toast.id);
    node.dataset.tone = toast.tone;
    node.setAttribute('role', toast.tone === 'error' ? 'alert' : 'status');
    node.appendChild(el('p', null, toast.message));
    if(toast.actionLabel && toast.action){
      const action = el('button', 'btn btn-gold', toast.actionLabel);
      action.type = 'button';
      action.addEventListener('click', () => { sync.dismissToast(toast.id); toast.action(); });
      node.appendChild(action);
    }
    const close = el('button', 'toast-close', '×');
    close.type = 'button';
    close.setAttribute('aria-label', 'Dismiss');
    close.addEventListener('click', () => sync.dismissToast(toast.id));
    node.appendChild(close);
    toastsEl.appendChild(node);
    if(!shownToasts.has(toast.id)){
      shownToasts.add(toast.id);
      // Errors with an action stay until dismissed; the rest fade out on their own.
      if(!(toast.tone === 'error' && toast.action)) setTimeout(() => sync.dismissToast(toast.id), 5000);
    }
  });
}
function closeAccount(){
  accountMenu.hidden = true;
  accountBtn.setAttribute('aria-expanded', 'false');
}
signInBtn.addEventListener('click', () => sync.signIn());
$('#readonlySignIn').addEventListener('click', () => sync.signIn());
syncStatusBtn.addEventListener('click', () => {
  const s = sync.getState();
  if(s.isSignedIn) sync.checkForUpdates('manual');
  else sync.signIn();
});
accountBtn.addEventListener('click', (e) => {
  e.stopPropagation();
  const open = accountMenu.hidden;
  closeExport();
  closeColumns();
  accountMenu.hidden = !open;
  accountBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
});
$('#syncNowBtn').addEventListener('click', () => { closeAccount(); sync.checkForUpdates('manual'); });
$('#signOutBtn').addEventListener('click', () => { closeAccount(); sync.signOut(); });
document.addEventListener('click', (e) => { if(!accountWrap.contains(e.target)) closeAccount(); });
document.addEventListener('keydown', (e) => { if(e.key === 'Escape') closeAccount(); });
// Pull the latest copy before an edit starts.
itemNameInput.addEventListener('focus', () => { if(sync.canEdit()) sync.checkForUpdates('edit'); });

function startImport(){
  if(!sync.ensureCanEdit()) return;
  importFile.value = '';
  importFile.click();
}
importFile.addEventListener('change', async () => {
  const file = importFile.files && importFile.files[0];
  if(!file) return;
  try{
    const parsed = JSON.parse(await file.text());
    const items = normalizeItems(Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []));
    if(!items.length){
      sync.pushToast({ tone: 'error', message: 'That file has no Rares Ledger items in it.' });
      return;
    }
    if(sync.commit({ type: 'importItems', items })){
      sync.pushToast({ tone: 'success', message: 'Importing ' + items.length + ' item' + (items.length === 1 ? '' : 's') + '… buys already in the ledger are skipped.' });
      refreshAll();
    }
  }catch(e){
    sync.pushToast({ tone: 'error', message: 'Could not read that file as JSON.' });
  }
});

sync.subscribe(renderSync);
let knownNames = '';
sync.onDocument(() => {
  loadPortfolio();
  scheduleRender();
  const namesNow = portfolio.map(p => p.name).sort().join('|');
  if(namesNow !== knownNames){
    knownNames = namesNow;
    refreshHistories();
    if(liveData && liveData.all) portfolio.forEach(p => { if(p.id != null && liveData.all[String(p.id)]) liveData.data[String(p.id)] = liveData.all[String(p.id)]; });
    else fetchLive(true);
  }
});

/* ---- Live price toggle ---- */
const liveToggle = $('#liveToggle');
const liveNote = $('#liveNote');
const staleSummary = $('#staleSummary');
function renderLiveToggle(){
  const on = useLiveBasis();
  liveToggle.setAttribute('aria-checked', on ? 'true' : 'false');
  document.body.classList.toggle('basis-live', on);
  const missing = portfolio.filter(p => !livePrice(p)).length;
  let note = on ? 'Value and gain use live GE trades' : 'Value and gain use the GE guide price';
  if(liveData && liveData.fetchedAt) note += ' · live updated ' + agoText(liveData.fetchedAt);
  if(on && missing) note += ' · ' + missing + ' without live data use guide';
  liveNote.textContent = note;
  const stale = on ? portfolio.filter(p => { const l = liveFor(p); return l && isLiveStale(l); }).length : 0;
  staleSummary.hidden = !stale;
  staleSummary.textContent = stale ? stale + ' stale' : '';
  if(stale) staleSummary.title = stale + (stale === 1 ? ' item has' : ' items have') + ' no GE trade in over ' + LIVE_STALE_DAYS + ' days; live price kept';
}
liveToggle.addEventListener('click', () => {
  try{ localStorage.setItem(BASIS_KEY, useLiveBasis() ? 'guide' : 'live'); }catch(e){}
  if(useLiveBasis()) fetchLive(false);
  render();
});
setInterval(() => { if(document.visibilityState === 'visible' && portfolio.length) fetchLive(false); }, LIVE_TTL);
document.addEventListener('visibilitychange', () => { if(document.visibilityState === 'visible' && portfolio.length) fetchLive(false); });

function init(){
  loadPortfolio();
  knownNames = portfolio.map(p => p.name).sort().join('|');
  prefs = loadPrefs();
  sortState = { key: prefs.sortKey, dir: prefs.sortDir };
  if(prefs.migrated){
    delete prefs.migrated;
    savePrefs();
  }
  syncAdvancedButton();
  buildColumnMenu();
  setAdderOpen(portfolio.length === 0);
  render();
  renderSync(sync.getState());
  if(portfolio.length > 0) refreshAll();
  else fetchLive(false);
  sync.start().then(() => {
    // Prices for items that arrived from Dropbox.
    if(portfolio.some(p => !num(p.priceNow))) refreshAll();
  });
}
init();
