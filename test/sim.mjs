// Offline simulation: fake DexScreener/GeckoTerminal/RugCheck/GoPlus APIs with a
// synthetic market, then run the collector every 15 min for N simulated days.
// usage: node test/sim.mjs <days> <outdir>
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

const DAYS = Number(process.argv[2] || 3);
const OUT = path.resolve(process.argv[3] || 'test/out');
fs.rmSync(OUT, { recursive: true, force: true }); fs.mkdirSync(OUT, { recursive: true });
process.env.DATA_DIR = OUT; process.env.NO_SLEEP = '1';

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

globalThis.fetch = async (url) => {
  const u = new URL(url); const p = u.pathname; let body;
  if (p.startsWith('/tokens/v1/')) body = p.split('/')[4].split(',').map(find).filter(Boolean).map(pair);
  else if (p.includes('token-profiles')) body = market.slice(-8).map(t => ({ chainId: t.c, tokenAddress: t.a }));
  else if (p.includes('token-boosts')) body = market.filter((_, i) => i % 9 === 0).slice(-5).map(t => ({ chainId: t.c, tokenAddress: t.a, totalAmount: 500 }));
  else if (p.includes('/networks/')) {
    const net = p.split('/')[4]; const pg = Number(u.searchParams.get('page') || 1);
    const ts = market.filter(t => gt[t.c] === net).slice(-20 * pg, pg > 1 ? -20 * (pg - 1) : undefined);
    body = { data: ts.map(t => ({ relationships: { base_token: { data: { id: `${net}_${t.a}` } } } })) };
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
console.log('scored live', s.tokens.filter(t => t.sc != null).length, 'size', (fs.statSync(path.join(OUT, 'summary.json')).size / 1e6).toFixed(2), 'MB');
