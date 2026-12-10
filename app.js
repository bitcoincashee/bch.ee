/* ===========================
   BCH Parasite Pool — App
   =========================== */

const API_BASE = 'https://para.bch.ee';
const EXPLORER_BLOCK_URL = 'https://bchexplorer.cash/block';
const CHART_URL = 'https://poolstats.solochance.org/para-bch.json';

// ── Disclaimer ───────────────────────────────────────────

const DISCLAIMER_HTML = `
  <span class="disclaimer-icon">⚠️</span>
  <div>
    <strong>Disclaimer</strong>
    <p>Participation in Bitcoin Cash mining, including through bch.ee Parasite Pool, which is still considered in beta testing, involves risks such as market volatility, hardware failure, and changes in network difficulty. bch.ee Parasite Pool is in beta and <span class="disclaimer-block-clause">has not yet found a block</span>; there is no assurance of future block discoveries or payouts. Users should exercise caution and consider their financial situation before engaging in mining activities.</p>
    <p style="margin-top:.75rem">bch.ee Parasite Pool shall not be held responsible for any losses, missed payouts, technical failures, or interruptions of service of any kind.</p>
  </div>
`;

document.querySelectorAll('.disclaimer-placeholder').forEach(el => {
  el.className = 'disclaimer';
  el.innerHTML = DISCLAIMER_HTML;
});

// Filled in once the live found-blocks count loads (see loadPoolStats) —
// starts as the "beta, nothing found yet" wording so it's never wrong
// before that first fetch resolves, on a pool that in fact hasn't found one.
function updateDisclaimerBlockCount(count) {
  const clause = count > 0
    ? `has found ${count} block${count === 1 ? '' : 's'} so far`
    : 'has not yet found a block';
  document.querySelectorAll('.disclaimer-block-clause').forEach(el => { el.textContent = clause; });
}

// ── pool.work (payout membership for this round) ─

let poolWorkCache   = null;
let poolWorkPromise = null;

function getPoolWork() {
  if (poolWorkCache) return Promise.resolve(poolWorkCache);
  if (!poolWorkPromise) {
    poolWorkPromise = fetch(`${API_BASE}/pool/pool.work`, { cache: 'no-cache' })
      .then(r => r.ok ? r.json() : null)
      .then(w => { poolWorkCache = w; return w; })
      .catch(() => null);
  }
  return poolWorkPromise;
}

// ── pool/blocks/ (found blocks) ──────────────────────────────
// /pool/blocks/ is an nginx autoindex JSON listing of one file per found
// block, named "<height>.confirmed" or "<height>.unconfirmed". The listing
// itself carries no block data — each file has to be fetched separately for
// its hash/finder/time.

let foundBlocksPromise = null;

function parseBlockEntry(entry) {
  const m = /^(\d+)\.(confirmed|unconfirmed)$/.exec(entry.name ?? '');
  if (!m) return null;
  return { name: entry.name, height: parseInt(m[1], 10), confirmed: m[2] === 'confirmed' };
}

// Not cached beyond de-duping simultaneous callers — loadPoolStats() polls
// this every 30s for the home page's live block count, so a persistent
// cache would freeze that count at whatever it read on the first load.
function getFoundBlocks() {
  if (!foundBlocksPromise) {
    foundBlocksPromise = fetch(`${API_BASE}/pool/blocks/`, { cache: 'no-cache' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(entries => (Array.isArray(entries) ? entries : [])
        .filter(e => e.type === 'file')
        .map(parseBlockEntry)
        .filter(Boolean)
        .sort((a, b) => a.height - b.height))
      .finally(() => { foundBlocksPromise = null; });
  }
  return foundBlocksPromise;
}

const blockDetailsCache = new Map();

// Resolves to the entry merged with its file's fields, or to the bare entry
// if the file couldn't be loaded. Only successes stay cached: a failure is
// dropped so the next caller tries again (the Home page asks every 30s, for
// its chart markers and Last Block card, so one network blip would
// otherwise leave them without that block for the rest of the visit).
function getBlockDetails(entry) {
  if (!blockDetailsCache.has(entry.name)) {
    blockDetailsCache.set(entry.name, fetch(`${API_BASE}/pool/blocks/${entry.name}`, { cache: 'no-cache' })
      .then(r => {
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        return r.json();
      })
      .then(data => ({ ...entry, ...data }))
      .catch(() => {
        blockDetailsCache.delete(entry.name);
        return entry;
      }));
  }
  return blockDetailsCache.get(entry.name);
}

// getBlockDetails() for many blocks: one promise per block of `entries`
// (getFoundBlocks()'s list, oldest first), newest block first. That's also
// the order they're requested in, and it matters: the API host speaks
// HTTP/1.1, so a browser fetches only 6 files at a time from it, and the
// newest blocks are the ones shown first (the top of the Blocks list, the
// Last Block card). Oldest first, those would sit waiting behind the rest.
function requestBlockDetails(entries) {
  return [...entries].reverse().map(getBlockDetails);
}

// The same, as one promise for all of them, in `entries`' own order
async function getBlockDetailsNewestFirst(entries) {
  return (await Promise.all(requestBlockDetails(entries))).reverse();
}

// A block file's solve time (unix seconds), from whichever field it carries
function blockTime(b) {
  return b.time ?? b.createdate ?? b.timestamp;
}

// The address that found a block ('' if its file doesn't say). The
// "solvedby" fallback is "<address>.<worker>": keep just the address, so it
// matches the keys of the file's "payouts" map.
function blockFinderAddress(b) {
  return (b.finder_address ?? b.solvedby ?? '').split('.')[0];
}

// ── State ────────────────────────────────────────────────

let poolLns          = null;  // total pool shares (herp) — set when pool stats load
let poolReward       = null;  // actual block reward from API
let userPayoutFinder = null;  // BCH payout if user finds block
let userPayoutShare  = null;  // BCH payout if someone else finds block
let bchPrice         = null;  // BCH price in USD
let currentEffort    = null;  // the round in progress: its effort so far, in % (pool.status "diff"); null while unknown
let foundBlockCount  = null;  // how many blocks the pool has found, as of the latest poll
let effortForecasts  = { blockCount: 0, cards: [] }; // the Blocks page's average cards' "Next will be…" rows (see renderEffortForecasts())
let blocksLoaded     = false;
let blocksLoading    = false; // loadBlocks() is at work: a second call would only repeat it
let hallOfFameLoading = false; // the same, for loadHallOfFame()
let bestSharesLoaded = false;
let lastLookupAddr    = null; // guards against routeFromHash() re-triggering doLookup()

// addrInput/lookupBtn/FINDER_CAPTION/SHARE_CAPTION are declared here (ahead
// of where they'd naturally sit further down) because routeFromHash() below
// runs synchronously at script load and — via a "#mystats/<address>" deep
// link — can call doLookup(), which reads all four. Declaring them later
// left them in their temporal dead zone at that point, throwing a
// ReferenceError.
const lookupBtn = document.getElementById('lookup-btn');
const addrInput = document.getElementById('address-input');
const FINDER_CAPTION = '1 BCH bonus + your share';
const SHARE_CAPTION  = 'your proportional share only';

// ── Navigation ──────────────────────────────────────────

const navBtns = document.querySelectorAll('.nav-btn');
const sections = document.querySelectorAll('.section');
const VALID_SECTIONS = ['home', 'connect', 'mystats', 'blocks', 'halloffame', 'bestshares', 'faq'];

// Reassigned once the chart module below finishes initializing. showSection()
// runs synchronously during the initial routeFromHash() call, which happens
// before that module's `let`/`const` declarations further down the script
// have executed — referencing it here directly would throw (temporal dead
// zone) and abort the rest of the script. This indirection stays a no-op
// until the chart module is ready, then re-renders on later (post-load)
// navigations whenever Home is shown again.
let refreshPoolChartOnShow = () => {};

// Reassigned once loadBestShares() sets up its render closure. bchPrice is
// fetched via a separate, slower round-trip (pool.status, then a second hop
// to api.solochance.org) than the Best Shares rows themselves — a direct
// deep link to #bestshares can finish painting every row before that price
// arrives, and since renderBestSharesBody() only reruns when a row's own
// data changes, those USD sublines would otherwise never appear even after
// bchPrice is set. Called from loadDailyLuck() once the price lands.
let refreshBestSharesUsd = () => {};

function showSection(id) {
  sections.forEach(s => s.classList.toggle('active', s.id === id));
  navBtns.forEach(b => b.classList.toggle('active', b.dataset.section === id));
  if (id === 'blocks') loadBlocks();
  if (id === 'halloffame') loadHallOfFame();
  if (id === 'bestshares') loadBestShares();
  if (id === 'home') refreshPoolChartOnShow();
}

// Navigating always goes through the URL hash, so the current section is
// always copyable and survives a reload. Setting the same hash again
// wouldn't fire 'hashchange', so show directly.
function navigateTo(id) {
  const current = location.hash.replace('#', '').split('/')[0] || 'home';
  if (current === id) showSection(id);
  else location.hash = id;
}

navBtns.forEach(btn => {
  btn.addEventListener('click', () => navigateTo(btn.dataset.section));
});

// Handle hash-based navigation
function routeFromHash() {
  const raw = location.hash.replace('#', '') || 'home';
  const [id, rest] = raw.split('/');
  const section = VALID_SECTIONS.includes(id) ? id : 'home';

  // The Blocks list had numbered pages once, and put the page in the URL
  // ("#blocks/2"). Such a link still opens the list, now all on one page,
  // and drops the number.
  if (section === 'blocks' && rest) history.replaceState(null, '', '#blocks');

  // "#mystats/<address>" deep-links straight into a lookup. Using
  // getElementById here (instead of the addrInput const) since this can run
  // before that const's declaration further down the file has executed.
  if (section === 'mystats' && rest) {
    const addr = decodeURIComponent(rest);
    if (addr && addr !== lastLookupAddr) {
      document.getElementById('address-input').value = addr;
      doLookup();
    }
  }

  showSection(section);
}
window.addEventListener('hashchange', routeFromHash);
routeFromHash();

// ── Config tabs ──────────────────────────────────────────

document.querySelectorAll('.tab-btn').forEach(btn => {
  btn.addEventListener('click', () => {
    const tab = btn.dataset.tab;
    const card = btn.closest('.card');
    card.querySelectorAll('.tab-btn').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
    card.querySelectorAll('.config-block').forEach(block => {
      block.classList.toggle('active', block.id === `tab-${tab}`);
    });
  });
});

// FAQ internal nav buttons
document.querySelectorAll('.faq-link-btn').forEach(btn => {
  btn.addEventListener('click', () => navigateTo(btn.dataset.section));
});

// Make Bitaxe / Avalon / NiceHash inputs selectable for easy copy
document.querySelectorAll('.bitaxe-field input, .avalon-field input, .braiins-field input, .nicehash-field input').forEach(input => {
  input.addEventListener('click', () => input.select());
});

// ── Pool Stats ──────────────────────────────────────────

function hashrateToHps(str) {
  if (str == null) return 0;
  if (typeof str === 'number') return str;
  const match = String(str).match(/^([\d.]+)\s*([KMGTP]?)$/i);
  if (!match) return 0;
  const units = { '': 1, 'K': 1e3, 'M': 1e6, 'G': 1e9, 'T': 1e12, 'P': 1e15 };
  return parseFloat(match[1]) * (units[match[2].toUpperCase()] ?? 1);
}

function parseHashrateStr(str) {
  if (str == null) return '—';
  const hps = hashrateToHps(str);
  return hps > 0 ? formatHashrate(hps) : '0 H/s';
}

function formatHashrate(hps) {
  if (hps == null || isNaN(hps)) return '—';
  if (hps >= 1e18) return (hps / 1e18).toFixed(2) + ' EH/s';
  if (hps >= 1e15) return (hps / 1e15).toFixed(2) + ' PH/s';
  if (hps >= 1e12) return (hps / 1e12).toFixed(2) + ' TH/s';
  if (hps >= 1e9)  return (hps / 1e9).toFixed(2)  + ' GH/s';
  if (hps >= 1e6)  return (hps / 1e6).toFixed(2)  + ' MH/s';
  if (hps >= 1e3)  return (hps / 1e3).toFixed(2)  + ' KH/s';
  return hps.toFixed(0) + ' H/s';
}

function formatDiffCompact(n) {
  if (n == null || isNaN(n)) return '—';
  if (n >= 1e12) return (n / 1e12).toFixed(2) + 'T';
  if (n >= 1e9)  return (n / 1e9).toFixed(2)  + 'G';
  if (n >= 1e6)  return (n / 1e6).toFixed(2)  + 'M';
  if (n >= 1e3)  return (n / 1e3).toFixed(2)  + 'K';
  return n.toFixed(0);
}

// "45 seconds ago", "12 minutes ago", "3 hours ago", "54 days ago". Days
// are the largest unit on purpose (unlike relativeTime(), which goes on to
// weeks/months), so a long wait for a block reads as an exact day count.
function formatTimeAgo(ts) {
  const secs = Math.max(0, Math.floor(Date.now() / 1000 - ts));
  const [n, unit] =
    secs < 60    ? [secs, 'second'] :
    secs < 3600  ? [Math.floor(secs / 60), 'minute'] :
    secs < 86400 ? [Math.floor(secs / 3600), 'hour'] :
                   [Math.floor(secs / 86400), 'day'];
  return `${n} ${unit}${n === 1 ? '' : 's'} ago`;
}

function setStatValue(id, value) {
  const el = document.getElementById(id);
  if (!el) return;
  const valEl = el.querySelector('.stat-value');
  if (valEl) {
    valEl.textContent = value;
    valEl.classList.remove('skeleton');
  }
}

// pool.status, for the Home page's cards and the Best Shares page. The API
// returns several JSON objects, one per line, merged here into one. Throws
// on an HTTP error, rather than letting an error page parse as an empty
// status that every caller would then render as if it were real.
async function fetchPoolStatus() {
  const resp = await fetch(`${API_BASE}/pool/pool.status`, { cache: 'no-cache' });
  if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
  const pool = {};
  (await resp.text()).trim().split('\n').forEach(line => {
    try { Object.assign(pool, JSON.parse(line)); } catch {}
  });
  return pool;
}

// pool.status carries no network difficulty of its own, but its "diff" is
// this round's accepted shares as a % of it, so it can be worked back out.
// null when there's nothing to work from yet.
function networkDiffFromPoolStatus(pool) {
  const diffPercent = parseFloat(pool.diff);
  const accepted    = Number(pool.accepted);
  return diffPercent > 0 && accepted > 0 ? accepted / (diffPercent / 100) : null;
}

async function loadPoolStats() {
  try {
    const pool = await fetchPoolStatus();

    setStatValue('stat-hashrate', parseHashrateStr(pool.hashrate5m ?? pool.hashrate1m));
    setStatValue('stat-workers',  pool.Workers  ?? pool.workers  ?? '—');
    setStatValue('stat-bestshare', formatDiffCompact(pool.bestshare));
    updateBestShareTarget(pool);
    getFoundBlocks()
      .then(blocks => {
        setStatValue('stat-blocks', blocks.length);
        foundBlockCount = blocks.length;
        renderEffortForecasts();
        updateDisclaimerBlockCount(blocks.length);
        // Piggyback the chart's block markers and the Last Block card on
        // this same poll rather than running a second, independent poll of
        // the same (uncached) listing.
        updateChartBlocks(blocks);
        updateLastBlockCard(blocks);
      })
      .catch(() => setStatValue('stat-blocks', pool.blocks ?? 0));

    const effort = parseFloat(pool.diff ?? pool.difficulty);
    setStatValue('stat-effort', effort > 0 ? effort + '%' : '< 0.01%');
    setCurrentEffort(effort);

    poolLns    = pool.herp ?? pool.lns ?? pool.shares ?? null;
    poolReward = pool.reward ?? null;

    const hashrate = pool.hashrate5m ?? pool.hashrate1m;
    if (hashrateToHps(hashrate)) loadDailyLuck(hashrate);

    document.getElementById('pool-status-banner').classList.add('hidden');

  } catch (err) {
    console.warn('Pool status unavailable:', err.message);
    showPoolWarming();
  }
}

function showPoolWarming() {
  document.getElementById('pool-status-banner').classList.remove('hidden');
  // Last Block first: stop its 1s ticker before the loop below blanks it,
  // or the ticker would write the stale "… ago" straight back in
  lastBlockTime = null;
  document.getElementById('stat-lastblock-sub')?.classList.add('hidden');
  ['stat-hashrate','stat-workers','stat-blocks','stat-lastblock','stat-bestshare','stat-effort','stat-luck','stat-pool-chance-day','stat-pool-chance-week','stat-pool-chance-month'].forEach(id => {
    const el = document.getElementById(id);
    if (el) {
      const v = el.querySelector('.stat-value');
      if (v) { v.textContent = '—'; v.classList.add('skeleton'); }
    }
  });
  setCurrentEffort(NaN);
  updateBestShareTarget({});
}

// Newest found block's solve time (unix seconds) for the Last Block card;
// null until known, which also keeps the ticker below from writing.
let lastBlockTime = null;

// The Last Block card: how long ago the newest found block was, and its
// height linking to the Blocks page. `blocks` is getFoundBlocks()'s list,
// oldest first; its file is usually already cached by the chart's block
// markers, so this costs no extra request.
async function updateLastBlockCard(blocks) {
  const sub  = document.getElementById('stat-lastblock-sub');
  const link = document.getElementById('stat-lastblock-link');
  const latest = blocks[blocks.length - 1];
  if (!latest) {
    lastBlockTime = null;
    setStatValue('stat-lastblock', 'None yet');
    sub.classList.add('hidden');
    return;
  }
  const t = Number(blockTime(await getBlockDetails(latest)));
  lastBlockTime = t > 0 ? t : null;
  renderLastBlockAgo();
  link.textContent = '#' + latest.height;
  sub.classList.remove('hidden');
}

function renderLastBlockAgo() {
  if (lastBlockTime == null) return;
  setStatValue('stat-lastblock', formatTimeAgo(lastBlockTime));
  document.querySelector('#stat-lastblock .stat-value').title = formatBlockTimestamp(lastBlockTime);
}

// Every second, so a fresh block's "… seconds ago" counts up live rather
// than jumping in 30s steps with the pool-stats poll
setInterval(renderLastBlockAgo, 1000);

// Same route as the nav buttons, then back to the top: the card sits
// mid-page, and switching sections alone would keep that scroll position.
// Modified clicks (new tab/window) fall through to the plain href.
document.getElementById('stat-lastblock-link').addEventListener('click', e => {
  if (e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
  e.preventDefault();
  navigateTo('blocks');
  window.scrollTo({ top: 0, behavior: 'instant' });
});

// "83.73% of 571.09G target" under the Best Share card's value. "diff" only
// has 2 decimals, so under 1% effort (e.g. in the hours after a found block
// resets the round) the worked-out target could be off by more than ±0.5%,
// and by far more at the very start — the line stays hidden until then.
function updateBestShareTarget(pool) {
  const el = document.getElementById('stat-bestshare-target');
  if (!el) return;
  const target = networkDiffFromPoolStatus(pool);
  const best   = Number(pool.bestshare);
  const show   = target != null && parseFloat(pool.diff) >= 1 && best >= 0;
  if (show) el.textContent = `${(best / target * 100).toFixed(2)}% of ${formatDiffCompact(target)} target`;
  el.classList.toggle('hidden', !show);
}

// The round in progress has a new effort so far, in % (NaN: unknown). Kept
// in currentEffort, for everything that follows it live: Home's Current
// Effort card and the Blocks page's average cards.
function setCurrentEffort(effort) {
  currentEffort = Number.isFinite(effort) ? Math.max(effort, 0) : null;
  updateCurrentEffortTier();
  renderEffortForecasts();
}

// The live round's effort tier so far, named like a found block's (see
// EFFORT_TIERS) — hidden while the effort is unknown.
function updateCurrentEffortTier() {
  const tierEl  = document.getElementById('stat-effort-tier');
  const valueEl = document.querySelector('#stat-effort .stat-value');
  if (!tierEl || !valueEl) return;
  const known = currentEffort != null;
  if (known) fillEffortTier(tierEl, currentEffort);
  tierEl.classList.toggle('hidden', !known);
  valueEl.classList.toggle('effort-unlucky', known && currentEffort >= 100);
}

async function loadDailyLuck(poolHps) {
  try {
    const thps = hashrateToHps(poolHps) / 1e12;
    const url  = `https://api.solochance.org/getSoloChanceCalculations?currency=BCH&hashrate=${thps.toFixed(6)}&hashrateUnit=TH`;
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) return;
    const d = await resp.json();

    // Expected blocks per day = pool share of network * 144 blocks/day
    const blocksPerDay = d.currentHashrate / d.networkHashrate * 144;

    let display;
    if (blocksPerDay >= 10) {
      display = blocksPerDay.toFixed(0) + ' / day';
    } else if (blocksPerDay >= 1) {
      display = blocksPerDay.toFixed(1) + ' / day';
    } else {
      const days = 1 / blocksPerDay;
      if (days < 2)       display = (days * 24).toFixed(1) + ' hr avg';
      else if (days < 60) display = days.toFixed(1) + ' day avg';
      else                display = (days / 30).toFixed(1) + ' mo avg';
    }

    setStatValue('stat-luck', display);
    setStatValue('stat-pool-chance-day',   d.dayChanceText   ?? '—');
    setStatValue('stat-pool-chance-week',  d.weekChanceText  ?? '—');
    setStatValue('stat-pool-chance-month', d.monthChanceText ?? '—');

    if (d.price != null) {
      bchPrice = d.price;
      const priceEl = document.querySelector('#stat-price .stat-value');
      if (priceEl) {
        priceEl.textContent = '$' + d.price.toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
        priceEl.classList.remove('skeleton');
      }
      renderPayoutBreakdown();
      refreshBestSharesUsd();
    }

    if (d.networkHashrate != null) {
      setStatValue('stat-nethash', formatHashrate(d.networkHashrate));
    }

  } catch (e) {
    console.warn('Daily luck unavailable:', e.message);
  }
}

loadPoolStats();
// Refresh every 30 seconds
setInterval(loadPoolStats, 30_000);

// ── Hashrate & Workers chart ──────────────────────────────

const chartSvg         = document.getElementById('pool-chart-svg');
const chartMessage     = document.getElementById('pool-chart-message');
const chartTooltip     = document.getElementById('pool-chart-tooltip');
const chartWrap        = document.getElementById('pool-chart-wrap');
const chartWindowEl    = document.getElementById('chart-window');
const chartCard        = document.querySelector('.chart-card');

const CHART_PAD = { top: 26, right: 46, bottom: 22, left: 50 }; // extra top room for block-height labels
const CHART_MOBILE_BREAKPOINT = '(max-width: 600px)'; // matches style.css's mobile breakpoint
const CHART_WINDOW_MOBILE_MS  = 60 * 60_000;      // 1h on mobile
const CHART_WINDOW_DESKTOP_MS = 3 * 60 * 60_000;  // 3h on desktop

let chartPoints = []; // [{ t: ms, hashrate: hps, workers: n }], oldest first — full, unclamped

function getChartWindowMs() {
  return window.matchMedia(CHART_MOBILE_BREAKPOINT).matches
    ? CHART_WINDOW_MOBILE_MS
    : CHART_WINDOW_DESKTOP_MS;
}

function svgEl(tag, attrs) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const k in attrs) el.setAttribute(k, attrs[k]);
  return el;
}

// Quadratic-through-midpoints spline: each real point becomes a curve
// control point, and the curve passes through the midpoint between each
// consecutive pair. Stays close to the real data (unlike Catmull-Rom, it
// never overshoots on sharp jumps) while rounding off the pointy vertices
// a plain polyline would have at every sample.
function smoothPath(pts) {
  if (pts.length < 3) {
    return 'M' + pts.map(([x, y]) => `${x},${y}`).join(' L ');
  }
  let d = `M ${pts[0][0]},${pts[0][1]}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const [cx, cy] = pts[i];
    const [nx, ny] = pts[i + 1];
    const mx = (cx + nx) / 2;
    const my = (cy + ny) / 2;
    d += ` Q ${cx},${cy} ${mx},${my}`;
  }
  const [lx, ly] = pts[pts.length - 1];
  d += ` L ${lx},${ly}`;
  return d;
}

function formatSpan(ms) {
  const totalMin = Math.max(1, Math.round(ms / 60_000));
  if (totalMin < 60) return `${totalMin}m`;
  const h = Math.floor(totalMin / 60);
  const m = totalMin % 60;
  return m ? `${h}h ${m}m` : `${h}h`;
}

let chartBlocks = []; // [{ height, t: ms, confirmed }] — most recently found blocks

// entries is the (ascending by height) list loadPoolStats() already fetches
// every 30s for the live block count — reused here instead of running a
// second, independent poll of the same (uncached) listing. Only the newest
// entries can fall inside the chart's few-hour window, so only fetch details
// for the tail of the list; getBlockDetails() is cached, so repeat calls
// only fetch details for blocks found since the last poll.
async function updateChartBlocks(entries) {
  try {
    const candidates = entries.slice(-60); // covers a 6h window at mainnet's find rate with margin
    const details = await getBlockDetailsNewestFirst(candidates);
    chartBlocks = details
      .map(b => ({
        height: b.height,
        confirmed: b.confirmed,
        t: blockTime(b) * 1000,
      }))
      .filter(b => Number.isFinite(b.t));
    if (chartPoints.length >= 2) renderPoolChart();
  } catch (e) {
    console.warn('Chart blocks unavailable:', e.message);
  }
}

async function loadPoolChart() {
  try {
    const resp = await fetch(CHART_URL, { cache: 'no-cache' });
    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
    const data = await resp.json();

    chartPoints = (data.points ?? [])
      .map(p => ({
        t: Date.parse(p.capturedAt),
        hashrate: p.hashrate1mHashesPerSec ?? hashrateToHps(p.hashrate1mRaw),
        workers: p.workers ?? 0,
      }))
      .filter(p => !isNaN(p.t))
      .sort((a, b) => a.t - b.t);

    renderPoolChart();
    // Block markers are kept in sync separately, piggybacked on
    // loadPoolStats()'s existing 30s poll of the found-blocks listing —
    // see updateChartBlocks().
  } catch (e) {
    console.warn('Pool chart unavailable:', e.message);
    if (!chartPoints.length) {
      chartSvg.classList.add('hidden');
      chartMessage.classList.remove('hidden');
      chartMessage.textContent = 'Chart unavailable right now — the pool and mining are unaffected.';
    }
  }
}

function renderPoolChart() {
  const windowMs = getChartWindowMs();
  const fullTMax = chartPoints.length ? chartPoints[chartPoints.length - 1].t : 0;
  const cutoff = fullTMax - windowMs;
  const points = chartPoints.filter(p => p.t >= cutoff);

  if (points.length < 2) {
    chartSvg.classList.add('hidden');
    chartMessage.classList.remove('hidden');
    chartMessage.textContent = points.length
      ? 'Gathering chart data — check back in a few minutes. The pool and mining are unaffected.'
      : 'No chart data yet — check back in a few minutes. The pool and mining are unaffected.';
    chartWindowEl.textContent = '';
    return;
  }

  // If the chart is already showing, measure before touching anything else.
  // Mobile browsers can report a transient near-zero box mid-orientation-
  // change (address bar show/hide animation, etc.); committing that size
  // into the viewBox would squash the whole chart into a corner until
  // another resize happens to fire. Bail out and leave the previous render
  // in place — the resize handler's follow-up "settle" pass retries once
  // layout has actually caught up. (This guard is skipped on the very
  // first reveal, where the SVG legitimately measures 0×0 because it's
  // still display:none.)
  const wasVisible = !chartSvg.classList.contains('hidden');
  if (wasVisible) {
    const precheck = chartSvg.getBoundingClientRect();
    if (precheck.width < 50 || precheck.height < 40) return;
  }

  chartMessage.classList.add('hidden');
  chartSvg.classList.remove('hidden');
  chartSvg.innerHTML = '';

  // Match the viewBox to the SVG's actual rendered pixel size so 1 viewBox
  // unit == 1 CSS pixel. Without this, the viewBox aspect ratio (fixed)
  // rarely matches the rendered box's aspect ratio (which varies by screen
  // width), and preserveAspectRatio="none" then scales x and y by different
  // factors — stretching every shape non-uniformly, including <text> glyphs,
  // which is what made axis labels look flattened/squished.
  const rectNow = chartSvg.getBoundingClientRect();
  const vbW = Math.max(Math.round(rectNow.width), 300);
  const vbH = Math.max(Math.round(rectNow.height), 100);
  chartSvg.setAttribute('viewBox', `0 0 ${vbW} ${vbH}`);

  const { top, right, bottom, left } = CHART_PAD;
  const plotW = vbW - left - right;
  const plotH = vbH - top - bottom;

  const tMin = points[0].t;
  const tMax = points[points.length - 1].t;
  const tSpan = Math.max(tMax - tMin, 1);
  chartWindowEl.textContent = `(last ${formatSpan(tSpan)})`;

  const hrMax = Math.max(...points.map(p => p.hashrate), 1) * 1.15;
  const wMax  = Math.max(...points.map(p => p.workers), 1) * 1.3;

  const xPos  = t => left + ((t - tMin) / tSpan) * plotW;
  const yHr   = h => top + plotH - (h / hrMax) * plotH;
  const yW    = w => top + plotH - (w / wMax) * plotH;

  const blocksInRange = chartBlocks.filter(b => b.t >= tMin && b.t <= tMax);

  // Grid lines + axis labels (3 horizontal bands)
  for (let i = 0; i <= 2; i++) {
    const frac = i / 2;
    const yy = top + plotH * frac;
    chartSvg.appendChild(svgEl('line', {
      class: 'grid-line', x1: left, x2: left + plotW, y1: yy, y2: yy,
    }));
    chartSvg.appendChild(svgEl('text', {
      class: 'axis-label', x: left - 6, y: yy + 3, 'text-anchor': 'end',
    })).textContent = formatHashrate(hrMax * (1 - frac));
    chartSvg.appendChild(svgEl('text', {
      class: 'axis-label', x: left + plotW + 6, y: yy + 3, 'text-anchor': 'start',
    })).textContent = Math.round(wMax * (1 - frac));
  }

  // X-axis time labels (start / mid / end)
  [0, 0.5, 1].forEach(frac => {
    const t = tMin + tSpan * frac;
    chartSvg.appendChild(svgEl('text', {
      class: 'axis-label', x: xPos(t), y: vbH - 6,
      'text-anchor': frac === 0 ? 'start' : frac === 1 ? 'end' : 'middle',
    })).textContent = new Date(t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  });

  // Found-block guide lines (subtle vertical reference, drawn behind the data)
  blocksInRange.forEach(b => {
    const bx = xPos(b.t);
    chartSvg.appendChild(svgEl('line', {
      class: 'block-line', x1: bx, x2: bx, y1: top, y2: top + plotH,
    }));
  });

  // Hashrate area + line
  const hrPts = points.map(p => [xPos(p.t), yHr(p.hashrate)]);
  const hrLineD = smoothPath(hrPts);
  const areaD = `${hrLineD} L ${left + plotW},${top + plotH} L ${left},${top + plotH} Z`;
  chartSvg.appendChild(svgEl('path', { class: 'hashrate-area', d: areaD }));
  chartSvg.appendChild(svgEl('path', { class: 'hashrate-line', d: hrLineD }));

  // Workers line
  const wPts = points.map(p => [xPos(p.t), yW(p.workers)]);
  chartSvg.appendChild(svgEl('path', { class: 'workers-line', d: smoothPath(wPts) }));

  // Interactive crosshair + tooltip
  const crosshair = svgEl('line', { class: 'crosshair', x1: 0, x2: 0, y1: top, y2: top + plotH, opacity: 0 });
  const dotHr = svgEl('circle', { class: 'dot-hashrate', r: 3.5, opacity: 0 });
  const dotW  = svgEl('circle', { class: 'dot-workers', r: 3, opacity: 0 });
  chartSvg.appendChild(crosshair);
  chartSvg.appendChild(dotHr);
  chartSvg.appendChild(dotW);

  const overlay = svgEl('rect', { x: left, y: top, width: plotW, height: plotH, fill: 'transparent' });
  chartSvg.appendChild(overlay);

  // Found-block markers, drawn last so they sit above the overlay and stay
  // hoverable (native <title> tooltip) even where they cross the data.
  // Height labels are skipped where blocks are too close together to avoid
  // overlapping text — the tick + dot still mark every block either way.
  let lastLabelX = -Infinity;
  const minLabelGap = 34;
  blocksInRange.forEach(b => {
    const bx = xPos(b.t);
    const dotClass = 'block-dot' + (b.confirmed ? '' : ' unconfirmed');
    const dot = svgEl('circle', { class: dotClass, cx: bx, cy: top, r: 3 });
    const dotTitle = svgEl('title', {});
    const timeLabel = new Date(b.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    dotTitle.textContent = `Block #${b.height} — ${timeLabel}${b.confirmed ? '' : ' (unconfirmed)'}`;
    dot.appendChild(dotTitle);
    chartSvg.appendChild(dot);

    if (bx - lastLabelX >= minLabelGap) {
      chartSvg.appendChild(svgEl('text', {
        class: 'block-label', x: bx, y: top - 8, 'text-anchor': 'middle',
      })).textContent = '#' + b.height;
      lastLabelX = bx;
    }
  });

  function showPoint(clientX) {
    const rect = chartSvg.getBoundingClientRect();
    const svgX = (clientX - rect.left) * (vbW / rect.width);
    const frac = Math.min(Math.max((svgX - left) / plotW, 0), 1);
    const targetT = tMin + tSpan * frac;

    let nearest = points[0];
    let bestDiff = Infinity;
    for (const p of points) {
      const diff = Math.abs(p.t - targetT);
      if (diff < bestDiff) { bestDiff = diff; nearest = p; }
    }

    const px = xPos(nearest.t);
    crosshair.setAttribute('x1', px);
    crosshair.setAttribute('x2', px);
    crosshair.setAttribute('opacity', 1);
    dotHr.setAttribute('cx', px);
    dotHr.setAttribute('cy', yHr(nearest.hashrate));
    dotHr.setAttribute('opacity', 1);
    dotW.setAttribute('cx', px);
    dotW.setAttribute('cy', yW(nearest.workers));
    dotW.setAttribute('opacity', 1);

    const wrapRect = chartWrap.getBoundingClientRect();
    const tooltipX = (rect.left - wrapRect.left) + (px / vbW) * rect.width;
    const tooltipY = (rect.top - wrapRect.top) + (yHr(nearest.hashrate) / vbH) * rect.height;

    chartTooltip.style.left = tooltipX + 'px';
    chartTooltip.style.top  = Math.max(tooltipY - 12, 0) + 'px';
    chartTooltip.innerHTML = `
      <div class="tooltip-time">${new Date(nearest.t).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' })}</div>
      <div class="tooltip-hashrate">⬤ ${formatHashrate(nearest.hashrate)}</div>
      <div class="tooltip-workers">⬤ ${nearest.workers} worker${nearest.workers === 1 ? '' : 's'}</div>
    `;
    chartTooltip.classList.remove('hidden');
  }

  function hidePoint() {
    crosshair.setAttribute('opacity', 0);
    dotHr.setAttribute('opacity', 0);
    dotW.setAttribute('opacity', 0);
    chartTooltip.classList.add('hidden');
  }

  overlay.addEventListener('mousemove', e => showPoint(e.clientX));
  overlay.addEventListener('mouseleave', hidePoint);
  overlay.addEventListener('touchstart', e => { const t = e.touches[0]; if (t) showPoint(t.clientX); }, { passive: true });
  overlay.addEventListener('touchmove',  e => { const t = e.touches[0]; if (t) showPoint(t.clientX); }, { passive: true });
  overlay.addEventListener('touchend', hidePoint);
}

loadPoolChart();
// Refresh every minute — the source data updates on the same cadence
setInterval(loadPoolChart, 60_000);

// Re-measure on resize (debounced) so the viewBox keeps matching the
// rendered size, and the mobile/desktop clamp (getChartWindowMs) keeps
// matching the current width — e.g. on orientation change or window
// resize. A second "settle" pass follows the first: on phones, rotating
// can take longer than one debounce interval to finish (address bar
// show/hide animation, etc.), so this catches whatever changed after our
// first re-measure. renderPoolChart() itself also refuses to commit a
// measurement that still looks mid-transition, rather than rendering a
// squashed chart from a bad size.
let chartResizeTimer = null;
let chartResizeSettleTimer = null;

function scheduleChartResize() {
  clearTimeout(chartResizeTimer);
  clearTimeout(chartResizeSettleTimer);
  chartResizeTimer = setTimeout(() => {
    if (chartPoints.length >= 2) renderPoolChart();
    chartResizeSettleTimer = setTimeout(() => {
      if (chartPoints.length >= 2) renderPoolChart();
    }, 350);
  }, 150);
}
window.addEventListener('resize', scheduleChartResize);
window.addEventListener('orientationchange', scheduleChartResize);

// The chart card is display:none while another tab is active, so a periodic
// refresh landing during that window would measure a 0×0 box. Re-measure
// whenever the user navigates back to Home.
refreshPoolChartOnShow = () => {
  if (chartPoints.length >= 2) renderPoolChart();
};

// ── Payout breakdown (How Each Block Pays Out) ────────────

// BCH has 8 decimal places (satoshis) — show full precision but drop trailing zeros
function formatBch(n) {
  if (n == null || isNaN(n)) return '—';
  return n.toFixed(8).replace(/0+$/, '').replace(/\.$/, '') + ' BCH';
}

// bchPrice is null for tBCH (no real-world price) — callers omit USD entirely then
function formatUsd(bch) {
  if (bchPrice == null || bch == null || isNaN(bch)) return null;
  return '$' + (bch * bchPrice).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

function formatUsdSuffix(bch) {
  const usd = formatUsd(bch);
  return usd ? ` (${usd})` : '';
}

let payoutAmounts = null; // { finderBonus, minersTotal, fee } once loaded

function renderPayoutBreakdown() {
  if (!payoutAmounts) return;
  const { finderBonus, minersTotal, fee } = payoutAmounts;
  const finderUsdEl = document.getElementById('payout-finder-usd');
  const minersUsdEl = document.getElementById('payout-miners-usd');
  const feeUsdEl    = document.getElementById('payout-fee-usd');
  if (finderUsdEl) finderUsdEl.textContent = formatUsdSuffix(finderBonus);
  if (minersUsdEl) minersUsdEl.textContent = formatUsdSuffix(minersTotal);
  if (feeUsdEl)    feeUsdEl.textContent    = formatUsdSuffix(fee);
}

async function loadPayoutBreakdown() {
  const work = await getPoolWork();
  if (!work) return;

  const minersEl = document.getElementById('payout-miners-amount');
  const feeEl    = document.getElementById('payout-fee-amount');

  const minersTotal = Object.values(work.payouts ?? {}).reduce((a, b) => a + b, 0);
  if (minersEl) minersEl.textContent = formatBch(minersTotal);

  if (feeEl) feeEl.textContent = formatBch(work.fee);

  payoutAmounts = { finderBonus: work.finder_bonus ?? 1, minersTotal, fee: work.fee };
  renderPayoutBreakdown();
}

loadPayoutBreakdown();

// ── My Stats ──────────────────────────────────────────

lookupBtn.addEventListener('click', doLookup);
addrInput.addEventListener('keydown', e => { if (e.key === 'Enter') doLookup(); });

function goToMyStats(address) {
  addrInput.value = address;
  navigateTo('mystats');
  doLookup();
}

// Wherever an address is shown as a .bs-address (the Best Shares page, a
// found block's Payouts dropdown, the Hall of Fame), clicking it opens its
// My Stats
document.addEventListener('click', e => {
  const address = e.target.closest('.bs-address')?.dataset.address;
  if (address) goToMyStats(address);
});

// DD.MM.YYYY HH:mm, zero-padded, local time, 24-hour — a fixed format
// instead of toLocaleString() so it reads the same for every visitor
// regardless of browser locale.
function formatBlockTimestamp(ts) {
  const d = new Date(ts * 1000);
  const pad = n => String(n).padStart(2, '0');
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${d.getFullYear()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

// "abc123...789xyz" — first 6 / last 6 chars, so a 64-char block hash
// still fits on one line without needing to wrap or truncate with CSS.
function shortenHash(hash) {
  if (!hash || hash.length <= 16) return hash ?? '—';
  return `${hash.slice(0, 6)}...${hash.slice(-6)}`;
}

function relativeTime(ts) {
  if (!ts) return '—';
  const diff = Math.floor((Date.now() / 1000) - ts);
  if (diff < 0) return 'just now';
  const units = [
    ['year',   31536000],
    ['month',  2592000],
    ['week',   604800],
    ['day',    86400],
    ['hour',   3600],
    ['minute', 60],
  ];
  for (const [label, secs] of units) {
    if (diff >= secs) {
      const n = Math.floor(diff / secs);
      return `${n} ${label}${n === 1 ? '' : 's'} ago`;
    }
  }
  return 'Now';
}

function updatePayoutUsd(price) {
  if (price == null) return;
  const fmt = bch => '$' + (bch * price).toLocaleString('en-US', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  if (userPayoutFinder != null)
    document.getElementById('user-payout-finder-usd').innerHTML = fmt(userPayoutFinder) + '<br>' + FINDER_CAPTION;
  if (userPayoutShare != null)
    document.getElementById('user-payout-share-usd').innerHTML = fmt(userPayoutShare) + '<br>' + SHARE_CAPTION;
}

async function doLookup() {
  const addr = addrInput.value.trim();
  if (!addr) { addrInput.focus(); return; }

  // Reflect the address in the URL immediately (not just on success) so the
  // link is shareable, and record it before any await so a routeFromHash()
  // triggered by the navigateTo() just before this call doesn't re-fire it.
  lastLookupAddr = addr;
  history.replaceState(null, '', `#mystats/${encodeURIComponent(addr)}`);

  const banner  = document.getElementById('user-status-banner');
  const grid    = document.getElementById('user-stats-grid');
  const details = document.getElementById('user-details-card');

  // Reset
  banner.classList.add('hidden');
  grid.classList.add('hidden');
  details.classList.add('hidden');
  document.getElementById('user-payout-note').classList.add('hidden');
  document.getElementById('user-payout-grid').classList.add('hidden');
  document.getElementById('user-chance-grid').classList.add('hidden');
  document.getElementById('user-workers-card').classList.add('hidden');
  userPayoutFinder = null;
  userPayoutShare  = null;
  document.getElementById('user-payout-finder-usd').textContent = FINDER_CAPTION;
  document.getElementById('user-payout-share-usd').textContent  = SHARE_CAPTION;
  ['user-chance-day','user-chance-week','user-chance-month'].forEach(id => {
    const el = document.getElementById(id);
    el.textContent = '—';
    el.classList.add('skeleton');
  });
  lookupBtn.disabled = true;
  lookupBtn.textContent = 'Loading…';

  try {
    const resp = await fetch(`${API_BASE}/users/${encodeURIComponent(addr)}`, { cache: 'no-cache' });

    lookupBtn.disabled = false;
    lookupBtn.textContent = 'Look Up';

    if (resp.status === 404) {
      document.getElementById('user-status-msg').textContent =
        "This address hasn't been seen by the pool yet, or the node is still warming up.";
      banner.classList.remove('hidden');
      return;
    }

    if (!resp.ok) throw new Error(`HTTP ${resp.status}`);

    const data = await resp.json();

    // Populate stats — field names vary by pool software; try multiple keys
    document.getElementById('user-hashrate').textContent =
      parseHashrateStr(data.hashrate5m ?? data.hashrate1m ?? data.hashrate ?? data.workerHashrate);

    document.getElementById('user-workers').textContent =
      data.workers ?? data.worker_count ?? 1;

    document.getElementById('user-lastseen').textContent =
      relativeTime(data.lastshare ?? data.last_share ?? data.lastShareTime);

    // Block chance calculation
    const rawHashrate = data.hashrate5m ?? data.hashrate1m ?? data.hashrate ?? data.workerHashrate;
    const chanceGrid = document.getElementById('user-chance-grid');
    if (hashrateToHps(rawHashrate)) {
      chanceGrid.classList.remove('hidden');
      loadUserChance(rawHashrate);
    } else {
      chanceGrid.classList.add('hidden');
    }

    // Expected payout calculation
    const payoutGrid = document.getElementById('user-payout-grid');
    const userLns = data.herp ?? data.lns ?? data.shares ?? null;
    if (userLns != null && poolLns != null && poolLns > 0) {
      const BLOCK_REWARD = poolReward ?? 3.125;
      const FINDER_BONUS = 1;
      const FEE_RATE     = 0.02; // taken first, off the full block reward
      const base = (BLOCK_REWARD * (1 - FEE_RATE) - FINDER_BONUS) * (userLns / poolLns);
      userPayoutFinder = base + FINDER_BONUS;
      userPayoutShare  = base;

      document.getElementById('user-payout-finder').textContent = userPayoutFinder.toFixed(6) + ' BCH';
      document.getElementById('user-payout-share').textContent  = userPayoutShare.toFixed(6) + ' BCH';
      document.getElementById('user-payout-finder-usd').textContent = FINDER_CAPTION;
      document.getElementById('user-payout-share-usd').textContent  = SHARE_CAPTION;
      payoutGrid.classList.remove('hidden');
      document.getElementById('user-payout-note').classList.remove('hidden');
    } else {
      payoutGrid.classList.add('hidden');
    }

    // Show USD values from cached price when hashrate is zero (loadUserChance won't run or bails early)
    if (!hashrateToHps(rawHashrate) && bchPrice != null) {
      updatePayoutUsd(bchPrice);
    }

    grid.classList.remove('hidden');

    // Workers table
    const workersCard  = document.getElementById('user-workers-card');
    const workersTable = document.getElementById('user-workers-table');
    const workerList   = Array.isArray(data.worker) ? data.worker : [];
    const activeWorkers = workerList.filter(w => parseFloat(w.hashrate1hr || 0) !== 0 || (w.bestshare_alltime ?? w.bestshare ?? 0) > 0);
    if (activeWorkers.length > 0) {
      workersTable.innerHTML = `
        <thead><tr>
          <th>Worker</th>
          <th>1m</th><th>5m</th><th>1hr</th><th>Current Best</th><th>Best Ever</th>
        </tr></thead>
        <tbody>${activeWorkers.map(w => {
          const wn = w.workername ?? '';
          const name = wn.includes('.') ? wn.split('.').pop() : wn;
          return `<tr>
            <td>${escapeHtml(name)}</td>
            <td>${escapeHtml(parseHashrateStr(w.hashrate1m))}</td>
            <td>${escapeHtml(parseHashrateStr(w.hashrate5m))}</td>
            <td>${escapeHtml(parseHashrateStr(w.hashrate1hr))}</td>
            <td>${formatDiffCompact(w.bestshare ?? 0)}</td>
            <td>${formatDiffCompact(w.bestshare_alltime ?? w.bestshare ?? 0)}</td>
          </tr>`;
        }).join('')}</tbody>`;
      workersCard.classList.remove('hidden');
    } else {
      workersCard.classList.add('hidden');
    }

    // Show curl command and raw JSON for transparency
    document.getElementById('user-curl').textContent =
      `curl "${API_BASE}/users/${encodeURIComponent(addr)}"`;
    document.getElementById('user-raw').textContent = JSON.stringify(data, null, 2);
    details.classList.remove('hidden');

  } catch (err) {
    console.warn('User lookup failed:', err.message);
    lookupBtn.disabled = false;
    lookupBtn.textContent = 'Look Up';
    document.getElementById('user-status-msg').textContent =
      'Could not reach the pool API. It may still be warming up.';
    banner.classList.remove('hidden');
  }
}

async function loadUserChance(hashrateStr) {
  const thps = hashrateToHps(hashrateStr) / 1e12;
  if (!thps) return;
  try {
    const url  = `https://api.solochance.org/getSoloChanceCalculations?currency=BCH&hashrate=${thps.toFixed(6)}&hashrateUnit=TH`;
    const resp = await fetch(url, { cache: 'no-cache' });
    if (!resp.ok) return;
    const d = await resp.json();

    document.getElementById('user-chance-day').textContent   = d.dayChanceText   ?? '—';
    document.getElementById('user-chance-week').textContent  = d.weekChanceText  ?? '—';
    document.getElementById('user-chance-month').textContent = d.monthChanceText ?? '—';

    ['user-chance-day','user-chance-week','user-chance-month'].forEach(id => {
      document.getElementById(id).classList.remove('skeleton');
    });

    updatePayoutUsd(d.price);
  } catch (e) {
    console.warn('User chance unavailable:', e.message);
  }
}

// ── Block effort ─────────────────────────────────────────
// A block's effort is the work the pool did that round (its "shares") as a
// percentage of the work one block takes on average (network difficulty):
// under 100% is luckier than average, over 100% unluckier. The block files
// also carry a precomputed "diff" field, but it's rounded to one decimal,
// which turns e.g. a real 0.04% into "0.0" — so it's only a fallback.

// The effort tiers, grouped into chapters. Every 100% of effort is a chapter
// with one theme, its tiers escalating in 25% steps, so a round that drags on
// tells a story: the worse the luck, the bigger the legend of the block that
// ends it. The luckiest step is split further: under 5%, 1% and 0.1% effort
// are rare enough (about 1 block in 20, 100 and 1,000) for names of their own,
// the last two in rainbow letters (see buildEffortName()).
//
// Written as [chapter title, [[lower bound %, emoji, name, options], …]], in
// ascending order: each tier runs up to the next one's lower bound, and the
// last covers 1000%+.
const EFFORT_CHAPTERS = [
  ['Luck', [
    [0, '🦄', 'MIRACLE', { rainbow: true }], [0.1, '🌈', 'AMAZING', { rainbow: true }],
    [1, '💎', 'Extremely Lucky'], [5, '🍀', 'Very Lucky'],
    [25, '✨', 'Lucky'], [50, '🐦', 'Early Bird'], [75, '🎯', 'On Target'],
  ]],
  ['Running Late', [
    [100, '🕐', 'Fashionably Late'], [125, '⏳', 'Overdue'], [150, '🐢', 'Slowpoke'], [175, '🏜️', 'Dry Spell'],
  ]],
  ['The Climb', [
    [200, '⛰️', 'Uphill'], [225, '🧗', 'Grueling'], [250, '🥵', 'Brutal'], [275, '😤', 'Stubborn'],
  ]],
  ['Storms', [
    [300, '🌩️', 'Stormy'], [325, '⛈️', 'Thunderstorm'], [350, '🌀', 'Hurricane'], [375, '🌪️', 'Tornado'],
  ]],
  ['Disasters', [
    [400, '❄️', 'Blizzard'], [425, '🏔️', 'Avalanche'], [450, '🌋', 'Volcanic'], [475, '🌊', 'Tsunami'],
  ]],
  ['Legends', [
    [500, '⚔️', 'Epic'], [525, '🛡️', 'Heroic'], [550, '🐉', 'Mythic'], [575, '👑', 'Legendary'],
  ]],
  ['Giants', [
    [600, '🗿', 'Colossal'], [625, '🦣', 'Mammoth'], [650, '🐋', 'Leviathan'], [675, '🦑', 'Kraken'],
  ]],
  ['Horror', [
    [700, '👻', 'Haunted'], [725, '🕸️', 'Cursed'], [750, '😱', 'Nightmare'], [775, '💀', 'Doomed'],
  ]],
  ['Underworld', [
    [800, '🔥', 'Inferno'], [825, '😈', 'Demonic'], [850, '🕳️', 'Abyssal'], [875, '👹', 'Hell'],
  ]],
  ['Cosmic', [
    [900, '☢️', 'Apocalyptic'], [925, '☄️', 'Extinction'], [950, '💥', 'Supernova'], [975, '⚫', 'Black Hole'],
  ]],
  ['Off the Chart', [
    [1000, '🤡', 'Bad Joke'],
  ]],
].map(([title, rows]) => ({
  title,
  tiers: rows.map(([from, emoji, name, { rainbow = false } = {}]) => ({ from, emoji, name, rainbow })),
}));

// A movie line for every tier, printed under its slot in the sticker album:
// one that suits the tier's emoji and how the round went. By tier name, as
// [line, who says it, the film].
const EFFORT_QUOTES = {
  // Luck
  'MIRACLE':          ["It's so fluffy I'm gonna die!", 'Agnes', 'Despicable Me (2010)'],
  'AMAZING':          ['We must be over the rainbow!', 'Dorothy', 'The Wizard of Oz (1939)'],
  'Extremely Lucky':  ['This is me. This is how I win.', 'Howard Ratner', 'Uncut Gems (2019)'],
  'Very Lucky':       ['May the odds be ever in your favor.', 'Effie Trinket', 'The Hunger Games (2012)'],
  'Lucky':            ["You've got to ask yourself one question: ‘Do I feel lucky?’", 'Harry Callahan', 'Dirty Harry (1971)'],
  'Early Bird':       ['I feel the need… the need for speed!', 'Maverick and Goose', 'Top Gun (1986)'],
  'On Target':        ['Stay on target.', 'Gold Five', 'Star Wars (1977)'],
  // Running Late
  'Fashionably Late': ['A wizard is never late… He arrives precisely when he means to.', 'Gandalf', 'The Lord of the Rings: The Fellowship of the Ring (2001)'],
  'Overdue':          ["It's been 84 years…", 'Rose', 'Titanic (1997)'],
  'Slowpoke':         ['There are no accidents.', 'Master Oogway', 'Kung Fu Panda (2008)'],
  'Dry Spell':        ['Oh, what a day! What a lovely day!', 'Nux', 'Mad Max: Fury Road (2015)'],
  // The Climb
  'Uphill':           ["It's about how hard you can get hit and keep moving forward.", 'Rocky Balboa', 'Rocky Balboa (2006)'],
  'Grueling':         ['Inconceivable!', 'Vizzini', 'The Princess Bride (1987)'],
  'Brutal':           ['Milk was a bad choice.', 'Ron Burgundy', 'Anchorman: The Legend of Ron Burgundy (2004)'],
  'Stubborn':         ["'Tis but a scratch.", 'The Black Knight', 'Monty Python and the Holy Grail (1975)'],
  // Storms
  'Stormy':           ["It's alive! It's alive!", 'Dr. Frankenstein', 'Frankenstein (1931)'],
  'Thunderstorm':     ['1.21 gigawatts!', 'Doc Brown', 'Back to the Future (1985)'],
  'Hurricane':        ['You call this a storm?', 'Lieutenant Dan', 'Forrest Gump (1994)'],
  'Tornado':          ['We got cows.', 'Melissa', 'Twister (1996)'],
  // Disasters
  'Blizzard':         ["It's gonna be cold, it's gonna be grey…", 'Phil Connors', 'Groundhog Day (1993)'],
  'Avalanche':        ["So you're telling me there's a chance.", 'Lloyd Christmas', 'Dumb and Dumber (1994)'],
  'Volcanic':         ["It's over, Anakin! I have the high ground!", 'Obi-Wan Kenobi', 'Star Wars: Episode III – Revenge of the Sith (2005)'],
  'Tsunami':          ["Those aren't mountains. They're waves.", 'Cooper', 'Interstellar (2014)'],
  // Legends
  'Epic':             ['Are you not entertained?', 'Maximus', 'Gladiator (2000)'],
  'Heroic':           ['I can do this all day.', 'Steve Rogers', 'Captain America: The First Avenger (2011)'],
  'Mythic':           ['I am fire. I am death.', 'Smaug', 'The Hobbit: The Desolation of Smaug (2013)'],
  'Legendary':        ['Heroes get remembered, but legends never die.', 'Babe Ruth', 'The Sandlot (1993)'],
  // Giants
  'Colossal':         ['Dum-dum, you give me gum-gum!', 'Easter Island Head', 'Night at the Museum (2006)'],
  'Mammoth':          ["I'm not fat. It's all this fur. It makes me look poofy.", 'Manny', 'Ice Age (2002)'],
  'Leviathan':        ["You're gonna need a bigger boat.", 'Chief Brody', 'Jaws (1975)'],
  'Kraken':           ['Release the Kraken!', 'Zeus', 'Clash of the Titans (2010)'],
  // Horror
  'Haunted':          ['I see dead people.', 'Cole Sear', 'The Sixth Sense (1999)'],
  'Cursed':           ["You best start believing in ghost stories… You're in one.", 'Barbossa', 'Pirates of the Caribbean: The Curse of the Black Pearl (2003)'],
  'Nightmare':        ["Whatever you do, don't fall asleep.", 'Nancy Thompson', 'A Nightmare on Elm Street (1984)'],
  'Doomed':           ['Game over, man! Game over!', 'Hudson', 'Aliens (1986)'],
  // Underworld
  'Inferno':          ['I love the smell of napalm in the morning.', 'Lt. Col. Kilgore', 'Apocalypse Now (1979)'],
  'Demonic':          ["The greatest trick the devil ever pulled was convincing the world he didn't exist.", 'Verbal Kint', 'The Usual Suspects (1995)'],
  'Abyssal':          ['I show you how deep the rabbit hole goes.', 'Morpheus', 'The Matrix (1999)'],
  'Hell':             ["You tell 'em I'm coming, and hell's coming with me.", 'Wyatt Earp', 'Tombstone (1993)'],
  // Cosmic
  'Apocalyptic':      ['A strange game. The only winning move is not to play.', 'Joshua', 'WarGames (1983)'],
  'Extinction':       ['Life, uh, finds a way.', 'Ian Malcolm', 'Jurassic Park (1993)'],
  'Supernova':        ['Think you used enough dynamite there, Butch?', 'Sundance Kid', 'Butch Cassidy and the Sundance Kid (1969)'],
  'Black Hole':       ["I'm sorry, Dave. I'm afraid I can't do that.", 'HAL 9000', '2001: A Space Odyssey (1968)'],
  // Off the Chart
  'Bad Joke':         ["You know the thing about chaos? It's fair.", 'Joker', 'The Dark Knight (2008)'],
};

// Every tier, in ascending order
const EFFORT_TIERS = EFFORT_CHAPTERS.flatMap(chapter => chapter.tiers);

// The rest of what's shown about a tier or chapter, filled in once here:
// what it can only know from its neighbours (its place and where it ends),
// and the tier's name as a block's ("Lucky Block"; the rainbow tiers shout
// all of theirs, "MIRACLE BLOCK")
const effortRange = (from, next) => next === undefined ? `${from}%+` : `${from}–${next}%`;
EFFORT_TIERS.forEach((tier, i) => {
  tier.index = i;
  tier.range = effortRange(tier.from, EFFORT_TIERS[i + 1]?.from);
  tier.blockName = tier.rainbow ? `${tier.name} BLOCK` : `${tier.name} Block`;
  tier.quote = EFFORT_QUOTES[tier.name] ?? null;
});
EFFORT_CHAPTERS.forEach((chapter, i) => {
  chapter.range = effortRange(chapter.tiers[0].from, EFFORT_CHAPTERS[i + 1]?.tiers[0].from);
});

// Rounded to the 2 decimals it's displayed with, so the tier always agrees
// with the number shown next to it (24.996% shows as "25.00%", so it has to
// land in the 25–50% tier, not 5–25%).
function blockEffortPct(b) {
  const shares  = Number(b.shares);
  const netDiff = Number(b.network_difficulty);
  let pct = shares >= 0 && netDiff > 0 ? shares / netDiff * 100 : parseFloat(b.diff);
  if (!Number.isFinite(pct) || pct < 0) return null;
  return Math.round(pct * 100) / 100;
}

// The tier an effort falls in: { index, from, range, emoji, name, blockName,
// rainbow, quote }. Lower bound inclusive: exactly 25.00% is "Lucky", not "Very
// Lucky".
function effortTier(pct) {
  let i = EFFORT_TIERS.length - 1;
  while (i > 0 && pct < EFFORT_TIERS[i].from) i--;
  return EFFORT_TIERS[i];
}

// Colours in style.css's effort-rainbow keyframes, one step each
const EFFORT_RAINBOW_STEPS = 7;

// A tier's name as a <span>. The rainbow tier's gets one <span> per letter,
// each cycling through the same colours one step behind the letter before
// it, so the rainbow travels along the word a letter at a time (like
// Claude Code's "ultrathink"). Spaces don't take a step.
function buildEffortName(text, rainbow) {
  const el = document.createElement('span');
  if (!rainbow) {
    el.textContent = text;
    return el;
  }
  el.className = 'effort-rainbow';
  let n = 0;
  for (const ch of text) {
    if (ch === ' ') { el.append(' '); continue; }
    const letter = document.createElement('span');
    letter.textContent = ch;
    // How many steps ahead in the cycle this letter starts (see the
    // animation-delay in style.css): letter n shows the colour letter 0
    // showed n steps ago
    letter.style.setProperty('--ahead', (EFFORT_RAINBOW_STEPS - n++ % EFFORT_RAINBOW_STEPS) % EFFORT_RAINBOW_STEPS);
    el.append(letter);
  }
  return el;
}

function formatEffortPct(pct) {
  return pct.toFixed(2) + '%';
}

// "🌋 Volcanic" under an effort figure: the Blocks page's average cards and
// the Home page's Current Effort card
function fillEffortTier(el, pct) {
  const t = effortTier(pct);
  el.replaceChildren(`${t.emoji} `, buildEffortName(t.name, t.rainbow));
  el.title = `${t.range} effort`;
}

// The averages shown above the Blocks list: all blocks, then the two
// largest powers of two below the block count, skipping any window under
// 2 blocks (a "1 block average" is just that block's own effort, already
// shown on its row). 6 blocks → [6, 4, 2]; 8 → [8, 4, 2]; 9 → [9, 8, 4].
function effortAverageWindows(count) {
  if (count < 2) return [];
  const below = 1 << (31 - Math.clz32(count - 1)); // largest power of two < count
  return [count, below, below / 2].filter(n => n >= 2);
}

const averageOf = values => values.reduce((sum, v) => sum + v, 0) / values.length;

// What an average would become if the round in progress ended right now,
// at `current` % effort. The next block joins "All" as one more block, and
// takes the oldest one's place in a "Last n": that's the current round and
// the last n − 1 blocks. `efforts`: the average's blocks, oldest first.
function nextEffortAverage(efforts, isAll, current) {
  return averageOf([...(isAll ? efforts : efforts.slice(1)), current]);
}

// An effort as the hundredths of a % it's shown with, to compare two of
// them exactly as they read on the page
function effortHundredths(pct) {
  return Math.round(parseFloat(pct.toFixed(2)) * 100);
}

function buildEffortAverageCard(windowSize, isAll, avg, firstHeight, lastHeight) {
  const card = document.createElement('div');
  card.className = 'card stat-card';
  card.title = `Average effort of blocks #${firstHeight}–#${lastHeight}`;

  const label = document.createElement('div');
  label.className = 'stat-label';
  label.textContent = `Avg Effort · ${isAll ? 'All' : 'Last'} ${windowSize} Blocks`;

  const value = document.createElement('div');
  value.className = 'stat-value';
  value.textContent = avg == null ? '—' : formatEffortPct(avg);

  card.appendChild(label);
  card.appendChild(value);

  if (avg != null) {
    if (avg >= 100) value.classList.add('effort-unlucky');
    const tierEl = document.createElement('div');
    tierEl.className = 'stat-sub';
    fillEffortTier(tierEl, avg);
    card.appendChild(tierEl);
  }

  return card;
}

// The two parts of the Blocks page made from every block's effort at once:
// the average cards above the list and the sticker collection below it.
// `files` is requestBlockDetails()'s list, the same one the list's rows are
// made from (see loadBlocks()).
async function renderEffortExtras(files) {
  const details = (await Promise.all(files)).reverse(); // oldest first
  // effort is null for a block whose file couldn't be loaded
  const blocks = details.map(b => ({ height: b.height, effort: blockEffortPct(b) }));
  renderEffortAverages(blocks);
  renderEffortCollection(blocks);
}

// `blocks`: [{ height, effort }], oldest first
function renderEffortAverages(blocks) {
  const grid = document.getElementById('blocks-effort-grid');
  const windows = effortAverageWindows(blocks.length);
  if (!grid || windows.length === 0) return;

  const newest = blocks[blocks.length - 1].height;

  grid.innerHTML = '';
  effortForecasts = { blockCount: blocks.length, cards: [] };
  windows.forEach(n => {
    const slice = blocks.slice(-n);
    const efforts = slice.map(b => b.effort);
    const isAll = n === blocks.length;
    // A failed file fetch leaves a gap — rather than quietly averaging fewer
    // blocks than the label claims, show a dash for that window.
    const avg = efforts.every(e => e != null) ? averageOf(efforts) : null;
    const card = buildEffortAverageCard(n, isAll, avg, slice[0].height, newest);
    if (avg != null) {
      const el = document.createElement('div');
      el.className = 'effort-forecast hidden';
      card.appendChild(el);
      effortForecasts.cards.push({ el, efforts, isAll });
    }
    grid.appendChild(card);
  });
  grid.classList.remove('hidden');
  document.getElementById('blocks-effort-note')?.classList.remove('hidden');
  renderEffortForecasts();
}

// The two rows under each average card, saying where the average would go
// if the round in progress ended right now:
//   With current effort 11.88%
//   Next will be 101.83% (▼ 12.85% lower)
// Refilled every time the live effort is polled (setCurrentEffort()). Hidden
// while that effort is unknown, and once the pool has found a block these
// cards don't count yet (the page keeps the blocks it was loaded with), as
// the round in progress is then no longer the one that comes next for them.
function renderEffortForecasts() {
  const { blockCount, cards } = effortForecasts;
  const show = currentEffort != null && (foundBlockCount == null || foundBlockCount === blockCount);
  cards.forEach(card => {
    card.el.classList.toggle('hidden', !show);
    if (show) fillEffortForecast(card, currentEffort);
  });
}

// One card's rows, for a round standing at `current` % effort. `efforts`:
// the card's blocks, oldest first.
function fillEffortForecast({ el, efforts, isAll }, current) {
  const avg  = averageOf(efforts);
  const next = nextEffortAverage(efforts, isAll, current);
  const currentText = current > 0 ? formatEffortPct(current) : '< 0.01%';

  const currentEl = document.createElement('div');
  currentEl.textContent = `With current effort ${currentText}`;

  const nextEl = document.createElement('div');
  nextEl.append(`Next will be ${formatEffortPct(next)} `, buildEffortForecastChange(effortHundredths(next) - effortHundredths(avg)));

  el.replaceChildren(currentEl, nextEl);
  const n = efforts.length;
  const counted = isAll ? `all ${n} blocks and the current round` : `the current round and the last ${n === 2 ? 'block' : `${n - 1} blocks`}`;
  el.title = `If the next block were found right now, at ${currentText} effort, this average would go from ${formatEffortPct(avg)} to ${formatEffortPct(next)} (${counted})`;
}

// "(▲ 3.00% higher)", "(▼ 12.85% lower)" or "(no change)", from the change
// in hundredths of a %: kept on one line, the brackets in the row's own grey
function buildEffortForecastChange(change) {
  const changeEl = document.createElement('span');
  changeEl.className = 'effort-forecast-change';
  if (change === 0) {
    changeEl.textContent = '(no change)';
    return changeEl;
  }

  const up = change > 0;
  const amountEl = document.createElement('span');
  amountEl.className = up ? 'effort-forecast-up' : 'effort-forecast-down';
  const sign = document.createElement('span');
  sign.setAttribute('aria-hidden', 'true');
  sign.textContent = up ? '▲' : '▼';
  amountEl.append(sign, ` ${formatEffortPct(Math.abs(change) / 100)} ${up ? 'higher' : 'lower'}`);
  changeEl.append('(', amountEl, ')');
  return changeEl;
}

// ── Block Effort Sticker Collection ──────────────────────
// A sticker album under the Blocks list: one slot per effort tier, a
// double page per chapter. Every found block is a sticker of its tier's
// emoji with the block's number written on it; a tier no block has hit yet
// keeps an empty slot showing the sticker's outline. A tier has just the
// one slot, so when more blocks hit it their stickers pile up on it, like
// doubles stuck into an album by mistake.

// Where each sticker of a slot goes, in the order they're stuck on:
// [right, up], in sticker widths and heights from the slot. The first sits
// in the slot; the rest climb in rows above it, two to the sides, then one
// in the middle, each row over the one below. A row starts a little above
// the numbers of the stickers under it, so the numbers stay readable
// however crooked wearEffortSticker() sticks each one on. Which side a
// slot's pile starts on is the slot's own: buildEffortSlotStickers()
// mirrors this for about half of them.
const STICKER_PILE = [
  [0, 0],
  [0.6, 0.42], [-0.6, 0.38],
  [0.08, 0.82],
  [0.52, 1.24], [-0.58, 1.2],
  [-0.08, 1.64],
  [0.6, 2.06], [-0.5, 2.02],
  [0.1, 2.46],
];

// Added to a slot's number to seed which side its pile starts on (one that
// gives a good mix of sides from slot to slot, in every chapter)
const PILE_SIDE_SEED = 133;

// Past this many, a slot says "+N more" instead of piling on ever more
const COLLECTION_MAX_STICKERS = STICKER_PILE.length;

// How worn the stickers are (see wearEffortSticker()), in one place, to
// make them tidier or scruffier: how far one can lean or sit off its place,
// how far off-centre its print can be, and the share of stickers that get
// each flaw.
const STICKER_WEAR = {
  tilt:     [1.5, 9],                // degrees to either side: as good as straight, to crooked
  nudge:    1.5,                     // px off its place, any way
  printOff: 1.2,                     // px the print is off-centre
  misprint: { share: 0.12, printOff: 5 },
  aged:     0.22,                    // yellowed
  faded:    0.12,
  creased:  0.22,
  bubbled:  0.15,                    // an air bubble under it
  peeled:   0.26,                    // a corner curling up
  torn:     0.07,                    // a corner torn off (never the peeled ones)
  lifted:   0.18,                    // an edge not pressed down
};

// `blocks`: [{ height, effort }], oldest first
function renderEffortCollection(blocks) {
  const wrap  = document.getElementById('effort-collection');
  const panel = document.getElementById('effort-collection-panel');
  if (!wrap || !panel) return;

  // Each tier's blocks, newest first
  const found = EFFORT_TIERS.map(() => []);
  for (let i = blocks.length - 1; i >= 0; i--) {
    if (blocks[i].effort != null) found[effortTier(blocks[i].effort).index].push(blocks[i]);
  }
  const collected = found.filter(tierBlocks => tierBlocks.length > 0).length;
  document.getElementById('effort-collection-count').textContent = `${collected} / ${EFFORT_TIERS.length}`;

  const intro = document.createElement('p');
  intro.className = 'effort-collection-intro';
  intro.textContent = 'Every block the pool finds earns the sticker of its effort level, with the block\'s number written on it. Empty slots are levels no block has hit yet.';
  const unloaded = blocks.filter(b => b.effort == null).length;
  if (unloaded) intro.textContent += ` ${unloaded} block${unloaded === 1 ? '' : 's'} couldn't be loaded, so ${unloaded === 1 ? 'its sticker is' : 'their stickers are'} missing for now.`;

  const spreads = EFFORT_CHAPTERS.map((chapter, i) => {
    const head = document.createElement('div');
    head.className = 'effort-chapter-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'effort-chapter-title';
    titleEl.textContent = chapter.title;
    const rangeEl = document.createElement('span');
    rangeEl.textContent = `${chapter.range} effort`;
    const countEl = document.createElement('span');
    countEl.className = 'effort-chapter-count';
    countEl.textContent = `${chapter.tiers.filter(t => found[t.index].length > 0).length} / ${chapter.tiers.length}`;
    head.append(titleEl, rangeEl, countEl);

    const grid = document.createElement('div');
    grid.className = 'effort-slot-grid';
    chapter.tiers.forEach(t => grid.appendChild(buildEffortSlot(t, found[t.index])));

    // The album open at this chapter: its two pages, numbered in their
    // corners (see .effort-spread in style.css)
    const spread = document.createElement('div');
    spread.className = 'effort-spread';
    spread.dataset.pageLeft = 2 * i + 1;
    spread.dataset.pageRight = 2 * i + 2;
    spread.append(head, grid);
    return spread;
  });

  panel.replaceChildren(intro, ...spreads);
  wrap.classList.remove('hidden');
}

// One tier's slot: its stickers on the outline printed for them, then its
// name and range. `t`: the tier (see EFFORT_TIERS); `tierBlocks`: its
// [{ height, effort }], newest first.
function buildEffortSlot(t, tierBlocks) {
  const slot = document.createElement('div');
  slot.className = 'effort-slot' + (tierBlocks.length ? '' : ' effort-slot-empty');
  slot.append(buildEffortSlotStickers(t, tierBlocks), buildEffortSlotText(t, tierBlocks));
  return slot;
}

// The slot as the album has it printed, with the tier's stickers on it
function buildEffortSlotStickers(t, tierBlocks) {
  const stickers = document.createElement('div');
  stickers.className = 'effort-slot-stickers';
  stickers.appendChild(buildEffortSlotMark(t));

  // The tier's newest blocks, stuck on oldest first: the first goes into
  // the slot and the rest pile up over it, the newest on top
  const shown = tierBlocks.slice(0, COLLECTION_MAX_STICKERS).reverse();
  // The pile as in STICKER_PILE or its mirror image: random, but always the
  // same for a slot, so a pile doesn't flip over when a block is added
  const side = seededRandom(t.index + PILE_SIDE_SEED)() < 0.5 ? -1 : 1;
  shown.forEach((b, i) => {
    const [right, up] = STICKER_PILE[i];
    const sticker = buildEffortSticker(t.emoji, b);
    sticker.style.transform = `translate(${side * right * 100}%, ${-up * 100}%)`;
    stickers.appendChild(sticker);
  });
  // The room the pile needs above the slot (see style.css)
  const rise = Math.max(0, ...STICKER_PILE.slice(0, shown.length).map(([, up]) => up));
  stickers.style.setProperty('--rise', rise);

  return stickers;
}

// What an album has printed where a sticker goes: an outline, the
// sticker's shape (the emoji's silhouette, see the filter in style.css)
// and the slot's number. It stays under the stickers.
function buildEffortSlotMark(t) {
  const mark = document.createElement('div');
  mark.className = 'effort-slot-mark';
  mark.setAttribute('aria-hidden', 'true');

  const shape = document.createElement('span');
  shape.className = 'effort-slot-shape';
  shape.textContent = t.emoji;

  const slotNo = document.createElement('span');
  slotNo.className = 'effort-slot-no';
  slotNo.textContent = `No. ${t.index + 1}`;

  mark.append(shape, slotNo);
  return mark;
}

// Under the slot: the tier's name and range, "+N more" for the blocks that
// didn't fit on the pile, and the tier's movie quote
function buildEffortSlotText(t, tierBlocks) {
  const text = document.createElement('div');
  text.className = 'effort-slot-text';

  // A rainbow tier's name keeps its lettering (the letter-spacing of
  // .effort-rainbow), but only gets its colours once it's collected
  const nameEl = buildEffortName(t.blockName, t.rainbow && tierBlocks.length > 0);
  nameEl.classList.add('effort-slot-name');
  if (t.rainbow) nameEl.classList.add('effort-rainbow');
  text.appendChild(nameEl);

  const rangeEl = document.createElement('div');
  rangeEl.className = 'effort-slot-range';
  rangeEl.textContent = `${t.range} effort`;
  text.appendChild(rangeEl);

  const extra = tierBlocks.slice(COLLECTION_MAX_STICKERS);
  if (extra.length) {
    const moreEl = document.createElement('div');
    moreEl.className = 'effort-slot-more';
    moreEl.textContent = `+${extra.length} more`;
    moreEl.title = extra.map(b => '#' + b.height).join(', ');
    text.appendChild(moreEl);
  }

  if (t.quote) text.appendChild(buildEffortSlotQuote(t.quote));

  return text;
}

// “You know the thing about chaos? It's fair.” — Joker (the film it's from
// shows on hover)
function buildEffortSlotQuote([line, saidBy, film]) {
  const quote = document.createElement('blockquote');
  quote.className = 'quote effort-slot-quote';
  quote.title = film;

  const lineEl = document.createElement('p');
  lineEl.textContent = `“${line}”`;

  const saidByEl = document.createElement('cite');
  saidByEl.textContent = `— ${saidBy}`;

  quote.append(lineEl, saidByEl);
  return quote;
}

function buildEffortSticker(emoji, block) {
  const sticker = document.createElement('div');
  sticker.className = 'effort-sticker';
  sticker.title = `Block #${block.height} · ${formatEffortPct(block.effort)} effort`;

  const face = document.createElement('div');
  face.className = 'effort-sticker-face';

  const print = document.createElement('span');
  print.className = 'effort-sticker-emoji';
  print.setAttribute('aria-hidden', 'true');
  print.textContent = emoji;

  const num = document.createElement('span');
  num.className = 'effort-sticker-num';
  num.textContent = '#' + block.height;

  face.append(print, num);
  sticker.appendChild(face);
  wearEffortSticker(sticker, block.height);
  return sticker;
}

// No sticker comes out of its packet, or goes into the album, quite like
// the next. This gives one its own look: how crooked it's stuck on, how
// well it was printed, and now and then a flaw (yellowed, faded, creased,
// a bubble under it, a corner peeling or torn off, an edge not pressed
// down). style.css draws all of it, from the classes, data attributes and
// custom properties set here.
// It's random, but from the block's height, so a block's sticker looks the
// same on every visit.
// The order things are drawn in below is part of that: move or add a
// random() call, and every sticker after it in the album changes its look.
function wearEffortSticker(sticker, height) {
  const wear    = STICKER_WEAR;
  const random  = seededRandom(height);
  const between = (min, max) => min + random() * (max - min);
  const chance  = share => random() < share;
  const pick    = list => list[Math.floor(random() * list.length)];
  const set     = (name, value) => sticker.style.setProperty(name, value);

  // Stuck on by hand: leaning one way or the other, and never quite where
  // it should be
  const [minTilt, maxTilt] = wear.tilt;
  const lean = between(-1, 1);
  set('--tilt', `${((lean < 0 ? -1 : 1) * (minTilt + (maxTilt - minTilt) * Math.abs(lean))).toFixed(1)}deg`);
  set('--nudge-x', `${between(-wear.nudge, wear.nudge).toFixed(1)}px`);
  set('--nudge-y', `${between(-wear.nudge, wear.nudge).toFixed(1)}px`);

  // The print is never dead centre; on a misprint it's well off
  const printOff = chance(wear.misprint.share) ? wear.misprint.printOff : wear.printOff;
  set('--print-x', `${between(-printOff, printOff).toFixed(1)}px`);
  set('--print-y', `${between(-printOff, printOff).toFixed(1)}px`);

  if (chance(wear.aged)) sticker.classList.add('is-aged');
  if (chance(wear.faded)) sticker.classList.add('is-faded');
  if (chance(wear.creased)) {
    sticker.classList.add('is-creased');
    set('--crease-angle', `${Math.round(between(20, 160))}deg`);
    set('--crease-at', `${Math.round(between(30, 70))}%`);
  }
  if (chance(wear.bubbled)) {
    sticker.classList.add('is-bubbled');
    set('--bubble-x', `${Math.round(between(18, 82))}%`);
    set('--bubble-y', `${Math.round(between(15, 60))}%`);
  }

  // One corner at most: peeling, or torn off
  const corner = random();
  if (corner < wear.peeled) {
    const where = pick(['tl', 'tr', 'bl', 'br']);
    sticker.dataset.peel = where;
    // A bottom corner only a little: that's where the number is written
    set('--peel-size', (where[0] === 't' ? between(0.26, 0.4) : between(0.2, 0.25)).toFixed(2));
  } else if (corner < wear.peeled + wear.torn) {
    sticker.dataset.torn = pick(['tl', 'tr']);
  }

  if (chance(wear.lifted)) sticker.dataset.lift = pick(['l', 'r', 't']);
}

// A small seeded random number generator (mulberry32): the same seed
// always gives the same sequence of numbers from 0 up to 1
function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Opens or closes an accordion (this one, and each block's Payouts):
// `toggle` is its button, `panel` what the button shows and hides. Returns
// whether it's now open.
function toggleAccordion(toggle, panel) {
  const open = toggle.getAttribute('aria-expanded') !== 'true';
  toggle.setAttribute('aria-expanded', String(open));
  panel.classList.toggle('hidden', !open);
  return open;
}

document.getElementById('effort-collection-toggle').addEventListener('click', e => {
  toggleAccordion(e.currentTarget, document.getElementById('effort-collection-panel'));
});

// ── Blocks ──────────────────────────────────────────────

function buildBlockRow(b) {
  const hash      = b.hash   ?? null;
  const height    = b.height ?? null;
  const when      = blockTime(b);
  const finder    = blockFinderAddress(b);   // for the Payouts dropdown's 🏆 marker
  const confirmed = b.confirmed;

  const row = document.createElement('div');
  row.className = 'block-row';

  const main = document.createElement('div');
  main.className = 'block-row-main';
  row.appendChild(main);

  // Flat children placed via CSS grid-area (see .block-row-main), not nested
  // wrapper divs — so the mobile breakpoint can rearrange them (status
  // pill next to the height, instead of trailing below everything else
  // once a wrapping flex column dropped to its own line) without needing
  // a different DOM structure per breakpoint.
  const heightEl = document.createElement('div');
  heightEl.className = 'block-height';
  heightEl.textContent = 'Block #' + (height ?? '—');

  const statusEl = document.createElement('div');
  statusEl.className = 'block-status' + (confirmed ? ' confirmed' : '');
  statusEl.textContent = confirmed ? 'Confirmed' : 'Unconfirmed';

  const hashEl = document.createElement('div');
  hashEl.className = 'block-hash';
  hashEl.textContent = shortenHash(hash);
  if (hash) hashEl.title = hash;

  const whenEl = document.createElement('div');
  whenEl.className = 'block-meta block-when';
  whenEl.textContent = when ? `${formatBlockTimestamp(when)} (${relativeTime(when)})` : '';

  main.appendChild(heightEl);
  main.appendChild(statusEl);
  main.appendChild(hashEl);
  main.appendChild(whenEl);

  const effortEl = buildBlockEffort(b);
  if (effortEl) main.appendChild(effortEl);

  const diffsEl = buildBlockDiffs(b);
  if (diffsEl) main.appendChild(diffsEl);

  // The bottom line: the Payouts dropdown toggle on the left (only when the
  // block file has a payout list; it won't if the file failed to load) and
  // the explorer link on the right. The Block Finder's address isn't shown
  // on the card itself, only in the dropdown (marked 🏆).
  const actions = document.createElement('div');
  actions.className = 'block-actions';
  const payouts = Object.entries(b.payouts ?? {});
  const [toggle, panel] = payouts.length ? buildBlockPayouts(b, finder, payouts) : [];
  if (toggle) actions.appendChild(toggle);
  const explorerId = height ?? hash;
  if (explorerId) actions.appendChild(buildExplorerLink(explorerId));

  if (actions.hasChildNodes()) row.appendChild(actions);
  if (panel) row.appendChild(panel);

  return row;
}

// "View on bchexplorer.cash", with the explorer's own logo
function buildExplorerLink(explorerId) {
  const link = document.createElement('a');
  link.className = 'block-explorer-link';
  link.href = `${EXPLORER_BLOCK_URL}/${explorerId}`;
  link.target = '_blank';
  link.rel = 'noopener';
  link.innerHTML = '<img src="bchexplorer-logo.png" alt="" width="16" height="16" />View on bchexplorer.cash';
  return link;
}

// "🐦 66.39% effort · Early Bird Block", or null when the block file carries no
// effort data at all
function buildBlockEffort(b) {
  const effort = blockEffortPct(b);
  if (effort == null) return null;

  const t = effortTier(effort);
  const effortEl = document.createElement('div');
  effortEl.className = 'block-effort';
  effortEl.title = `${t.range} effort: ${t.blockName}`;

  const pctEl = document.createElement('span');
  pctEl.className = 'effort-pct' + (effort >= 100 ? ' effort-unlucky' : '');
  pctEl.textContent = formatEffortPct(effort);

  const nameEl = buildEffortName(t.blockName, t.rainbow);
  nameEl.classList.add('effort-name');

  effortEl.append(`${t.emoji} `, pctEl, ' effort · ', nameEl);
  return effortEl;
}

// "Found diff 1.20T · Target diff 529.90G": the difficulty of the share that
// found the block (the block file's "solution_difficulty") and the network
// difficulty it had to reach ("network_difficulty"). Whichever of the two
// the file has; null when it has neither (or couldn't be loaded).
function buildBlockDiffs(b) {
  const found  = Number(b.solution_difficulty);
  const target = Number(b.network_difficulty);
  const exact  = n => Math.round(n).toLocaleString('en-US');

  const parts = [];
  if (found > 0) {
    const times = target > 0 ? ` (${(found / target).toFixed(2)}× the target)` : '';
    parts.push(buildBlockDiff('Found diff', found, `Difficulty of the share that found this block: ${exact(found)}${times}`));
  }
  if (target > 0) {
    parts.push(buildBlockDiff('Target diff', target, `Network difficulty this block had to reach: ${exact(target)}`));
  }
  if (!parts.length) return null;

  const diffsEl = document.createElement('div');
  diffsEl.className = 'block-meta block-diffs';
  parts.forEach((part, i) => {
    // The space before the dot doesn't break, so a line that wraps on a
    // narrow phone never starts with it
    if (i) diffsEl.append('\u00a0· ');
    diffsEl.append(part);
  });
  return diffsEl;
}

function buildBlockDiff(label, value, title) {
  const diffEl = document.createElement('span');
  diffEl.className = 'block-diff';
  diffEl.title = title;
  const valueEl = document.createElement('span');
  valueEl.className = 'block-diff-value';
  valueEl.textContent = formatDiffCompact(value);
  diffEl.append(`${label} `, valueEl);
  return diffEl;
}

// The "Payouts ▾" button and the dropdown it opens: every address that block
// paid and how much, straight from the block file's "payouts" map (the PROP
// coinbase outputs; the 1 BCH finder bonus and the pool fee are separate
// fields). Returns [toggle, panel]; the table itself is only built on first
// open, as a block can pay out to a couple of hundred addresses.
function buildBlockPayouts(b, finder, payouts) {
  const panelId = `block-payouts-${b.height ?? b.hash}`;

  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.className = 'block-payouts-toggle';
  toggle.setAttribute('aria-expanded', 'false');
  toggle.setAttribute('aria-controls', panelId);
  toggle.innerHTML = 'Payouts <span class="toggle-caret" aria-hidden="true">▾</span>';

  const panel = document.createElement('div');
  panel.className = 'block-payouts hidden';
  panel.id = panelId;

  toggle.addEventListener('click', () => {
    const open = toggleAccordion(toggle, panel);
    if (open && !panel.hasChildNodes()) panel.innerHTML = renderBlockPayoutsHtml(b, finder, payouts);
  });

  return [toggle, panel];
}

// A plain list, largest payout first. BCH only, no USD: these are past
// blocks, and today's price would misstate what the payouts were worth when
// they were made. The unit lives in the header rather than every cell, to
// leave the address room on phones.
//
// The Block Finder gets the Finder Bonus on top of their PROP payout: if
// they're in the list, their row is highlighted, marked 🏆 and shows the
// bonus under their payout; if not, they get a 🏆 row of their own on top.
function renderBlockPayoutsHtml(b, finder, payouts) {
  const sorted = [...payouts].sort((x, y) => Number(y[1]) - Number(x[1]));
  const finderInList = sorted.some(([address]) => address === finder);
  const bonus = Number(b.finder_bonus);
  const hasBonus = Number.isFinite(bonus) && bonus > 0;
  const bch = n => Number.isFinite(Number(n)) ? Number(n).toFixed(8) : '—';
  const addressCell = address =>
    `<td><code class="bs-address" data-address="${escapeHtml(address)}">${escapeHtml(address)}</code></td>`;

  let rows = '';
  if (finder && !finderInList) {
    rows += `<tr class="block-finder-row">
      <td>🏆</td>
      ${addressCell(finder)}
      <td>${hasBonus ? bch(bonus) : '—'}<div class="block-payout-sub">Finder Bonus</div></td>
    </tr>`;
  }

  rows += sorted.map(([address, amount], i) => {
    const isFinder = address === finder;
    const bonusLine = isFinder && hasBonus ? `<div class="block-payout-sub">+${bch(bonus)} Finder Bonus</div>` : '';
    return `<tr${isFinder ? ' class="block-finder-row"' : ''}>
      <td>${i + 1}${isFinder ? ' 🏆' : ''}</td>
      ${addressCell(address)}
      <td>${bch(amount)}${bonusLine}</td>
    </tr>`;
  }).join('');

  const total = sorted.reduce((sum, [, amount]) => sum + (Number(amount) || 0), 0);
  let note = `${sorted.length} address${sorted.length === 1 ? '' : 'es'} shared ${bch(total)} BCH by work done.`;
  if (finder) {
    const bonusText = hasBonus ? `the ${bch(bonus)} BCH Finder Bonus` : 'the Finder Bonus';
    note += finderInList
      ? ` 🏆 The Block Finder also received ${bonusText} on top of their payout.`
      : ` 🏆 The Block Finder received ${bonusText}.`;
  }

  return `
    <div style="overflow-x:auto">
      <table class="workers-table block-payouts-table">
        <thead><tr><th>#</th><th>Address</th><th>Payout (BCH)</th></tr></thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
    <p class="block-payouts-note">${note}</p>`;
}

// The Blocks list: every block the pool has found, newest first, all on
// one page. `files` is requestBlockDetails()'s list. Each row is added as
// its file arrives, so the top of the list doesn't wait for the rest.
async function renderBlocksList(files) {
  const list    = document.getElementById('blocks-list');
  const loading = document.getElementById('blocks-loading');

  list.replaceChildren();
  for (const file of files) {
    list.appendChild(buildBlockRow(await file));
    loading.classList.add('hidden');   // once there's a first row to look at
  }
}

// Called every time the Blocks page is shown, so also while an earlier call
// is still filling the list (leave the page mid-load and come back): that
// one just carries on.
async function loadBlocks() {
  if (blocksLoaded || blocksLoading) return;
  blocksLoading = true;

  const banner  = document.getElementById('blocks-status-banner');
  const loading = document.getElementById('blocks-loading');
  const empty   = document.getElementById('blocks-empty');

  // Reset UI in case this is a retry after a previous failed attempt
  // (blocksLoaded stays false on error, so the Blocks tab can re-trigger this)
  banner.classList.add('hidden');
  empty.classList.add('hidden');
  loading.classList.remove('hidden');

  try {
    const entries = await getFoundBlocks();

    const countEl = document.getElementById('blocks-total-count');
    if (countEl) countEl.textContent = entries.length;

    if (!Array.isArray(entries) || entries.length === 0) {
      loading.classList.add('hidden');
      empty.classList.remove('hidden');
      blocksLoaded = true;
      return;
    }

    // Every block's file, asked for once, for both the list and the effort
    // extras. Those aren't awaited: the list shouldn't wait on (or be
    // broken by) the effort averages and collection.
    const files = requestBlockDetails(entries);
    renderEffortExtras(files).catch(err => console.warn('Effort averages/collection unavailable:', err.message));
    await renderBlocksList(files);

    blocksLoaded = true;

  } catch (err) {
    console.warn('Blocks unavailable:', err.message);
    loading.classList.add('hidden');
    banner.classList.remove('hidden');
  } finally {
    blocksLoading = false;
  }
}

// ── Hall of Fame ─────────────────────────────────────────
// Every address the found blocks have paid, highest total first, with the
// blocks it found (a Finder Bonus each) and the blocks it was paid in. Its
// place is by the total alone: no medals, as this pool pays by work done,
// not by rank.

// The count columns between Address and Won, in the order they're shown
// (and compared, to order addresses that won the same amount)
const HOF_HONOURS = [
  { icon: '🏆', name: 'Blocks found', label: 'Blocks found', key: 'found' },
  { icon: '🧱', name: 'Paid in',      label: 'Blocks it was paid in', key: 'paidIn' },
];

// One row per address in `blocks` (block files, oldest first; one that
// failed to load carries no payouts and adds nothing):
//   { address, sats, rank, honours: [{ count, title }, …] }   (honours: one per HOF_HONOURS)
// Amounts are added up in satoshis, whole numbers, so that equal totals
// compare as equal: those share their places, and `rank` is the whole span
// for each of them ("57–60" on all four rows, otherwise just "5").
function buildHallOfFame(blocks) {
  const byAddress = new Map();
  const rowOf = address => {
    if (!byAddress.has(address)) byAddress.set(address, { address, sats: 0, found: [], paidIn: [] });
    return byAddress.get(address);
  };
  const toSats = bch => Math.round(Number(bch) * 1e8) || 0;

  blocks.forEach(b => {
    // The file's "payouts" map: every address that block paid, by work done
    Object.entries(b.payouts ?? {}).forEach(([address, bch]) => {
      const row = rowOf(address);
      row.sats += toSats(bch);
      row.paidIn.push(b.height);
    });
    const finder = blockFinderAddress(b);
    if (finder) rowOf(finder).found.push(b.height);
    const bonusTo = b.finder_bonus_recipient ?? finder;
    if (bonusTo) rowOf(bonusTo).sats += toSats(b.finder_bonus);
  });

  const rows = [...byAddress.values()].map(row => ({
    address: row.address,
    sats: row.sats,
    honours: HOF_HONOURS.map(({ label, key }) => ({
      count: row[key].length,
      title: `${label}: ${row[key].map(height => `#${height}`).join(', ')}`,
    })),
  }));

  rows.sort((a, b) => {
    if (a.sats !== b.sats) return b.sats - a.sats;
    for (let i = 0; i < HOF_HONOURS.length; i++) {
      if (a.honours[i].count !== b.honours[i].count) return b.honours[i].count - a.honours[i].count;
    }
    return a.address < b.address ? -1 : 1;
  });
  // The rows that won the same amount are next to each other now, and share
  // the places they take up
  rows.forEach(row => {
    const first  = rows.findIndex(r => r.sats === row.sats) + 1;
    const shared = rows.filter(r => r.sats === row.sats).length;
    row.rank = shared === 1 ? `${first}` : `${first}–${first + shared - 1}`;
  });
  return rows;
}

// BCH only, no USD, as in a found block's Payouts dropdown: these are past
// blocks, and today's price would misstate what they were worth then.
//
// Each count is in the row twice: in a column of its own, and as a chip in
// the line under the address. CSS shows the columns where there's room for
// them and the chips on narrower screens (see .hof-table).
function renderHallOfFameRow(row) {
  const columns = row.honours.map(({ count, title }) => count
    ? `<td class="hof-col" title="${escapeHtml(title)}">${count}</td>`
    : '<td class="hof-col hof-none">—</td>').join('');
  const chips = row.honours.map(({ count, title }, i) => count
    ? `<span title="${escapeHtml(title)}">${HOF_HONOURS[i].icon} ×${count}</span>`
    : '').join('');
  return `<tr>
    <td>${row.rank}</td>
    <td><code class="bs-address" data-address="${escapeHtml(row.address)}">${escapeHtml(row.address)}</code><div class="hof-chips">${chips}</div></td>
    ${columns}
    <td>${(row.sats / 1e8).toFixed(8)}</td>
  </tr>`;
}

// "🏆 Blocks found", "🧱 Paid in"
function renderHallOfFameHeading({ icon, name, label }) {
  return `<th class="hof-col" title="${label}"><span class="hof-icon">${icon}</span> ${name}</th>`;
}

function renderHallOfFame(blocks) {
  const rows = buildHallOfFame(blocks);
  const wonSats = rows.reduce((sum, row) => sum + row.sats, 0);
  // A block whose file couldn't be loaded isn't in the rows above. It's not
  // kept in the cache (see getBlockDetails()), so the next visit to the
  // page asks for it again.
  const missing = blocks.filter(b => !b.payouts).length;
  const counted = blocks.length - missing;
  const strong = text => `<strong class="accent">${text}</strong>`;

  document.getElementById('hof-summary').innerHTML =
    `${strong(rows.length)} ${rows.length === 1 ? 'address has' : 'addresses have'} won ${strong(formatBch(wonSats / 1e8))} ` +
    `in ${strong(counted)} ${counted === 1 ? 'block' : 'blocks'}`;

  document.getElementById('hof-table').innerHTML = `
    <thead><tr>
      <th>#</th>
      <th>Address</th>
      ${HOF_HONOURS.map(renderHallOfFameHeading).join('')}
      <th>Won (BCH)</th>
    </tr></thead>
    <tbody>${rows.map(renderHallOfFameRow).join('')}</tbody>`;

  const missingEl = document.getElementById('hof-missing');
  missingEl.textContent = missing
    ? `⚠️ ${missing === 1 ? "1 block's details" : `${missing} blocks' details`} couldn't be loaded, so ${missing === 1 ? 'it is' : 'they are'} not counted here yet. Open this page again to retry.`
    : '';
  missingEl.classList.toggle('hidden', !missing);
}

// Called every time the Hall of Fame is shown, and builds it anew each
// time: the list of blocks is asked for again (one request), so a block
// found since the last visit is added, while the block files themselves
// come from getBlockDetails()'s cache.
async function loadHallOfFame() {
  if (hallOfFameLoading) return;
  hallOfFameLoading = true;

  const loading = document.getElementById('hof-loading');
  const content = document.getElementById('hof-content');
  const empty   = document.getElementById('hof-empty');
  // Only while there's nothing to look at yet: a later visit keeps showing
  // the table it has until the new one is ready
  const firstLoad = content.classList.contains('hidden') && empty.classList.contains('hidden');
  if (firstLoad) {
    loading.textContent = 'Loading...';
    loading.classList.remove('hidden');
  }

  try {
    const entries = await getFoundBlocks();
    if (entries.length) renderHallOfFame(await getBlockDetailsNewestFirst(entries));
    else document.getElementById('hof-summary').textContent = '';
    loading.classList.add('hidden');
    content.classList.toggle('hidden', !entries.length);
    empty.classList.toggle('hidden', entries.length > 0);
  } catch (err) {
    console.warn('Hall of Fame unavailable:', err.message);
    if (firstLoad) loading.textContent = 'Could not load the Hall of Fame.';
  } finally {
    hallOfFameLoading = false;
  }
}

// ── Best Shares ──────────────────────────────────────────

function escapeHtml(str) {
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
}

async function loadBestShares() {
  if (bestSharesLoaded) return;
  bestSharesLoaded = true;

  const loading = document.getElementById('bestshares-loading');
  const content = document.getElementById('bestshares-content');
  const totalTable = document.getElementById('bs-total-table');
  const table = document.getElementById('bestshares-table');

  try {
    // Fetch pool.work and pool.status in parallel
    const [work, pool] = await Promise.all([getPoolWork(), fetchPoolStatus()]);

    if (!work) throw new Error('Failed to fetch pool.work');

    // Coinbase breakdown — same three figures as the homepage payout card
    // (total reward, finder bonus, pool fee), all read directly from
    // pool.work rather than recomputed, plus the actual PROP payout total.
    const bsFinderBonus = work.finder_bonus ?? 1;
    const bsPoolFee = work.fee ?? 0;
    const bsPropTotal = Object.values(work.payouts ?? {}).reduce((a, b) => a + b, 0);
    const bsUsdCell = btc => {
      const usd = formatUsd(btc);
      return usd ? `<div class="bs-payout-usd">${usd}</div>` : '';
    };
    if (totalTable) {
      totalTable.innerHTML = `
        <thead><tr><th>Output</th><th>Amount</th></tr></thead>
        <tbody>
          <tr><td>Total Coinbase</td><td>${work.reward.toFixed(8)} BCH${bsUsdCell(work.reward)}</td></tr>
          <tr><td>🏆 Finder Bonus</td><td>${bsFinderBonus.toFixed(8)} BCH${bsUsdCell(bsFinderBonus)}</td></tr>
          <tr><td>Pool Fee</td><td>${bsPoolFee.toFixed(8)} BCH${bsUsdCell(bsPoolFee)}</td></tr>
          <tr><td>PROP Distribution</td><td>${bsPropTotal.toFixed(8)} BCH${bsUsdCell(bsPropTotal)}</td></tr>
        </tbody>`;
    }

    const addresses = Object.keys(work.payouts ?? {});
    const postponedAddresses = Object.keys(work.postponed ?? {});
    const allAddresses = [...new Set([...addresses, ...postponedAddresses])];

    const networkDiff = networkDiffFromPoolStatus(pool) ?? 874000000000;

    const BLOCK_REWARD = poolReward ?? 3.125;
    const bsMedals = ['🏆', '🥈', '🥉'];

    // addr → row object once loaded, null if fetch returned no useful data, absent if pending
    const userData = new Map();

    let sortCol = 'bestshare';
    let sortDir = -1;

    function sortRows(rows) {
      return [...rows].sort((a, b) => {
        let av, bv;
        if (sortCol === 'hashrate') {
          av = hashrateToHps(a.hashrate1m);
          bv = hashrateToHps(b.hashrate1m);
        } else if (sortCol === 'bestshare') {
          av = a.bestshare;
          bv = b.bestshare;
        } else {
          av = (a.userLns != null && poolLns > 0) ? a.userLns / poolLns : 0;
          bv = (b.userLns != null && poolLns > 0) ? b.userLns / poolLns : 0;
        }
        return (av - bv) * sortDir;
      });
    }

    function renderRow(r, rank, top3, postponed) {
      const pct = (r.bestshare / networkDiff * 100);
      const pctRaw = pct >= 0.01 ? pct.toFixed(2) + '%' : '&lt; 0.01%';
      const pctTip = pct > 100
        ? ` <span class="info-tip" data-tip="This share was sent before the last target was lowered">i</span>`
        : '';
      const idle = !r.lastshare || (Date.now() / 1000 - r.lastshare) >= 300;
      const icon = idle ? '<span class="miner-idle-icon">💤</span>' : '<span class="miner-active-icon">⛏️</span>';
      const medal = bsMedals[top3.indexOf(r.address)];
      const bsValue = `${formatDiffCompact(r.bestshare)} (${pctRaw})${pctTip}`;
      const bsCell = medal ? medal + ' ' + bsValue : bsValue;
      let payoutStr = '—';
      let payoutUsd = '';
      if (!postponed) {
        // work.payouts[address] is the pool's own already-computed BCH amount —
        // authoritative, and unaffected by /users/ herp going stale for a miner
        // that's since gone idle. Only fall back to the client-side estimate
        // (share ratio × block reward) if that address is missing from it.
        const authoritative = work.payouts?.[r.address];
        if (authoritative != null) {
          payoutStr = authoritative.toFixed(8) + ' BCH';
          const usd = formatUsd(authoritative);
          if (usd) payoutUsd = `<div class="bs-payout-usd">${usd}</div>`;
        } else if (r.userLns != null && poolLns != null && poolLns > 0) {
          const base = (BLOCK_REWARD * 0.98 - 1) * (r.userLns / poolLns);
          payoutStr = base.toFixed(8) + ' BCH';
          const usd = formatUsd(base);
          if (usd) payoutUsd = `<div class="bs-payout-usd">${usd}</div>`;
        }
      }
      return `<tr>
        <td>${rank}</td>
        <td><code class="bs-address" data-address="${escapeHtml(r.address)}">${escapeHtml(r.address)}</code></td>
        <td>${idle ? icon : `${icon} ${escapeHtml(parseHashrateStr(r.hashrate1m))}`}</td>
        <td class="col-bs">${bsCell}</td>
        <td class="col-payout">${payoutStr}${payoutUsd}</td>
        <td class="col-payout">${r.userLns != null ? formatDiffCompact(r.userLns) : '—'}</td>
      </tr>`;
    }

    function renderPendingRow(addr, rank) {
      return `<tr>
        <td>${rank}</td>
        <td><code class="bs-address" data-address="${escapeHtml(addr)}">${escapeHtml(addr)}</code></td>
        <td class="bs-pending">—</td>
        <td class="col-bs bs-pending">—</td>
        <td class="col-payout bs-pending">—</td>
        <td class="col-payout bs-pending">—</td>
      </tr>`;
    }

    function renderCutoffRow() {
      return `<tr class="bs-cutoff-row"><td colspan="6"><div class="bs-cutoff-inner">
        <span class="bs-cutoff-line"></span>
        Top 100 payout cutoff — payouts for addresses below will be postponed to next blocks
        <span class="bs-cutoff-line"></span>
      </div></td></tr>`;
    }

    function renderBestSharesBody() {
      const loaded = [];
      const pending = [];
      for (const addr of addresses) {
        if (!userData.has(addr)) pending.push(addr);
        else if (userData.get(addr) !== null) loaded.push(userData.get(addr));
      }

      const postponedLoaded = [];
      const postponedPending = [];
      for (const addr of postponedAddresses) {
        if (!userData.has(addr)) postponedPending.push(addr);
        else if (userData.get(addr) !== null) postponedLoaded.push(userData.get(addr));
      }

      const top3 = [...loaded]
        .sort((a, b) => b.bestshare - a.bestshare)
        .slice(0, 3)
        .map(r => r.address);

      const sortedLoaded = sortRows(loaded);
      const sortedPostponedLoaded = sortRows(postponedLoaded);

      table.querySelectorAll('th[data-sort]').forEach(th => {
        const active = th.dataset.sort === sortCol;
        th.classList.toggle('sort-active', active);
        th.textContent = th.dataset.label + (active ? (sortDir === -1 ? ' ▼' : ' ▲') : '');
      });

      let rank = 1;
      const rows = [];
      sortedLoaded.forEach(r => rows.push(renderRow(r, rank++, top3, false)));
      pending.forEach(a => rows.push(renderPendingRow(a, rank++)));

      if (postponedAddresses.length > 0) {
        rows.push(renderCutoffRow());
        sortedPostponedLoaded.forEach(r => rows.push(renderRow(r, rank++, top3, true)));
        postponedPending.forEach(a => rows.push(renderPendingRow(a, rank++)));
      }

      // Patched in place, row by row, rather than replacing the whole tbody:
      // this is re-run every time a single address's fetch resolves (rows
      // stream in one at a time), and a full innerHTML reset would recreate
      // every <tr> — including already-loaded ones whose content hasn't
      // changed — restarting the pickaxe icon's CSS animation on all of
      // them each time. Only rows whose rendered HTML actually differs get
      // touched, so unaffected rows keep their DOM node and their animation
      // keeps running uninterrupted.
      const tbody = table.querySelector('tbody');
      const temp = document.createElement('tbody');
      temp.innerHTML = rows.join('');
      const newRows = [...temp.children];
      const oldRows = [...tbody.children];
      newRows.forEach((newRow, i) => {
        const oldRow = oldRows[i];
        if (!oldRow) tbody.appendChild(newRow);
        else if (oldRow.outerHTML !== newRow.outerHTML) tbody.replaceChild(newRow, oldRow);
      });
      for (let i = newRows.length; i < oldRows.length; i++) oldRows[i].remove();
    }

    table.innerHTML = `
      <thead><tr>
        <th>#</th>
        <th>Address</th>
        <th data-sort="hashrate" data-label="Hashrate" class="sort-th">Hashrate</th>
        <th data-sort="bestshare" data-label="Best Share" class="sort-th col-bs">Best Share</th>
        <th data-sort="payout" data-label="Est. Payout" class="sort-th col-payout">Est. Payout</th>
        <th class="col-payout">Work Done</th>
      </tr></thead>
      <tbody></tbody>`;

    table.querySelectorAll('th[data-sort]').forEach(th => {
      th.addEventListener('click', () => {
        if (sortCol === th.dataset.sort) sortDir *= -1;
        else { sortCol = th.dataset.sort; sortDir = -1; }
        renderBestSharesBody();
      });
    });

    loading.classList.add('hidden');
    content.classList.remove('hidden');
    refreshBestSharesUsd = renderBestSharesBody;
    renderBestSharesBody();

    // Fetch each user individually; update their row as data arrives. "Work
    // done" is herp (this round's live contribution, which resets to 0 once
    // a miner goes idle) PLUS accumulated (shares carried over from being
    // postponed in an earlier round) — either alone can read 0 for an
    // address that's actually owed a real amount, so both are needed to get
    // the true total. work.postponed[addr] is only a last-resort fallback,
    // for when the /users/ call itself fails.
    allAddresses.forEach(addr => {
      const postponedShares = work.postponed?.[addr] ?? null;
      fetch(`${API_BASE}/users/${encodeURIComponent(addr)}`, { cache: 'no-cache' })
        .then(r => r.ok ? r.json() : null)
        .then(data => {
          if (data) {
            const liveShares = data.herp ?? data.lns ?? data.shares ?? 0;
            userData.set(addr, {
              address:    addr,
              bestshare:  data.bestshare ?? 0,
              hashrate1m: data.hashrate1m ?? null,
              userLns:    liveShares + (data.accumulated ?? 0),
              lastshare:  data.lastshare ?? data.last_share ?? data.lastShareTime ?? null
            });
          } else if (postponedShares != null) {
            userData.set(addr, { address: addr, bestshare: 0, hashrate1m: null, userLns: postponedShares, lastshare: null });
          } else {
            userData.set(addr, null);
          }
          renderBestSharesBody();
        })
        .catch(() => {
          userData.set(addr, postponedShares != null
            ? { address: addr, bestshare: 0, hashrate1m: null, userLns: postponedShares, lastshare: null }
            : null);
          renderBestSharesBody();
        });
    });

  } catch (err) {
    bestSharesLoaded = false;
    console.warn('Best shares unavailable:', err.message);
    loading.textContent = 'Could not load best shares.';
  }
}
