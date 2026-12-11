// Offline simulation: fake DexScreener/GeckoTerminal/RugCheck/GoPlus APIs with a
// synthetic market, then run the collector every 15 min for N simulated days.
// usage: node test/sim.mjs <days> <outdir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DAYS = Number(process.argv[2] || 3);
const OUT = path.resolve(process.argv[3] || 'test/out');
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
process.env.DATA_DIR = OUT; process.env.NO_SLEEP = '1'; process.env.TWITTERAPI_KEY = 'sim';

let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
const chains = ['solana', 'base', 'ethereum'], gt = { solana: 'solana', base: 'base', ethereum: 'eth' };
const market = []; // tokens
let now = Date.UTC(2026, 11, 1);
const b58 = () => Array.from({ length: 44 }, () => '123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz'[Math.floor(rnd() * 57)]).join('');
const hex = () => '0x' + Array.from({ length: 40 }, () => '0123456789abcdef'[Math.floor(rnd() * 16)]).join('');
const names = ['PEPE', 'DOGE', 'CAT', 'MOON', 'WIF', 'BONK', 'FROG', 'TRUMP', 'APE', 'GIGA', 'CHAD', 'MEW', 'POPCAT', 'SLERF'];

function spawn() {
  const c = chains[Math.floor(rnd() * (rnd() < 0.6 ? 1 : 3))];
  const tw = rnd() < 0.5, tg = rnd() < 0.4, danger = rnd() < 0.3;
  const q = (tw ? 0.5 : 0) + (tg ? 0.2 : 0) - (danger ? 0.8 : 0) + rnd() * 0.8; // hidden quality
  market.push({
    c, a: c === 'solana' ? b58() : hex(), sym: names[Math.floor(rnd() * names.length)] + Math.floor(rnd() * 99),
    born: now, price: 0.00001 * (0.5 + rnd()), liq: 4000 + rnd() * 40000, drift: (q - 0.45) * 0.08, vol: 0.12 + rnd() * 0.1,
    rugAt: danger && rnd() < 0.6 ? now + rnd() * 30 * 3.6e6 : 0, tw, tg, danger, buyBias: 0.45 + q * 0.12 + rnd() * 0.1,
  });
}
function step(dtMin) {
  for (const t of market) {
    if (t.rugged) continue;
    if (t.rugAt && now > t.rugAt) { t.rugged = 1; t.liq *= 0.03; t.price *= 0.05; continue; }
    const ageH = (now - t.born) / 3.6e6;
    const d = t.drift * Math.exp(-ageH / 30) * (dtMin / 15) + (rnd() - 0.5) * t.vol;
    t.price *= Math.exp(d); t.liq *= Math.exp(d * 0.6);
  }
}
const pair = t => {
  const v1 = t.liq * (0.2 + rnd()) * Math.exp(-(now - t.born) / 3.6e6 / 48);
  const tx = Math.round(v1 / 120), b = Math.round(tx * Math.min(0.95, t.buyBias)), s = tx - b;
  return { chainId: t.c, dexId: t.c === 'solana' ? 'pumpswap' : 'uniswap', url: `https://dexscreener.com/${t.c}/${t.a}`, pairAddress: 'P' + t.a.slice(2, 20),
    baseToken: { address: t.a, name: t.sym + ' coin', symbol: t.sym }, priceUsd: String(t.price),
    txns: { m5: { buys: Math.round(b / 12), sells: Math.round(s / 12) }, h1: { buys: b, sells: s } },
    volume: { m5: v1 / 12, h1: v1, h24: v1 * 10 }, priceChange: { h1: (rnd() - 0.4) * 60 },
    liquidity: { usd: t.liq }, marketCap: t.price * 1e9, fdv: t.price * 1e9, pairCreatedAt: t.born,
    info: { socials: [...(t.tw ? [{ type: 'twitter', url: 'x' }] : []), ...(t.tg ? [{ type: 'telegram', url: 'x' }] : [])], websites: rnd() < 0.3 ? [{ url: 'x' }] : [] } };
};
const find = a => market.find(t => t.a.toLowerCase() === a.toLowerCase());
const findPair = p => market.find(t => ('P' + t.a.slice(2, 20)) === p);
const WALLETS = Array.from({ length: 3000 }, (_, i) => 'W' + i), SMART = WALLETS.slice(0, 60), RUG = WALLETS.slice(60, 100);
function trades(t) {
  const out = []; const q = t.buyBias;
  for (let i = 0; i < 120; i++) {
    let w = WALLETS[100 + Math.floor(rnd() * 2900)];
    if (i < 25 && rnd() < (q > 0.6 ? 0.25 : 0.03)) w = SMART[Math.floor(rnd() * 60)];
    if (i < 25 && t.danger && rnd() < 0.3) w = RUG[Math.floor(rnd() * 40)];
    out.push({ attributes: { tx_from_address: w, kind: rnd() < q ? 'buy' : 'sell', volume_in_usd: String(50 + rnd() * 500), block_timestamp: new Date(t.born + i * 20e3).toISOString() } });
  }
  return { data: out };
}

globalThis.fetch = async (url) => {
  const u = new URL(url); const p = u.pathname; let body;
  if (p.includes('/ohlcv/')) { const t = findPair(p.split('/')[6]); const list = []; if (t) { let px = t.price; for (let i = 0; i < 1000; i++) { const ts = Math.floor(now / 1000 / 60) * 60 - i * 60; if (ts * 1000 < t.born) break; const o = px * Math.exp((rnd() - .5) * .04); list.push([ts, o, Math.max(o, px) * 1.01, Math.min(o, px) * .99, px, 500]); px = o; } } body = { data: { attributes: { ohlcv_list: list } } }; }
  else if (p.endsWith('/trades')) { const t = findPair(p.split('/')[6]); body = t ? trades(t) : { data: [] }; }
  else if (p.startsWith('/tokens/v1/')) body = p.split('/')[4].split(',').map(find).filter(Boolean).map(pair);
  else if (p.includes('token-profiles')) body = market.slice(-8).map(t => ({ chainId: t.c, tokenAddress: t.a }));
  else if (p.includes('token-boosts')) body = market.filter((_, i) => i % 9 === 0).slice(-5).map(t => ({ chainId: t.c, tokenAddress: t.a, totalAmount: 500 }));
  else if (p.includes('/networks/')) {
    const net = p.split('/')[4]; const pg = Number(u.searchParams.get('page') || 1);
    const ts = market.filter(t => gt[t.c] === net).slice(-20 * pg, pg > 1 ? -20 * (pg - 1) : undefined);
    body = { data: ts.map(t => ({ relationships: { base_token: { data: { id: `${net}_${t.a}` } } } })) };
  } else if (p.endsWith('/trades')) {
    const t = findPair(p.split('/')[6]); body = t ? trades(t) : { data: [] };
  } else if (u.host.includes('twitterapi')) {
    const t = find(u.searchParams.get('query').replace(/"/g, '')); const n = t ? Math.min(20, Math.floor((t.tw ? 8 : 1) * rnd() * (t.buyBias + 0.3) * 3)) : 0;
    body = { tweets: Array.from({ length: n }, (_, i) => ({ id: String(Math.floor(rnd() * 1e15)), text: '$' + t.sym + ' to the moon ' + i, likeCount: Math.floor(rnd() * 50), retweetCount: Math.floor(rnd() * 10), replyCount: 2, viewCount: 900, createdAt: new Date(now).toUTCString(), author: { userName: 'caller' + Math.floor(rnd() * 300), followers: Math.floor(rnd() * 20000), isBlueVerified: rnd() < 0.2 } })), has_next_page: n >= 20 };
  } else if (p.includes('rugcheck') || u.host.includes('rugcheck')) {
    const t = find(p.split('/')[3]); body = { score_normalised: t.danger ? 70 : 10, lpLockedPct: t.danger ? 0 : 100, risks: t.danger ? [{ name: 'Mint authority still enabled', level: 'danger' }] : [{ name: 'Low liquidity', level: 'warn' }] };
  } else if (u.host.includes('gopluslabs')) {
    const a = u.searchParams.get('contract_addresses'); const t = find(a);
    body = { result: { [a.toLowerCase()]: { is_honeypot: t.danger ? '1' : '0', sell_tax: '0.02', buy_tax: '0', is_open_source: '1', holders: [{ percent: '0.08' }], lp_holders: [{ is_locked: t.danger ? 0 : 1, percent: '0.9' }], holder_count: '320' } } };
  } else return new Response('nf', { status: 404 });
  return new Response(JSON.stringify(body), { status: 200, headers: { 'content-type': 'application/json' } });
};

const collector = pathToFileURL(path.resolve('collector/collect.mjs')).href;
const runs = DAYS * 96;
for (let i = 0; i < runs; i++) {
  const n = Math.floor(rnd() * 6); for (let j = 0; j < n; j++) spawn();
  step(15); now += 15 * 60e3; globalThis.__NOW_MS = now;
  const log = console.log; if (i % 24) console.log = () => {};
  await import(collector + '?run=' + i);
  console.log = log;
}
const s = JSON.parse(fs.readFileSync(path.join(OUT, 'summary.json'), 'utf8'));
console.log('tokens', s.stats, 'done', s.model.nDone, 'base win rate', s.model.base.toFixed(3));
console.log('top signals', s.model.signals.slice(0, 5).map(x => `${x.id} [${x.lo},${x.hi}) lift ${x.lift.toFixed(2)} n=${x.n}`));
console.log('chains', s.model.chains.map(c => `${c.chain} n=${c.n} win=${c.winRate.toFixed(2)} rug=${c.rugRate.toFixed(2)}`));
const W = JSON.parse(fs.readFileSync(path.join(OUT, 'wallets-top.json'), 'utf8'));
console.log('wallets', W.total, 'judged', W.judged, 'smart', W.smart.length, 'top smart', W.smart.slice(0,3).map(w=>w.a+' '+w.win+'/'+w.r), 'ruggers', W.ruggers.slice(0,3).map(w=>w.a+' '+w.rug));
console.log('scored live', s.tokens.filter(t => t.sc != null).length, 'size', (fs.statSync(path.join(OUT, 'summary.json')).size / 1e6).toFixed(2), 'MB');
