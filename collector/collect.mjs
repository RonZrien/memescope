// memescope collector — runs every ~15 minutes in GitHub Actions.
// Discovers new meme tokens on Solana / Base / Ethereum, snapshots every tracked
// token, follows each one for 30 days, and learns which early signals came
// before a token went 2x+ (data/summary.json).
// No dependencies: Node 20+ (global fetch).

import fs from 'node:fs';
import path from 'node:path';

const DATA = process.env.DATA_DIR || path.resolve('data-out');
const NOW = Number(globalThis.__NOW_MS || process.env.NOW_MS || Date.now());
const T = Math.floor(NOW / 1000);
const MOCK = process.env.MOCK_DIR || ''; // offline tests: read responses from files

const CHAINS = [
  { ds: 'solana', gt: 'solana', label: 'Solana' },
  { ds: 'base', gt: 'base', label: 'Base' },
  { ds: 'ethereum', gt: 'eth', label: 'Ethereum' },
];
const DS_CHAINS = new Set(CHAINS.map(c => c.ds));
const GT_TO_DS = Object.fromEntries(CHAINS.map(c => [c.gt, c.ds]));
const GOPLUS_ID = { base: '8453', ethereum: '1' };

const CFG = {
  trackDays: 30,
  minLiq: 3000,          // USD liquidity to start tracking
  maxAgeHours: 72,       // only tokens whose pair is younger than this
  maxNewPerRun: 150,
  maxTracked: 8000,      // total records kept
  deadLiq: 800,          // below this liquidity a token counts as dead
  deadHours: 6,          // ...for this long
  fastHours: 24,         // snapshot every run while younger than this, else hourly
  riskChecksPerRun: 45,
  candleChecksPerRun: 15, // minute-candle downloads per run
  walletChecksPerRun: 20, // GeckoTerminal trade lookups per run (30 calls/min shared)
  earlyBuyers: 30,        // earliest distinct buyers kept per token
  smartMinResolved: 3,    // a wallet needs this many finished (24h) tokens to be judged
  smartMinWinRate: 0.5,   // ...and at least this share of them hit 2x
  botTokens: 150,         // wallets in more tokens than this are bots/routers, never "smart"
  xChecksPerRun: 40,      // X searches per run (only with TWITTERAPI_KEY)
  winMultiple: 2,        // "winner" = reached 2x within 24h of discovery
};

// ---------- io ----------
const rd = (f, d) => { try { return JSON.parse(fs.readFileSync(path.join(DATA, f), 'utf8')); } catch { return d; } };
const wr = (f, v) => { const p = path.join(DATA, f); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, JSON.stringify(v)); };
const sleep = ms => (MOCK || process.env.NO_SLEEP) ? Promise.resolve() : new Promise(r => setTimeout(r, ms));
const log = (...a) => console.log(new Date(NOW).toISOString(), ...a);

let calls = 0, fails = 0;
async function getJSON(url, { tries = 3, wait = 1500, headers = {} } = {}) {
  calls++;
  if (MOCK) {
    const key = url.replace(/^https?:\/\//, '').replace(/[^a-z0-9]+/gi, '_').slice(0, 180);
    try { return JSON.parse(fs.readFileSync(path.join(MOCK, key + '.json'), 'utf8')); } catch { return null; }
  }
  for (let i = 0; i < tries; i++) {
    try {
      const ctl = new AbortController(); const to = setTimeout(() => ctl.abort(), 20000);
      const r = await fetch(url, { signal: ctl.signal, headers: { accept: 'application/json', 'user-agent': 'memescope/1.0', ...headers } });
      clearTimeout(to);
      if (r.status === 429) { await sleep(wait * (i + 2)); continue; }
      if (!r.ok) { if (r.status >= 500) { await sleep(wait); continue; } fails++; return null; }
      return await r.json();
    } catch { await sleep(wait); }
  }
  fails++; return null;
}

const num = v => { const n = Number(v); return Number.isFinite(n) ? n : 0; };
const keyOf = (chain, addr) => `${chain}:${chain === 'solana' ? addr : addr.toLowerCase()}`;
const fileOf = k => 'series/' + k.replace(':', '_') + '.json';

// ---------- load state ----------
const state = rd('state.json', { tokens: {}, runs: 0, started: T });
const tokens = state.tokens;

// ---------- 1. discovery ----------
async function discover() {
  const found = new Map(); // key -> {chain, address, src:Set}
  const add = (chain, address, src, extra = {}) => {
    if (!DS_CHAINS.has(chain) || !address) return;
    const k = keyOf(chain, address);
    if (tokens[k]) { Object.assign(tokens[k].flags ||= {}, extra); return; }
    const f = found.get(k) || { chain, address, src: new Set(), extra: {} };
    f.src.add(src); Object.assign(f.extra, extra); found.set(k, f);
  };

  // DexScreener: newest token profiles + paid boosts
  const profiles = await getJSON('https://api.dexscreener.com/token-profiles/latest/v1');
  for (const p of Array.isArray(profiles) ? profiles : []) add(p.chainId, p.tokenAddress, 'profile', { profile: 1 });
  for (const u of ['https://api.dexscreener.com/token-boosts/latest/v1', 'https://api.dexscreener.com/token-boosts/top/v1']) {
    const b = await getJSON(u);
    for (const p of Array.isArray(b) ? b : []) add(p.chainId, p.tokenAddress, 'boost', { boosted: 1, boost: num(p.totalAmount || p.amount) });
  }

  // GeckoTerminal: newest pools + trending pools per chain (≈30 calls/min limit)
  for (const c of CHAINS) {
    for (const [kind, pages] of [['new_pools', 2], ['trending_pools', 1]]) {
      for (let pg = 1; pg <= pages; pg++) {
        const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${c.gt}/${kind}?page=${pg}`);
        await sleep(2200);
        for (const p of j?.data || []) {
          const id = p?.relationships?.base_token?.data?.id || '';
          const addr = id.slice(id.indexOf('_') + 1);
          add(GT_TO_DS[c.gt], addr, kind === 'new_pools' ? 'new' : 'trending');
        }
      }
    }
  }
  return found;
}

// ---------- DexScreener batch lookup ----------
async function pairsFor(chain, addrs) {
  const out = new Map();
  for (let i = 0; i < addrs.length; i += 30) {
    const batch = addrs.slice(i, i + 30);
    const j = await getJSON(`https://api.dexscreener.com/tokens/v1/${chain}/${batch.join(',')}`);
    await sleep(250);
    for (const p of Array.isArray(j) ? j : []) {
      const a = p?.baseToken?.address; if (!a) continue;
      const k = keyOf(chain, a);
      const prev = out.get(k);
      if (!prev || num(p.liquidity?.usd) > num(prev.liquidity?.usd)) out.set(k, p);
    }
  }
  return out;
}

const snapRow = p => [T, num(p.priceUsd), Math.round(num(p.liquidity?.usd)), Math.round(num(p.marketCap || p.fdv)),
  Math.round(num(p.volume?.m5)), Math.round(num(p.volume?.h1)), num(p.txns?.m5?.buys), num(p.txns?.m5?.sells),
  num(p.txns?.h1?.buys), num(p.txns?.h1?.sells)];

function socialsOf(p) {
  const s = { tw: 0, tg: 0, web: 0 };
  for (const x of p?.info?.socials || []) { if (/twitter|x/.test(x.type)) s.tw = 1; if (/telegram/.test(x.type)) s.tg = 1; }
  if ((p?.info?.websites || []).length) s.web = 1;
  return s;
}

// ---------- 2. admit new tokens ----------
async function admit(found) {
  const byChain = {};
  for (const [k, f] of found) (byChain[f.chain] ||= []).push(f.address);
  let added = 0;
  for (const [chain, addrs] of Object.entries(byChain)) {
    const pairs = await pairsFor(chain, addrs);
    for (const [k, p] of pairs) {
      if (added >= CFG.maxNewPerRun || tokens[k]) continue;
      const f = found.get(k); if (!f) continue;
      const liq = num(p.liquidity?.usd), price = num(p.priceUsd);
      const ageH = p.pairCreatedAt ? (NOW - p.pairCreatedAt) / 3.6e6 : 999;
      if (liq < CFG.minLiq || !price || ageH > CFG.maxAgeHours) continue;
      const h1b = num(p.txns?.h1?.buys), h1s = num(p.txns?.h1?.sells);
      tokens[k] = {
        c: chain, a: p.baseToken.address, n: (p.baseToken.name || '').slice(0, 40), s: (p.baseToken.symbol || '').slice(0, 16),
        dex: p.dexId, pair: p.pairAddress, url: p.url, img: p.info?.imageUrl || '',
        seen: T, born: p.pairCreatedAt ? Math.floor(p.pairCreatedAt / 1000) : T,
        src: [...f.src], flags: { ...f.extra }, soc: socialsOf(p),
        f0: { price, liq, mc: num(p.marketCap || p.fdv), v5: num(p.volume?.m5), v1: num(p.volume?.h1),
              b1: h1b, s1: h1s, pc1: num(p.priceChange?.h1), ageMin: Math.round(ageH * 60) },
        last: null, peak: { x: 1, t: T }, out: { x1h: 1, x6h: 1, x24h: 1, x7d: 1 },
        st: 'live', low: 0, rug: 0, risk: null, rc: 0, ls: 0,
      };
      added++;
    }
  }
  return added;
}

// ---------- 3. snapshot all live tokens ----------
async function track() {
  const live = Object.entries(tokens).filter(([, t]) => t.st === 'live');
  const byChain = {};
  for (const [k, t] of live) (byChain[t.c] ||= []).push(t.a);
  let snaps = 0;
  for (const [chain, addrs] of Object.entries(byChain)) {
    const pairs = await pairsFor(chain, addrs);
    for (const a of addrs) {
      const k = keyOf(chain, a), t = tokens[k];
      const p = pairs.get(k);
      const ageH = (T - t.seen) / 3600;
      if (ageH > CFG.trackDays * 24) { t.st = 'done'; continue; }
      if (!p) { t.miss = (t.miss || 0) + 1; if (t.miss > 8) t.st = 'dead'; continue; }
      t.miss = 0;
      const row = snapRow(p);
      const [, price, liq] = row;
      const prevLiq = t.last ? t.last[2] : t.f0.liq;
      // rug = liquidity pulled >80% between two snapshots
      if (prevLiq > 2000 && liq < prevLiq * 0.2) t.rug = 1;
      t.last = row; t.soc = socialsOf(p); if (p.boosts?.active) t.flags.boosted = 1;
      const x = t.f0.price ? price / t.f0.price : 1;
      if (x > t.peak.x) t.peak = { x, t: T };
      for (const [w, h] of [['x1h', 1], ['x6h', 6], ['x24h', 24], ['x7d', 168]]) if (ageH <= h && x > t.out[w]) t.out[w] = x;
      // dead detection
      if (liq < CFG.deadLiq) { t.low ||= T; if (T - t.low > CFG.deadHours * 3600) t.st = 'dead'; } else t.low = 0;
      // cadence: every run when young, hourly after
      const young = (T - t.seen) / 3600 < CFG.fastHours;
      if (young || T - (t.ls || 0) >= 3300 || t.st !== 'live') {
        const f = fileOf(k); const s = rd(f, []); s.push(row); wr(f, s); t.ls = T; snaps++;
      }
    }
  }
  return snaps;
}

// ---------- 4. safety checks ----------
async function riskChecks() {
  const due = Object.entries(tokens)
    .filter(([, t]) => t.st === 'live' && (t.rc === 0 || (t.rc === 1 && T - t.seen > 3600)))
    .sort((a, b) => a[1].rc - b[1].rc || b[1].seen - a[1].seen)
    .slice(0, CFG.riskChecksPerRun);
  let n = 0;
  for (const [k, t] of due) {
    let risk = null;
    if (t.c === 'solana') {
      const j = await getJSON(`https://api.rugcheck.xyz/v1/tokens/${t.a}/report/summary`, { tries: 2 });
      await sleep(700);
      if (j) {
        const flags = (j.risks || []).filter(r => r.level === 'danger' || r.level === 'warn').map(r => r.name).slice(0, 12);
        risk = { score: Math.min(100, num(j.score_normalised)), flags, lpLocked: num(j.lpLockedPct), danger: (j.risks || []).filter(r => r.level === 'danger').length };
      }
    } else {
      const id = GOPLUS_ID[t.c];
      const j = await getJSON(`https://api.gopluslabs.io/api/v1/token_security/${id}?contract_addresses=${t.a}`, { tries: 2 });
      await sleep(1200);
      const r = j?.result?.[t.a.toLowerCase()];
      if (r) {
        const flags = [];
        if (r.is_honeypot === '1') flags.push('Honeypot');
        if (num(r.sell_tax) > 0.1) flags.push(`Sell tax ${Math.round(num(r.sell_tax) * 100)}%`);
        if (num(r.buy_tax) > 0.1) flags.push(`Buy tax ${Math.round(num(r.buy_tax) * 100)}%`);
        if (r.is_mintable === '1') flags.push('Mintable');
        if (r.hidden_owner === '1') flags.push('Hidden owner');
        if (r.can_take_back_ownership === '1') flags.push('Can reclaim ownership');
        if (r.owner_change_balance === '1') flags.push('Owner can change balances');
        if (r.is_open_source === '0') flags.push('Unverified contract');
        if (r.cannot_sell_all === '1') flags.push('Cannot sell all');
        if (r.transfer_pausable === '1') flags.push('Transfers pausable');
        if (r.is_blacklisted === '1') flags.push('Blacklist');
        const top10 = (r.holders || []).filter(h => !h.is_locked && !/pool|dead|burn/i.test(h.tag || '')).slice(0, 10).reduce((s, h) => s + num(h.percent), 0);
        if (top10 > 0.3) flags.push(`Top holders ${Math.round(top10 * 100)}%`);
        const lp = (r.lp_holders || []).filter(h => h.is_locked === 1 || /dead|burn|lock/i.test(h.tag || '')).reduce((s, h) => s + num(h.percent), 0);
        const danger = ['Honeypot', 'Cannot sell all', 'Owner can change balances', 'Hidden owner'].filter(f => flags.includes(f)).length + (num(r.sell_tax) > 0.25 ? 1 : 0);
        risk = { score: Math.min(100, danger * 35 + flags.length * 8), flags, lpLocked: Math.round(lp * 100), danger, holders: num(r.holder_count), top10: Math.round(top10 * 100) };
      }
    }
    t.rc++;
    if (risk) { t.risk = risk; n++; }
  }
  return n;
}

// ---------- 4a. minute candles: the full price path, not just our snapshots ----------
const C_AT = [600, 3 * 3600, 16 * 3600, 25 * 3600]; // download after 10m, 3h, 16h, 25h (1000 candles = 16.6h each)
const cfile = k => 'candles/' + k.replace(':', '_') + '.json';
async function candleScan() {
  const due = Object.entries(tokens)
    .filter(([, t]) => t.pair && t.st !== 'done' && (t.oc || 0) < C_AT.length && T - t.seen >= C_AT[t.oc || 0])
    .sort((a, b) => (a[1].oc || 0) - (b[1].oc || 0) || a[1].seen - b[1].seen)
    .slice(0, CFG.candleChecksPerRun);
  let n = 0;
  for (const [k, t] of due) {
    const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${GT_OF[t.c]}/pools/${t.pair}/ohlcv/minute?aggregate=1&limit=1000&currency=usd&token=base`, { tries: 1 });
    await sleep(2300);
    if (!j && (t.ocf = (t.ocf || 0) + 1) < 3) continue; // rate-limited: retry next run
    t.oc = (t.oc || 0) + 1; t.ocf = 0;
    const list = j?.data?.attributes?.ohlcv_list; if (!Array.isArray(list) || !list.length) continue;
    const old = rd(cfile(k), []);
    const m = new Map(old.map(c => [c[0], c]));
    for (const c of list) m.set(c[0], [c[0], sig(num(c[1])), sig(num(c[2])), sig(num(c[3])), sig(num(c[4])), Math.round(num(c[5]))]);
    const cs = [...m.values()].sort((a, b) => a[0] - b[0]).filter(c => c[0] <= t.seen + 25 * 3600);
    wr(cfile(k), cs);
    applyCandles(t, cs);
    n++;
  }
  return n;
}
// exact outcomes from 1-minute closes (snapshots every few minutes miss fast pumps and dumps)
function applyCandles(t, cs) {
  const p0 = t.f0.price; if (!p0 || !cs.length) return;
  const before = cs.filter(c => c[0] < t.seen), after = cs.filter(c => c[0] >= t.seen - 60);
  if (before.length) {
    const first = before[0][1] || before[0][4], hi = Math.max(...before.map(c => c[4]));
    t.pre = { x: first ? Math.round(100 * p0 / first) / 100 : null, peak: first ? Math.round(100 * hi / first) / 100 : null, min: before.length };
  }
  let peak = t.peak.x, peakT = t.peak.t, low = Infinity;
  for (const c of after) {
    const x = c[4] / p0, hrs = (c[0] - t.seen) / 3600;
    for (const [w, h] of [['x1h', 1], ['x6h', 6], ['x24h', 24], ['x7d', 168]]) if (hrs <= h && x > t.out[w]) t.out[w] = x;
    if (x > peak) { peak = x; peakT = c[0]; }
    if (hrs <= 1) low = Math.min(low, x);
  }
  t.peak = { x: peak, t: peakT };
  if (low < Infinity) t.out.low1h = Math.round(low * 100) / 100; // worst drop in the first hour
  t.cdl = cs.length;
}

// ---------- 4b. wallets: who buys each token ----------
const wallets = rd('wallets.json', {}); // "chain:addr" -> { b: [tokenKeys], n, f, l, v }
const GT_OF = Object.fromEntries(CHAINS.map(c => [c.ds, c.gt]));
const wkey = (chain, a) => `${chain}:${chain === 'solana' ? a : String(a).toLowerCase()}`;
async function walletScan() {
  // check 1 at admission, check 2 after the first hour (who kept buying)
  const due = Object.entries(tokens)
    .filter(([, t]) => t.st === 'live' && t.pair && ((t.wc || 0) === 0 || (t.wc === 1 && T - t.seen > 3600)))
    .sort((a, b) => (a[1].wc || 0) - (b[1].wc || 0) || b[1].seen - a[1].seen)
    .slice(0, CFG.walletChecksPerRun);
  let n = 0;
  for (const [k, t] of due) {
    const j = await getJSON(`https://api.geckoterminal.com/api/v2/networks/${GT_OF[t.c]}/pools/${t.pair}/trades`, { tries: 1 });
    await sleep(2300);
    if (!j && (t.wcf = (t.wcf || 0) + 1) < 3) continue; // rate-limited: retry next run
    t.wc = (t.wc || 0) + 1; t.wcf = 0;
    const trades = (j?.data || []).map(d => d.attributes || {}).filter(a => a.tx_from_address)
      .sort((a, b) => String(a.block_timestamp).localeCompare(String(b.block_timestamp)));
    if (!trades.length) continue;
    const buys = new Map(), sells = new Map();
    for (const a of trades) {
      const m = a.kind === 'sell' ? sells : buys;
      m.set(a.tx_from_address, (m.get(a.tx_from_address) || 0) + num(a.volume_in_usd));
    }
    const bv = [...buys.values()].reduce((x, y) => x + y, 0), sv = [...sells.values()].reduce((x, y) => x + y, 0);
    const top = bv ? Math.max(...buys.values()) / bv : 0;
    const prev = t.w || {};
    const early = [...new Set([...(prev.e || []), ...buys.keys()])].slice(0, CFG.earlyBuyers);
    t.w = {
      e: early,                                          // earliest distinct buyers
      ub: Math.max(prev.ub || 0, buys.size), us: Math.max(prev.us || 0, sells.size),
      bv: Math.round(bv), sv: Math.round(sv), top: Math.round(top * 100),
      ub0: prev.ub0 ?? buys.size, top0: prev.top0 ?? Math.round(top * 100), // at discovery
      dumped: [...buys.keys()].filter(a => sells.has(a)).length,             // bought and already sold
      span: trades.length > 1 ? Math.round((Date.parse(trades.at(-1).block_timestamp) - Date.parse(trades[0].block_timestamp)) / 60000) : 0,
    };
    for (const a of early) {
      const wk = wkey(t.c, a), w = wallets[wk] ||= { b: [], n: 0, f: T, l: T, v: 0 };
      if (!w.b.includes(k)) { w.n++; if (w.b.length < 60) w.b.push(k); }
      w.l = T; w.v += Math.round(buys.get(a) || 0);
    }
    n++;
  }
  return n;
}

// wallet record as of a cutoff: only tokens whose 24h result was known before `cutoff`
function walletRec(wk, cutoff, skipKey) {
  const w = wallets[wk]; if (!w) return null;
  let r = 0, win = 0, rug = 0;
  for (const k of w.b) {
    if (k === skipKey) continue;
    const t = tokens[k]; if (!t || t.seen + 86400 > cutoff) continue;
    r++; if (t.out.x24h >= CFG.winMultiple) win++; if (t.rug) rug++;
  }
  return { r, win, rug, n: w.n };
}
let BASE_RATE = 0;
function isSmart(rec) { return rec && rec.n <= CFG.botTokens && rec.r >= CFG.smartMinResolved && rec.win / rec.r >= Math.max(CFG.smartMinWinRate, BASE_RATE * 1.5); }
function isRugger(rec) { return rec && rec.n <= CFG.botTokens && rec.rug >= 2; }
function walletSignals(k, t, cutoff) {
  if (!t.w) return null;
  let sm = 0, rg = 0; const smw = [];
  for (const a of t.w.e) {
    const rec = walletRec(wkey(t.c, a), cutoff, k);
    if (isSmart(rec)) { sm++; if (smw.length < 6) smw.push(a); }
    if (isRugger(rec)) rg++;
  }
  return { sm, rg, smw };
}
function walletBoard() {
  const out = [];
  for (const [wk, w] of Object.entries(wallets)) {
    if (w.n < CFG.smartMinResolved || w.n > CFG.botTokens) continue;
    const rec = walletRec(wk, T, null);
    if (!rec || rec.r < CFG.smartMinResolved) continue;
    const [c, a] = [wk.slice(0, wk.indexOf(':')), wk.slice(wk.indexOf(':') + 1)];
    out.push({ c, a, n: w.n, r: rec.r, win: rec.win, rug: rec.rug, wr: Math.round(100 * rec.win / rec.r) / 100, v: w.v, l: w.l, smart: isSmart(rec),
      toks: w.b.slice(-20).map(k => tokens[k] && { k, s: tokens[k].s, x24: Math.round(tokens[k].out.x24h * 100) / 100, peak: Math.round(tokens[k].peak.x * 100) / 100, rug: tokens[k].rug, seen: tokens[k].seen }).filter(Boolean) });
  }
  const smart = out.filter(x => x.smart).sort((a, b) => b.win - a.win || b.wr - a.wr).slice(0, 150);
  const ruggers = out.filter(x => x.rug >= 2).sort((a, b) => b.rug - a.rug).slice(0, 50);
  return { smart, ruggers, total: Object.keys(wallets).length, judged: out.length };
}
function pruneWallets() {
  let n = 0;
  for (const [wk, w] of Object.entries(wallets)) {
    w.b = w.b.filter(k => tokens[k]);
    if (!w.b.length || (w.b.length === 1 && T - w.l > 3 * 86400)) { delete wallets[wk]; n++; }
  }
  return n;
}

// ---------- 4c. X (Twitter) mentions — only when TWITTERAPI_KEY is set ----------
const XKEY = process.env.TWITTERAPI_KEY || '';
const X_AT = [0, 3600, 6 * 3600, 24 * 3600]; // search at discovery, 1h, 6h, 24h
async function xScan() {
  if (!XKEY) return 0;
  const due = Object.entries(tokens)
    .filter(([, t]) => t.st === 'live' && (t.xc || 0) < X_AT.length && T - t.seen >= X_AT[t.xc || 0])
    .sort((a, b) => (a[1].xc || 0) - (b[1].xc || 0) || b[1].seen - a[1].seen)
    .slice(0, CFG.xChecksPerRun);
  let n = 0;
  for (const [, t] of due) {
    const q = encodeURIComponent(`"${t.a}"`);
    const j = await getJSON(`https://api.twitterapi.io/twitter/tweet/advanced_search?query=${q}&queryType=Latest`, { tries: 2, headers: { 'X-API-Key': XKEY } });
    await sleep(300);
    t.xc = (t.xc || 0) + 1;
    if (!j || !Array.isArray(j.tweets)) continue;
    const tw = j.tweets;
    const fol = tw.reduce((s, x) => s + num(x.author?.followers), 0);
    const big = tw.reduce((m, x) => Math.max(m, num(x.author?.followers)), 0);
    const eng = tw.reduce((s, x) => s + num(x.likeCount) + num(x.retweetCount) + num(x.replyCount), 0);
    const authors = new Set(tw.map(x => x.author?.userName)).size;
    (t.xs ||= []).push({ t: T, n: tw.length, more: j.has_next_page ? 1 : 0, au: authors, fol, big, eng, ver: tw.filter(x => x.author?.isBlueVerified).length });
    const tops = [...(t.xtop || []), ...tw.map(x => ({ id: String(x.id), u: x.author?.userName || '', f: num(x.author?.followers), txt: String(x.text || '').slice(0, 160),
      l: num(x.likeCount), r: num(x.retweetCount), v: num(x.viewCount), t: Math.floor(Date.parse(x.createdAt) / 1000) || T }))];
    const seenIds = new Set();
    t.xtop = tops.filter(x => !seenIds.has(x.id) && seenIds.add(x.id)).sort((a, b) => (b.l + 2 * b.r + b.f / 1000) - (a.l + 2 * a.r + a.f / 1000)).slice(0, 5);
    n++;
  }
  return n;
}

// ---------- 5. learn patterns ----------
const FEATURES = [
  // [id, label (Hebrew), getter, kind]
  ['liq', 'נזילות בגילוי ($)', t => t.f0.liq, 'num'],
  ['mc', 'שווי שוק בגילוי ($)', t => t.f0.mc, 'num'],
  ['v1', 'נפח בשעה האחרונה ($)', t => t.f0.v1, 'num'],
  ['tx1', 'עסקאות בשעה', t => t.f0.b1 + t.f0.s1, 'num'],
  ['br', 'יחס קונים (%)', t => (t.f0.b1 + t.f0.s1) ? 100 * t.f0.b1 / (t.f0.b1 + t.f0.s1) : null, 'num'],
  ['vl', 'נפח ביחס לנזילות', t => t.f0.liq ? t.f0.v1 / t.f0.liq : null, 'num'],
  ['age', 'גיל המטבע בגילוי (דקות)', t => t.f0.ageMin, 'num'],
  ['pc1', 'שינוי מחיר בשעה לפני הגילוי (%)', t => t.f0.pc1, 'num'],
  ['pre', 'כמה עלה מההשקה עד הגילוי (×)', t => t.pre?.x ?? null, 'num'],
  ['risk', 'ציון סיכון (גבוה = מסוכן)', t => t.risk ? t.risk.score : null, 'num'],
  ['tw', 'יש טוויטר', t => t.soc?.tw ? 1 : 0, 'bool'],
  ['tg', 'יש טלגרם', t => t.soc?.tg ? 1 : 0, 'bool'],
  ['web', 'יש אתר', t => t.soc?.web ? 1 : 0, 'bool'],
  ['boost', 'קנה קידום ב-DexScreener', t => t.flags?.boosted ? 1 : 0, 'bool'],
  ['prof', 'יש פרופיל ב-DexScreener', t => t.flags?.profile ? 1 : 0, 'bool'],
  ['danger', 'יש דגל סכנה בבדיקת בטיחות', t => t.risk ? (t.risk.danger > 0 ? 1 : 0) : null, 'bool'],
  ['lpl', 'נזילות נעולה/שרופה', t => t.risk ? (t.risk.lpLocked >= 80 ? 1 : 0) : null, 'bool'],
  ['sm', 'ארנקים חכמים בין הקונים הראשונים', t => t._ws ? t._ws.sm : null, 'num'],
  ['smy', 'יש לפחות ארנק חכם אחד', t => t._ws ? (t._ws.sm > 0 ? 1 : 0) : null, 'bool'],
  ['rgw', 'קונים שהיו בראגים קודמים', t => t._ws ? t._ws.rg : null, 'num'],
  ['ub0', 'קונים שונים בגילוי', t => t.w ? t.w.ub0 : null, 'num'],
  ['top0', 'הקונה הגדול (% מנפח הקנייה)', t => t.w ? t.w.top0 : null, 'num'],
  ['xn', 'פוסטים ב-X בגילוי', t => t.xs?.[0] ? t.xs[0].n + (t.xs[0].more ? 1 : 0) : null, 'num'],
  ['xfol', 'עוקבים של מי שפרסם ב-X בגילוי', t => t.xs?.[0] ? t.xs[0].fol : null, 'num'],
  ['xbig', 'החשבון הגדול שפרסם ב-X בגילוי', t => t.xs?.[0] ? t.xs[0].big : null, 'num'],
];

const quantiles = (arr, qs) => { const s = [...arr].sort((a, b) => a - b); return qs.map(q => s[Math.min(s.length - 1, Math.floor(q * s.length))]); };
const median = a => a.length ? quantiles(a, [0.5])[0] : null;

function learn() {
  const all = Object.values(tokens);
  const done = all.filter(t => T - t.seen >= 24 * 3600); // full 24h window observed
  BASE_RATE = done.length ? done.filter(t => t.out.x24h >= CFG.winMultiple).length / done.length : 0;
  // wallet signals as they were at discovery time (no peeking at later results)
  for (const [k, t] of Object.entries(tokens)) Object.defineProperty(t, '_ws', { value: walletSignals(k, t, t.seen), enumerable: false, configurable: true, writable: true });
  const win = t => t.out.x24h >= CFG.winMultiple;
  const base = done.length ? done.filter(win).length / done.length : 0;
  const features = [];
  for (const [id, label, get, kind] of FEATURES) {
    const rows = done.map(t => [get(t), win(t)]).filter(([v]) => v !== null && v !== undefined && Number.isFinite(v));
    if (rows.length < 30) { features.push({ id, label, kind, n: rows.length, buckets: [] }); continue; }
    let buckets;
    if (kind === 'bool') {
      buckets = [1, 0].map(v => { const r = rows.filter(x => x[0] === v); return { name: v ? 'כן' : 'לא', lo: v, hi: v, n: r.length, wr: r.length ? r.filter(x => x[1]).length / r.length : 0 }; });
    } else {
      const cuts = [...new Set(quantiles(rows.map(r => r[0]), [0.2, 0.4, 0.6, 0.8]))];
      const edges = [-Infinity, ...cuts, Infinity];
      buckets = [];
      for (let i = 0; i < edges.length - 1; i++) {
        const r = rows.filter(x => x[0] >= edges[i] && x[0] < edges[i + 1]);
        if (r.length) buckets.push({ lo: edges[i], hi: edges[i + 1], n: r.length, wr: r.filter(x => x[1]).length / r.length });
      }
    }
    for (const b of buckets) b.lift = base ? b.wr / base : 0;
    features.push({ id, label, kind, n: rows.length, buckets });
  }
  // strongest single signals
  const signals = features.flatMap(f => f.buckets.filter(b => b.n >= 20).map(b => ({ id: f.id, label: f.label, kind: f.kind, ...b })))
    .sort((a, b) => b.lift - a.lift);
  // per-chain stats
  const chains = CHAINS.map(c => {
    const d = done.filter(t => t.c === c.ds);
    return { chain: c.ds, label: c.label, n: d.length, winRate: d.length ? d.filter(win).length / d.length : 0,
      rugRate: d.length ? d.filter(t => t.rug).length / d.length : 0, deadRate: d.length ? d.filter(t => t.st === 'dead').length / d.length : 0,
      medPeakX: median(d.map(t => t.peak.x)), medHoursToPeak: median(d.filter(win).map(t => (t.peak.t - t.seen) / 3600)) };
  });
  return { base, nDone: done.length, nAll: all.length, features, signals: signals.slice(0, 12), worst: signals.slice(-8).reverse(), chains };
}

// score a token by the learned bucket lifts (naive, explainable)
function score(t, model) {
  if (!model.nDone || model.nDone < 100) return null;
  let logSum = 0, used = 0;
  for (const [id, , get] of FEATURES) {
    const f = model.features.find(x => x.id === id); if (!f || !f.buckets.length) continue;
    const v = get(t); if (v === null || v === undefined || !Number.isFinite(v)) continue;
    const b = f.buckets.find(b => v >= b.lo && (v < b.hi || (f.kind === 'bool' && v === b.hi)));
    if (!b || b.n < 20 || !b.lift) continue;
    logSum += Math.log(Math.max(0.2, Math.min(5, b.lift))); used++;
  }
  return used ? Math.round(100 * Math.exp(logSum / Math.sqrt(used))) / 100 : null;
}

// ---------- 6. summary for the dashboard ----------
const sig = v => (v && Number.isFinite(v)) ? Number(v.toPrecision(4)) : 0;
const r2 = v => Math.round(v * 100) / 100;
function row(k, t, model) {
  const l = t.last || [t.seen, t.f0.price, t.f0.liq, t.f0.mc, t.f0.v5, t.f0.v1, 0, 0, t.f0.b1, t.f0.s1];
  const o = {
    k, c: t.c, a: t.a, n: t.n, s: t.s, dex: t.dex, pair: t.pair, pre: t.pre || null, low1h: t.out.low1h ?? null, cdl: t.cdl || 0, seen: t.seen, born: t.born, st: t.st, src: t.src,
    price: sig(l[1]), liq: l[2], mc: l[3], v5: l[4], v1: l[5], b5: l[6], s5: l[7], b1: l[8], s1: l[9], lt: l[0],
    x: r2(t.f0.price ? l[1] / t.f0.price : 1), peak: r2(t.peak.x), peakT: t.peak.t,
    out: { x1h: r2(t.out.x1h), x6h: r2(t.out.x6h), x24h: r2(t.out.x24h), x7d: r2(t.out.x7d) },
    rug: t.rug, soc: t.soc, fl: t.flags, risk: t.risk,
    f0: { ...t.f0, price: sig(t.f0.price), liq: Math.round(t.f0.liq), mc: Math.round(t.f0.mc), v5: Math.round(t.f0.v5), v1: Math.round(t.f0.v1), pc1: r2(t.f0.pc1) },
  };
  if (t.st === 'live') o.sc = score(t, model);
  if (t.w) { const now = walletSignals(k, t, T); o.w = { ub: t.w.ub, us: t.w.us, bv: t.w.bv, sv: t.w.sv, top: t.w.top, dumped: t.w.dumped, sm: now?.sm || 0, rg: now?.rg || 0, smw: now?.smw || [], e: t.w.e.slice(0, 10) }; }
  if (t.xs) o.xs = t.xs, o.xtop = t.xtop || [];
  return o;
}
function summarize(model) {
  const all = Object.entries(tokens).map(([k, t]) => row(k, t, model)).sort((a, b) => b.seen - a.seen);
  const recent = all.filter(t => t.st === 'live' || T - t.seen < 72 * 3600);
  const older = all.filter(t => !(t.st === 'live' || T - t.seen < 72 * 3600));
  const head = { updated: T, started: state.started, runs: state.runs, cfg: CFG };
  wr('archive.json', { ...head, tokens: older });
  wr('wallets-top.json', { ...head, ...walletBoard(), xOn: !!XKEY });
  return { ...head, model, xOn: !!XKEY, wallets: Object.keys(wallets).length, archived: older.length, tokens: recent,
    stats: { live: all.filter(t => t.st === 'live').length, dead: all.filter(t => t.st === 'dead').length, done: all.filter(t => t.st === 'done').length, total: all.length } };
}

// ---------- prune ----------
function prune() {
  const keys = Object.keys(tokens);
  if (keys.length <= CFG.maxTracked) return 0;
  const drop = keys.filter(k => tokens[k].st !== 'live').sort((a, b) => tokens[a].seen - tokens[b].seen).slice(0, keys.length - CFG.maxTracked);
  for (const k of drop) { delete tokens[k]; for (const f of [fileOf(k), cfile(k)]) { try { fs.unlinkSync(path.join(DATA, f)); } catch {} } }
  return drop.length;
}

// ---------- main ----------
const t0 = Date.now();
const found = await discover();
const added = await admit(found);
const snaps = await track();
const checked = await riskChecks();
const wscan = await walletScan();
const xscan = await xScan();
const cscan = await candleScan();
const pruned = prune();
const wpruned = pruneWallets();
state.runs++; state.last = T;
const model = learn();
wr('state.json', state);
wr('wallets.json', wallets);
wr('summary.json', summarize(model));
const runlog = rd('runs.json', []); runlog.push({ t: T, found: found.size, added, snaps, checked, wscan, xscan, cscan, wpruned, pruned, calls, fails, ms: Date.now() - t0 });
wr('runs.json', runlog.slice(-3000));
log(`found ${found.size} new candidates, admitted ${added}, snapshots ${snaps}, risk checks ${checked}, wallet scans ${wscan}, candle downloads ${cscan}, X scans ${xscan}${XKEY ? '' : ' (no TWITTERAPI_KEY)'}, wallets ${Object.keys(wallets).length}, pruned ${pruned}, api calls ${calls} (${fails} failed), ${Date.now() - t0}ms`);
