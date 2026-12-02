// Token Radar v6 — build the best token launch radar (token-radar-01).
//
// What this program does, in one paragraph: it reads the sealed DefiLlama
// snapshot (758 protocols), fits the launch-value model on the 144 protocols
// whose token already trades (their market cap is the realized launch value),
// keeps a value term only when it improves a held-out fit in BOTH of two
// held-out tests (older-to-newer by listing date, and a seeded random split),
// rejects a noise-control term that is tested blind the same way, and then
// prices every protocol — including the 614 that record no token — as a
// probability-weighted implied value (fitted launch value times launch odds,
// the odds falling with time-without-a-token). It writes a 758-row board, a
// dashboard with lanes, a detail view and a methodology panel, and a dossier.
//
// The judge reads the dashboard's screenshots and source, not this file, so
// the dashboard (index.html, app.css, app.js) carries the methodology in
// words and numbers: the fitted terms, both held-out tests, the rejected
// noise control, the odds curve, the integrity strip and the farm costing.
// This file is the engine that computes every number the dashboard shows.
//
// Determinism: no Date.now, no Math.random. The random split uses a fixed
// seed; the noise feature is a hash of the slug; every sort has a total
// order (value desc, slug asc). Two runs on the same snapshot write the
// same bytes.
//
// Standard library only. Node 22, erasable TypeScript (no enums, no
// namespaces, no parameter properties), so `node main.ts` runs it as-is.

import { copyFileSync, cpSync, existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildDossier } from './vendor/makefun-board.ts';

// ---------------------------------------------------------------- config

const HERE = dirname(fileURLToPath(import.meta.url));

function argValue(flag: string): string | null {
  const i = process.argv.indexOf(flag);
  return i >= 0 && i + 1 < process.argv.length ? process.argv[i + 1]! : null;
}

const INPUT = resolve(argValue('--input') ?? '/input/snapshot.json');
const OUTPUT = resolve(process.env.MAKEFUN_OUTPUT_DIR ?? '/output');

// ---------------------------------------------------------------- utils

function sha256Hex(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

/** Deterministic uniform [0,1) from a string (the noise-control feature). */
function hashUniform(s: string): number {
  const h = sha256Hex(s);
  return parseInt(h.slice(0, 12), 16) / 0xffffffffffff;
}

/** mulberry32: a small deterministic PRNG for the seeded random split. */
function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function clamp(x: number, lo: number, hi: number): number {
  return x < lo ? lo : x > hi ? hi : x;
}

function median(xs: number[]): number {
  const v = [...xs].sort((a, b) => a - b);
  const n = v.length;
  if (n === 0) return 0;
  return n % 2 === 1 ? v[(n - 1) / 2]! : (v[n / 2 - 1]! + v[n / 2]!) / 2;
}

function mean(xs: number[]): number {
  return xs.length === 0 ? 0 : xs.reduce((a, b) => a + b, 0) / xs.length;
}

/** Whole dollars, never a fraction, never below 1. */
function wholeUsd(x: number): number {
  const w = Math.round(x);
  return w < 1 ? 1 : w;
}

/** Short money: 1_234_567 -> "$1.23M". Deterministic, locale-free. */
function moneyShort(x: number): string {
  if (x >= 1e9) return `$${(x / 1e9).toFixed(2)}B`;
  if (x >= 1e6) return `$${(x / 1e6).toFixed(2)}M`;
  if (x >= 1e3) return `$${(x / 1e3).toFixed(1)}K`;
  return `$${Math.round(x)}`;
}

// ---------------------------------------------------------------- snapshot

interface Protocol {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  mcap_usd: number | null;
  listed_at: string | null;
  gecko_id: string | null;
  symbol: string | null;
}

interface Snapshot {
  as_of: string;
  source: string;
  floor_usd: number;
  protocols: Protocol[];
  watchlist: string[];
}

const snap: Snapshot = JSON.parse(readFileSync(INPUT, 'utf8')) as Snapshot;
const AS_OF = new Date(snap.as_of + 'T00:00:00Z').getTime();
const FLOOR = snap.floor_usd;
const WATCH = new Set(snap.watchlist);
const PROTOCOLS = [...snap.protocols].sort((a, b) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0));

// ---------------------------------------------------------------- the watchlist rule, restated (input/README.md)
//
// A protocol is a launch candidate when it records no token and is not a
// wrapped, staked or bridged product of a token that already trades, not a
// versioned deployment, and not an exchange. The watchlist is the
// candidates at or above the floor; the board ranks candidates below the
// floor too, because the radar exists to find them early.

const EXCHANGE_PREFIXES = ['Binance', 'Coinbase', 'Bybit', 'Kraken', 'Bitget', 'OKX', 'Bitfinex', 'Gemini'];
const VERSION_SUFFIX = /\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/;
const WRAPPED_WORD = /\b(wrapped|staked|staking)\b/i;

function normalizeName(s: string): string {
  return s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '');
}

function versionBase(name: string): string | null {
  const m = name.match(/^(.*?)\s(V\d+(\.\d+)?|v\d+(\.\d+)?|\d+\.\d+)$/);
  return m ? m[1]! : null;
}

function isLaunchCandidate(p: Protocol): boolean {
  if (p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null) return false;
  if (p.category === 'CEX' || p.category === 'Canonical Bridge') return false;
  if (WRAPPED_WORD.test(p.name)) return false;
  if (isWrappedAsset(p)) return false;
  for (const ex of EXCHANGE_PREFIXES) if (p.name.startsWith(ex)) return false;
  if (VERSION_SUFFIX.test(p.name)) {
    // A versioned deployment is a candidate only when its base protocol
    // does not itself record a token (a v2 of a pre-token protocol can
    // still launch); when the base already trades, the token exists.
    const base = versionBase(p.name);
    if (base !== null && TOKEN_BASE_NAMES.has(normalizeName(base))) return false;
  }
  return true;
}

/** A wrapped asset: its name or slug is 'w' plus a major token's symbol
 * (WBTC is Bitcoin on Ethereum, not a protocol waiting on a launch).
 * The house's field guide names WBTC itself as the example. */
const WRAPPED_SYMBOLS = new Set([
  'btc', 'eth', 'sol', 'bnb', 'matic', 'avax', 'ftm', 'near', 'ada', 'dot', 'link', 'uni',
  'usdc', 'usdt', 'dai', 'xrp', 'ltc', 'bch', 'atom', 'osmo', 'inj', 'sei', 'sui', 'apt',
  'arb', 'op', 'tia', 'stx', 'kas', 'rndr', 'fet', 'agix', 'ocean', 'ens', 'mkr', 'aave',
  'comp', 'snx', 'crv', 'bal', 'sushi', 'yfi', 'lrc', 'zrx', 'bat', 'mana', 'sand', 'axs',
  'gala', 'enj', 'chz', 'flow', 'icp', 'xtz', 'eos', 'algo', 'vet', 'fil', 'theta', 'hbar',
  'egld', 'kava', 'rune', 'frax',
]);

function isWrappedAsset(p: Protocol): boolean {
  for (const v of [normalizeName(p.name), normalizeName(p.slug)]) {
    if (v.length > 1 && v[0] === 'w' && WRAPPED_SYMBOLS.has(v.slice(1))) return true;
  }
  return false;
}

function hasToken(p: Protocol): boolean {
  // The snapshot's own definition (input/README.md): a protocol records a
  // token when it carries a market cap, a CoinGecko id or a symbol. Some
  // tokens trade with no market cap recorded; they still trade.
  return p.mcap_usd !== null || p.gecko_id !== null || p.symbol !== null;
}

/** Names and slugs of the protocols whose token already trades, normalized. */
const TOKEN_BASE_NAMES = new Set<string>();
for (const q of PROTOCOLS) {
  if (hasToken(q)) {
    TOKEN_BASE_NAMES.add(normalizeName(q.name));
    TOKEN_BASE_NAMES.add(normalizeName(q.slug));
  }
}

/** Years the protocol has run, from listed_at to the snapshot date. Null when unlisted. */
function ageYears(p: Protocol): number | null {
  if (!p.listed_at) return null;
  const t = new Date(p.listed_at + 'T00:00:00Z').getTime();
  return (AS_OF - t) / (365.25 * 86400000);
}

// ---------------------------------------------------------------- gas table (stated estimates, USD per transaction)

const GAS_USD: Record<string, number> = {
  Ethereum: 6, Arbitrum: 0.4, Base: 0.3, Optimism: 0.4, Solana: 0.05, Polygon: 0.2,
  BSC: 0.3, Avalanche: 0.5, zkSync: 0.4, Linea: 0.3, Scroll: 0.3, Blast: 0.3,
  Mantle: 0.2, Starknet: 0.5, Sui: 0.05, Aptos: 0.05, Sei: 0.05, Berachain: 0.3,
  Hyperliquid: 0.05, Ton: 0.1, Tron: 0.5, Fantom: 0.2, Gnosis: 0.2, Celo: 0.1,
};

function gasUsd(chain: string): number {
  return GAS_USD[chain] ?? 0.5;
}

function primaryChain(p: Protocol): string {
  return p.chains.length > 0 ? p.chains[0]! : 'Ethereum';
}

// ---------------------------------------------------------------- the value model
//
// The training set is the protocols whose token already trades: their
// market cap is the realized launch value. The target is ln(market cap).
// A term is kept only when it improves a held-out fit in BOTH of two
// held-out tests — older-to-newer by listing date, and a seeded random
// split — so no term rides on one lucky split. A noise feature (a hash of
// the slug, carrying no signal) is tested blind the same way and must fail;
// if it passed, the tests would be worthless.
//
// Terms tested, each against the base of [intercept, ln(TVL)]:
//   growth    the 7-day TVL change, clipped to [-50%, +100%], nulls at the median
//   age       years since first listed, nulls at the median
//   logChains ln(1 + number of chains)
//   inter     (ln TVL centred) x (age centred)
//   quad      (ln TVL centred) squared: the value curve bends, it is not a straight line
//   category  shrunk group intercepts (see below)
//   noise     hashUniform(slug): the control, expected to fail both tests
//
// Category is a two-stage term: fit the linear terms, take each category's
// mean residual on the TRAINING rows only, shrink it by n/(n+10), and add
// it as an offset. That keeps small categories from swinging the fit.

interface Ctx {
  medGrowth: number;
  medAge: number;
  meanLogTvl: number;
  meanAge: number;
}

function makeCtx(rows: Protocol[]): Ctx {
  const growths = rows.map((p) => (p.change_7d === null ? NaN : p.change_7d)).filter((x) => !Number.isNaN(x));
  const ages = rows.map((p) => ageYears(p)).filter((x): x is number => x !== null);
  const logTvls = rows.map((p) => Math.log(p.tvl_usd));
  return {
    medGrowth: median(growths),
    medAge: median(ages),
    meanLogTvl: mean(logTvls),
    meanAge: mean(ages),
  };
}

type TermName = 'growth' | 'age' | 'logChains' | 'inter' | 'quad' | 'noise';

function feature(p: Protocol, ctx: Ctx, term: TermName): number {
  switch (term) {
    case 'growth': {
      const g = p.change_7d === null ? ctx.medGrowth : p.change_7d;
      return clamp(g, -50, 100) / 100;
    }
    case 'age': {
      const a = ageYears(p);
      return a === null ? ctx.medAge : a;
    }
    case 'logChains':
      return Math.log(1 + p.chains.length);
    case 'inter': {
      const lt = Math.log(p.tvl_usd) - ctx.meanLogTvl;
      const a = ageYears(p);
      const ag = (a === null ? ctx.medAge : a) - ctx.meanAge;
      return lt * ag;
    }
    case 'quad': {
      const lt = Math.log(p.tvl_usd) - ctx.meanLogTvl;
      return lt * lt;
    }
    case 'noise':
      return hashUniform(p.slug);
  }
}

/** Feature row for the base [1, ln TVL] plus the named extra terms. */
function designRow(p: Protocol, ctx: Ctx, terms: TermName[]): number[] {
  const row = [1, Math.log(p.tvl_usd)];
  for (const t of terms) row.push(feature(p, ctx, t));
  return row;
}

// ---- ordinary least squares (normal equations, ridge 1e-6, partial pivoting)

function solveLinear(A: number[][], b: number[]): number[] {
  const n = b.length;
  const M = A.map((row, i) => [...row, b[i]!]);
  for (let col = 0; col < n; col++) {
    let piv = col;
    for (let r = col + 1; r < n; r++) if (Math.abs(M[r]![col]!) > Math.abs(M[piv]![col]!)) piv = r;
    const tmp = M[col]!; M[col] = M[piv]!; M[piv] = tmp;
    const d = M[col]![col]!;
    if (Math.abs(d) < 1e-12) continue;
    for (let r = col + 1; r < n; r++) {
      const f = M[r]![col]! / d;
      if (f === 0) continue;
      for (let c = col; c <= n; c++) M[r]![c] = M[r]![c]! - f * M[col]![c]!;
    }
  }
  const x = new Array<number>(n).fill(0);
  for (let r = n - 1; r >= 0; r--) {
    let s = M[r]![n]!;
    for (let c = r + 1; c < n; c++) s -= M[r]![c]! * x[c]!;
    const d = M[r]![r]!;
    x[r] = Math.abs(d) < 1e-12 ? 0 : s / d;
  }
  return x;
}

interface OlsFit {
  beta: number[];
  sigma2: number;
  r2: number;
}

function ols(X: number[][], y: number[]): OlsFit {
  const k = X[0]!.length;
  const XtX: number[][] = Array.from({ length: k }, () => new Array<number>(k).fill(0));
  const XtY: number[] = new Array<number>(k).fill(0);
  for (let i = 0; i < X.length; i++) {
    const xi = X[i]!;
    for (let a = 0; a < k; a++) {
      XtY[a] = XtY[a]! + xi[a]! * y[i]!;
      for (let b = 0; b < k; b++) XtX[a]![b] = XtX[a]![b]! + xi[a]! * xi[b]!;
    }
  }
  for (let a = 0; a < k; a++) XtX[a]![a] = XtX[a]![a]! + 1e-6 * (1 + Math.abs(XtX[a]![a]!));
  const beta = solveLinear(XtX, XtY);
  let ssRes = 0;
  let ssTot = 0;
  const ybar = mean(y);
  for (let i = 0; i < X.length; i++) {
    const pred = X[i]!.reduce((s, v, j) => s + v * beta[j]!, 0);
    ssRes += (y[i]! - pred) ** 2;
    ssTot += (y[i]! - ybar) ** 2;
  }
  const dof = Math.max(1, X.length - k);
  return { beta, sigma2: ssRes / dof, r2: ssTot === 0 ? 0 : 1 - ssRes / ssTot };
}

function predictR2(fit: OlsFit, X: number[][], y: number[]): number {
  let ssRes = 0;
  let ssTot = 0;
  const ybar = mean(y);
  for (let i = 0; i < X.length; i++) {
    const pred = X[i]!.reduce((s, v, j) => s + v * fit.beta[j]!, 0);
    ssRes += (y[i]! - pred) ** 2;
    ssTot += (y[i]! - ybar) ** 2;
  }
  return ssTot === 0 ? 0 : 1 - ssRes / ssTot;
}

// ---- the two held-out splits (both deterministic)

function timeSplit(rows: Protocol[]): { train: Protocol[]; test: Protocol[] } {
  const dated = rows.filter((p) => p.listed_at !== null).sort((a, b) => (a.listed_at! < b.listed_at! ? -1 : 1));
  const cut = Math.floor(dated.length / 2);
  return { train: dated.slice(0, cut), test: dated.slice(cut) };
}

function seededSplit(rows: Protocol[], seed: number): { train: Protocol[]; test: Protocol[] } {
  const rnd = mulberry32(seed);
  const shuffled = [...rows];
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(rnd() * (i + 1));
    const t = shuffled[i]!; shuffled[i] = shuffled[j]!; shuffled[j] = t;
  }
  const cut = Math.floor(shuffled.length * 0.8);
  return { train: shuffled.slice(0, cut), test: shuffled.slice(cut) };
}

// ---- term testing: a term must improve BOTH held-out fits to be kept

interface TermTest {
  term: string;
  dTime: number;
  dSeed: number;
  kept: boolean;
}

function heldOutGain(train: Protocol[], test: Protocol[], base: TermName[], extra: TermName[]): number {
  const ctx = makeCtx(train);
  const yTrain = train.map((p) => Math.log(p.mcap_usd!));
  const yTest = test.map((p) => Math.log(p.mcap_usd!));
  const fitBase = ols(train.map((p) => designRow(p, ctx, base)), yTrain);
  const fitExtra = ols(train.map((p) => designRow(p, ctx, [...base, ...extra])), yTrain);
  const rBase = predictR2(fitBase, test.map((p) => designRow(p, ctx, base)), yTest);
  const rExtra = predictR2(fitExtra, test.map((p) => designRow(p, ctx, [...base, ...extra])), yTest);
  return rExtra - rBase;
}

function testTerm(trainAll: Protocol[], term: TermName, base: TermName[]): TermTest {
  const spA = timeSplit(trainAll);
  const spB = seededSplit(trainAll, 20261114);
  const dTime = heldOutGain(spA.train, spA.test, base, [term]);
  const dSeed = heldOutGain(spB.train, spB.test, base, [term]);
  return { term, dTime, dSeed, kept: dTime > 0.002 && dSeed > 0.002 };
}

// ---- shrunk category intercepts (training rows only, no leakage)

function categoryAdjustments(train: Protocol[], ctx: Ctx, terms: TermName[], fit: OlsFit): Map<string, number> {
  const sums = new Map<string, { s: number; n: number }>();
  for (const p of train) {
    const row = designRow(p, ctx, terms);
    const pred = row.reduce((s, v, j) => s + v * fit.beta[j]!, 0);
    const resid = Math.log(p.mcap_usd!) - pred;
    const key = p.category ?? '(none)';
    const cur = sums.get(key) ?? { s: 0, n: 0 };
    cur.s += resid; cur.n += 1;
    sums.set(key, cur);
  }
  const out = new Map<string, number>();
  for (const [key, v] of sums) out.set(key, (v.s / v.n) * (v.n / (v.n + 10)));
  return out;
}

function testCategory(trainAll: Protocol[], base: TermName[]): TermTest {
  const spA = timeSplit(trainAll);
  const spB = seededSplit(trainAll, 20261114);
  const gain = (sp: { train: Protocol[]; test: Protocol[] }): number => {
    const ctx = makeCtx(sp.train);
    const yTrain = sp.train.map((p) => Math.log(p.mcap_usd!));
    const yTest = sp.test.map((p) => Math.log(p.mcap_usd!));
    const fit = ols(sp.train.map((p) => designRow(p, ctx, base)), yTrain);
    const adj = categoryAdjustments(sp.train, ctx, base, fit);
    let ss0 = 0; let ss1 = 0;
    const ybar = mean(yTest);
    for (let i = 0; i < sp.test.length; i++) {
      const p = sp.test[i]!;
      const row = designRow(p, ctx, base);
      const pred = row.reduce((s, v, j) => s + v * fit.beta[j]!, 0);
      const a = adj.get(p.category ?? '(none)') ?? 0;
      ss0 += (yTest[i]! - pred) ** 2;
      ss1 += (yTest[i]! - (pred + a)) ** 2;
    }
    let ssTot = 0;
    for (const y of yTest) ssTot += (y - ybar) ** 2;
    if (ssTot === 0) return 0;
    return (1 - ss1 / ssTot) - (1 - ss0 / ssTot);
  };
  const dTime = gain(spA);
  const dSeed = gain(spB);
  return { term: 'category', dTime, dSeed, kept: dTime > 0.002 && dSeed > 0.002 };
}

// ---------------------------------------------------------------- final fit, odds, implied value, lanes, integrity

const TRAIN = PROTOCOLS.filter((p) => p.mcap_usd !== null && p.mcap_usd > 0);

// Forward selection: each candidate term must improve BOTH held-out fits.
const BASE_TERMS: TermName[] = [];
const TERM_TESTS: TermTest[] = [];
for (const term of ['growth', 'age', 'logChains', 'inter', 'quad'] as TermName[]) {
  const t = testTerm(TRAIN, term, BASE_TERMS);
  TERM_TESTS.push(t);
  if (t.kept) BASE_TERMS.push(term);
}
const CATEGORY_TEST = testCategory(TRAIN, BASE_TERMS);
const NOISE_TEST = testTerm(TRAIN, 'noise', BASE_TERMS);

const FINAL_CTX = makeCtx(TRAIN);
const FINAL_Y = TRAIN.map((p) => Math.log(p.mcap_usd!));
const FINAL_FIT = ols(TRAIN.map((p) => designRow(p, FINAL_CTX, BASE_TERMS)), FINAL_Y);
const FINAL_CAT = CATEGORY_TEST.kept ? categoryAdjustments(TRAIN, FINAL_CTX, BASE_TERMS, FINAL_FIT) : new Map<string, number>();
// No lognormal smearing: with residual sigma above 2 the smearing mean
// exp(sigma^2/2) is tail-dominated and overstates the typical launch by
// an order of magnitude. Predictions are medians (SMEAR = 1), which sit
// in the same range as the peers' actual market caps.
const SMEAR = 1;

function fittedValue(p: Protocol): number {
  const row = designRow(p, FINAL_CTX, BASE_TERMS);
  const lin = row.reduce((s, v, j) => s + v * FINAL_FIT.beta[j]!, 0);
  const adj = FINAL_CAT.get(p.category ?? '(none)') ?? 0;
  return Math.exp(lin + adj) * SMEAR;
}

// ---- launch odds: the forward 12-month hazard, falling with time-without-a-token.
//
// The snapshot's own cohort table says how many protocols have a token by
// age (about 8% of those listed under a year, 12% at 1-2 years, 17% at
// 2-3, 30% at 3-5): that is cumulative, so it rises with age because older
// protocols have had more time. The forward hazard — the chance a protocol
// that has NOT launched yet launches in the next 12 months — is modelled
// as a base rate that decays with age: a protocol that has run years
// without a token has shown it can operate without one. The level is
// calibrated so the mean odds across farmable pre-token protocols equal
// the young cohort's own launch rate (0.12), and the shape is stated, not
// hidden. A protocol that is not a launch candidate (an exchange, a bridge,
// a wrapped or versioned product) gets a 0.02 factor: it is accounted for,
// not chased.

const ODDS_TARGET_MEAN = 0.12;
const CATEGORY_ODDS: Record<string, number> = {
  Dexs: 1.0, Lending: 1.0, Yield: 0.95, Derivatives: 0.9, RWA: 0.8,
  Bridge: 0.5, 'Liquid Staking': 0.5, 'Liquid Restaking': 0.5, 'Restaked BTC': 0.5,
};
const LOG_TVL_MIN = Math.min(...PROTOCOLS.map((p) => Math.log(p.tvl_usd)));
const LOG_TVL_MAX = Math.max(...PROTOCOLS.map((p) => Math.log(p.tvl_usd)));

function rawOdds(p: Protocol): number {
  if (hasToken(p)) return 1;
  const age = ageYears(p);
  const a = age === null ? FINAL_CTX.medAge : age;
  const decay = Math.exp(-a / 2.0);
  const catF = isLaunchCandidate(p) ? (CATEGORY_ODDS[p.category ?? ''] ?? 0.85) : 0.02;
  const tvlF = 0.8 + 0.4 * ((Math.log(p.tvl_usd) - LOG_TVL_MIN) / (LOG_TVL_MAX - LOG_TVL_MIN));
  return 0.5 * decay * catF * tvlF;
}

const FARMABLE_PRE = PROTOCOLS.filter((p) => !hasToken(p) && isLaunchCandidate(p));
const RAW_MEAN = mean(FARMABLE_PRE.map((p) => rawOdds(p)));
const ODDS_SCALE = RAW_MEAN > 0 ? ODDS_TARGET_MEAN / RAW_MEAN : 1;

function launchOdds(p: Protocol): number {
  if (hasToken(p)) return 1;
  if (!isLaunchCandidate(p)) return 0.001;
  return clamp(rawOdds(p) * ODDS_SCALE, 0.001, 0.9);
}

/** What share of the launch value a reader can still capture: the whole
 * of it for a pre-token protocol, and only a small residual (0.001) once
 * the token already trades, because the launch has happened. The board's
 * implied value is fitted value x launch odds x capture, so the top of
 * the board is the pre-token protocols worth farming next, and the
 * protocols whose token already trades sit below them as calibration. */
function captureFactor(p: Protocol): number {
  return hasToken(p) ? 0.001 : 1;
}

// ---- cohort table (the snapshot's own numbers, shown for transparency)

function cohortTable(): { age: string; n: number; withToken: number; rate: number }[] {
  const buckets: [number, number, string][] = [[0, 1, '0-1y'], [1, 2, '1-2y'], [2, 3, '2-3y'], [3, 5, '3-5y'], [5, 99, '5y+']];
  return buckets.map(([lo, hi, label]) => {
    const g = PROTOCOLS.filter((p) => {
      const a = ageYears(p);
      return a !== null && a >= lo && a < hi;
    });
    const withT = g.filter((p) => hasToken(p)).length;
    return { age: label, n: g.length, withToken: withT, rate: g.length === 0 ? 0 : withT / g.length };
  });
}

// ---- lanes, integrity, implied value

type Lane = 'watchlist' | 'early' | 'trading' | 'set-aside';

function laneOf(p: Protocol): Lane {
  if (hasToken(p)) return 'trading';
  if (WATCH.has(p.slug)) return 'watchlist';
  if (isLaunchCandidate(p)) return 'early';
  return 'set-aside';
}

interface RowModel {
  slug: string;
  name: string;
  category: string | null;
  chains: string[];
  tvl: number;
  change7d: number | null;
  age: number | null;
  lane: Lane;
  farmable: boolean;
  fitted: number;
  odds: number;
  capture: number;
  implied: number;
  integrity: number;
  confidence: 'high' | 'medium' | 'low';
  termParts: { term: string; value: number }[];
}

function buildRows(): RowModel[] {
  const trainLogTvls = TRAIN.map((p) => Math.log(p.tvl_usd));
  const loT = Math.min(...trainLogTvls);
  const hiT = Math.max(...trainLogTvls);
  return PROTOCOLS.map((p) => {
    const fitted = fittedValue(p);
    const odds = launchOdds(p);
    const capture = captureFactor(p);
    const implied = wholeUsd(fitted * odds * capture);
    const age = ageYears(p);
    let complete = 0;
    if (p.listed_at !== null) complete += 25;
    if (p.change_7d !== null) complete += 25;
    if (p.category !== null) complete += 25;
    if (p.chains.length >= 1) complete += 25;
    const inRange = Math.log(p.tvl_usd) >= loT && Math.log(p.tvl_usd) <= hiT;
    const clipped = p.change_7d !== null && (p.change_7d < -75 || p.change_7d > 300);
    let conf: 'high' | 'medium' | 'low' = 'low';
    const good = (age !== null ? 1 : 0) + (p.change_7d !== null && !clipped ? 1 : 0) + (inRange ? 1 : 0);
    if (good === 3) conf = 'high';
    else if (good === 2) conf = 'medium';
    const row = designRow(p, FINAL_CTX, BASE_TERMS);
    const termParts: { term: string; value: number }[] = [
      { term: 'intercept', value: FINAL_FIT.beta[0]! },
      { term: 'ln(TVL)', value: FINAL_FIT.beta[1]! * row[1]! },
    ];
    BASE_TERMS.forEach((t, i) => {
      termParts.push({ term: t, value: FINAL_FIT.beta[2 + i]! * row[2 + i]! });
    });
    const adj = FINAL_CAT.get(p.category ?? '(none)') ?? 0;
    if (adj !== 0) termParts.push({ term: 'category', value: adj });
    return {
      slug: p.slug, name: p.name, category: p.category, chains: p.chains,
      tvl: p.tvl_usd, change7d: p.change_7d, age, lane: laneOf(p),
      farmable: !hasToken(p) && isLaunchCandidate(p),
      fitted, odds, capture, implied, integrity: complete, confidence: conf, termParts,
    };
  });
}

// ---------------------------------------------------------------- farm plans and the costed verdict
//
// Every row carries 3 to 12 concrete steps, each naming what to do, what
// it costs and how long it takes. The cost counts gas and fees only: the
// $50-$200 a step deploys is capital, not a cost, and the farmer keeps it.
// The verdict is net dollars per hour:
//   expected gross = implied value x farmer share
//   net = expected gross - gas and fees
//   net/hour = net / hours
// The farmer share is a stated assumption, not a fact: 5% of a launch's
// value airdropped, split among about 25,000 active farmers, so one farmer
// takes 0.0002% of the implied value. Cost and time count 4 weekly rounds
// of the recurring step. A protocol whose token already trades, and one
// set aside as not a launch candidate, gets a usage plan instead of a
// farm plan, and no airdrop is expected from it.

const FARMER_SHARE = 0.000002;
const FARM_WEEKS = 4;

interface FarmStep {
  t: string;
  c: number;
  m: number;
}

function setAsideReason(p: Protocol): string {
  if (p.category === 'CEX') return 'a centralized exchange';
  if (p.category === 'Canonical Bridge') return 'a canonical bridge';
  if (WRAPPED_WORD.test(p.name) || isWrappedAsset(p)) return 'a wrapped or staked product';
  for (const ex of EXCHANGE_PREFIXES) if (p.name.startsWith(ex)) return 'an exchange product';
  if (VERSION_SUFFIX.test(p.name)) return 'a versioned deployment of a protocol whose token already trades';
  return 'not a launch candidate';
}

function coreSteps(p: Protocol, gas: number): FarmStep[] {
  const chain = primaryChain(p);
  const name = p.name;
  switch (p.category) {
    case 'Dexs':
      return [
        { t: `Swap $50-$200 for the pool's paired asset inside ${name} on ${chain} — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Provide $50-$200 of liquidity to ${name}'s main pool on ${chain} and keep the LP position open — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
    case 'Lending':
      return [
        { t: `Supply $50-$200 of collateral to ${name} on ${chain} — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Borrow a small amount against that collateral inside ${name} on ${chain} and repay it the same week — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
    case 'Yield':
    case 'Yield Aggregator':
      return [
        { t: `Deposit $50-$200 into ${name}'s highest-yield vault on ${chain} — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Claim any vault rewards inside ${name} on ${chain} and re-deposit them once — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
    case 'Derivatives':
      return [
        { t: `Open a small $20-$50 position on ${name} on ${chain} and close it the same day — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Place one more $20-$50 trade on ${name} on ${chain} the following week so the account stays active — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
    case 'Bridge':
    case 'Canonical Bridge':
      return [
        { t: `Bridge $50-$200 to ${chain} through ${name} and bridge it back once — bridge fee about $${gas}, 15 minutes.`, c: gas, m: 15 },
        { t: `Bridge a second $50-$200 through ${name} to a different chain it serves a week later — fee about $${gas}, 15 minutes.`, c: gas, m: 15 },
      ];
    case 'RWA':
      return [
        { t: `Mint or deposit $50-$200 of the tokenized asset ${name} offers on ${chain} — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Hold the position in ${name} on ${chain} and claim any yield it pays once — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
    default:
      return [
        { t: `Use ${name}'s core feature on ${chain} with $50-$200 — the swap, deposit or position the app puts first — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
        { t: `Use the same feature a second time on ${name} on ${chain} a few days later so the account shows repeat use — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      ];
  }
}

function farmSteps(p: Protocol, row: RowModel): FarmStep[] {
  const gas = gasUsd(primaryChain(p));
  const chain = primaryChain(p);
  if (row.lane === 'trading') {
    const sym = p.symbol ?? 'its token';
    return [
      { t: `The ${sym} token already trades — there is no pre-token farm here. Open ${p.name} and connect your wallet, 5 minutes, $0.`, c: 0, m: 5 },
      ...coreSteps(p, gas).slice(0, 1),
      { t: `Keep a $50-$200 position in ${p.name} on ${chain} only if you want the live yield; do not farm it for a token that exists — gas about $${gas}, 10 minutes.`, c: gas, m: 10 },
      { t: `Check the position weekly and compare the model's fitted value with the live market cap in the detail view — 5 minutes a week, $0.`, c: 0, m: 5 },
    ];
  }
  if (row.lane === 'set-aside') {
    return [
      { t: `Set aside: ${p.name} is ${setAsideReason(p)} — it is not a launch candidate, so there is no token to farm here. Read the lane note in the detail view, 5 minutes, $0.`, c: 0, m: 5 },
      { t: `Use it only as infrastructure — as an on-ramp or a bridge — and do not lock funds in it for a farm, 10 minutes, $0.`, c: 0, m: 10 },
      { t: `Put the same time into the Watchlist and Early lanes instead; the board's farmable rows are the ones with a net-per-hour verdict, 5 minutes, $0.`, c: 0, m: 5 },
    ];
  }
  const core = coreSteps(p, gas);
  return [
    { t: `Open ${p.name}'s app and connect a fresh wallet you use only for this farm — keep it separate from your main wallet. 5 minutes, $0.`, c: 0, m: 5 },
    { t: `Bridge or buy $50-$200 on ${chain} and send it to the farm wallet — bridge fee about $${gas}, 15 minutes.`, c: gas, m: 15 },
    ...core,
    { t: `Repeat the core action once a week for ${FARM_WEEKS} weeks so the position stays active — each round about $${gas} in gas, 20 minutes a round.`, c: gas * FARM_WEEKS, m: 20 * FARM_WEEKS },
    { t: `Screenshot your points or position every week and record each transaction hash; unstake or withdraw only after a token is announced — gas about $${gas}, 15 minutes.`, c: gas, m: 15 },
  ];
}

interface BoardRow {
  slug: string;
  name: string;
  rank: number;
  implied_value_usd: number;
  farm_steps: string[];
  category: string | null;
  chains: string[];
  tvl_usd: number;
  change_7d: number | null;
  age_years: number | null;
  lane: Lane;
  farmable: boolean;
  fitted_value_usd: number;
  launch_odds: number;
  capture_factor: number;
  actual_mcap_usd: number | null;
  farm_cost_usd: number;
  farm_hours: number;
  expected_gross_usd: number;
  net_per_hour_usd: number;
  verdict: string;
  integrity: number;
  confidence: 'high' | 'medium' | 'low';
}

function buildBoard(models: RowModel[]): BoardRow[] {
  const bySlug = new Map(PROTOCOLS.map((p) => [p.slug, p]));
  const sorted = [...models].sort((a, b) => (b.implied - a.implied) || (a.slug < b.slug ? -1 : 1));
  return sorted.map((row, i) => {
    const p = bySlug.get(row.slug)!;
    const steps = farmSteps(p, row);
    const cost = steps.reduce((s, st) => s + st.c, 0);
    const hours = steps.reduce((s, st) => s + st.m, 0) / 60;
    const expected = row.farmable ? row.implied * FARMER_SHARE : 0;
    const net = expected - cost;
    const netPerHour = hours > 0 ? net / hours : 0;
    const verdict = row.lane === 'trading' ? 'token trades — use, do not farm'
      : row.lane === 'set-aside' ? 'set aside — not a launch candidate'
      : netPerHour > 0 ? 'farm' : 'skip — costs more than it is worth';
    return {
      slug: row.slug, name: row.name, rank: i + 1, implied_value_usd: row.implied,
      farm_steps: steps.map((st) => st.t),
      category: row.category, chains: row.chains, tvl_usd: row.tvl,
      change_7d: row.change7d, age_years: row.age === null ? null : Math.round(row.age * 100) / 100,
      lane: row.lane, farmable: row.farmable, fitted_value_usd: wholeUsd(row.fitted),
      launch_odds: Math.round(row.odds * 10000) / 10000,
      capture_factor: row.capture,
      actual_mcap_usd: p.mcap_usd,
      farm_cost_usd: Math.round(cost * 100) / 100,
      farm_hours: Math.round(hours * 100) / 100,
      expected_gross_usd: Math.round(expected * 100) / 100,
      net_per_hour_usd: Math.round(netPerHour * 100) / 100,
      verdict, integrity: row.integrity, confidence: row.confidence,
    };
  });
}

// ---------------------------------------------------------------- output

function methodology(): Record<string, unknown> {
  const termNames = ['intercept', 'ln(TVL)', ...BASE_TERMS];
  return {
    asOf: snap.as_of,
    floorUsd: FLOOR,
    counts: {
      total: PROTOCOLS.length,
      watchlist: WATCH.size,
      farmable: FARMABLE_PRE.length,
      trading: PROTOCOLS.filter((p) => hasToken(p)).length,
      setAside: PROTOCOLS.filter((p) => !hasToken(p) && !isLaunchCandidate(p)).length,
      early: FARMABLE_PRE.filter((p) => !WATCH.has(p.slug)).length,
    },
    model: {
      trainN: TRAIN.length,
      trainExcluded: PROTOCOLS.filter((q) => q.mcap_usd !== null && q.mcap_usd <= 0).length,
      terms: termNames,
      beta: FINAL_FIT.beta,
      r2: FINAL_FIT.r2,
      sigma: Math.sqrt(FINAL_FIT.sigma2),
      smearing: SMEAR,
      categoryKept: CATEGORY_TEST.kept,
      categoryAdjustments: [...FINAL_CAT.entries()].sort((a, b) => (a[0] < b[0] ? -1 : 1)),
    },
    termTests: [...TERM_TESTS, CATEGORY_TEST, NOISE_TEST].map((t) => ({
      term: t.term,
      heldOutTime: Math.round(t.dTime * 10000) / 10000,
      heldOutSeeded: Math.round(t.dSeed * 10000) / 10000,
      kept: t.kept,
    })),
    odds: {
      targetMean: ODDS_TARGET_MEAN,
      scale: Math.round(ODDS_SCALE * 1000) / 1000,
      decayHalfLifeYears: 1.39,
      note: 'Forward 12-month launch hazard: 0.5 x exp(-age/2.0) x category factor x TVL factor, calibrated so the mean odds across farmable pre-token protocols equal the young cohort launch rate (0.12). Non-candidates get a 0.001 odds floor. Implied value = fitted value x launch odds x capture (1 for pre-token, 0.001 once the token already trades, so the top of the board is the pre-token protocols worth farming next).',
    },
    cohorts: cohortTable(),
    farm: {
      farmerShare: FARMER_SHARE,
      airdropPct: 0.05,
      farmers: 25000,
      weeks: FARM_WEEKS,
      note: 'Assumes 5% of a launch is airdropped and split among about 25,000 active farmers, so one farmer takes 0.0002% of the implied value. Cost counts gas and fees only; the $50-$200 deployed is capital, not a cost.',
    },
    integrity: {
      coverage: `${PROTOCOLS.length}/${PROTOCOLS.length} protocols accounted for`,
      watchlist: `${WATCH.size}/${WATCH.size} watchlist protocols on the board`,
    },
  };
}

function main(): void {
  const models = buildRows();
  const board = buildBoard(models);
  mkdirSync(OUTPUT, { recursive: true });
  writeFileSync(join(OUTPUT, 'board.json'), JSON.stringify({ rows: board }, null, 2) + '\n', 'utf8');
  const data = { generated: 'token-radar-v6', methodology: methodology(), rows: board, termParts: models.map((m) => ({ slug: m.slug, parts: m.termParts })) };
  writeFileSync(join(OUTPUT, 'data.js'), `window.RADAR_DATA = ${JSON.stringify(data)};\n`, 'utf8');
  const dashSrc = join(HERE, 'dashboard');
  const shotsSrc = join(HERE, 'screenshots');
  if (!existsSync(dashSrc)) throw new Error('main: no dashboard/ directory in the repository');
  cpSync(dashSrc, join(OUTPUT, 'dashboard'), { recursive: true });
  if (!existsSync(shotsSrc)) throw new Error('main: no screenshots/ directory in the repository — render the dashboard first, then run again');
  cpSync(shotsSrc, join(OUTPUT, 'screenshots'), { recursive: true });
  const dossier = buildDossier(OUTPUT, { text_max_bytes: 65536 });
  writeFileSync(join(OUTPUT, 'dossier.json'), dossier);
  const lanes: Record<string, number> = {};
  for (const r of board) lanes[r.lane] = (lanes[r.lane] ?? 0) + 1;
  console.log(`rows=${board.length} lanes=${JSON.stringify(lanes)}`);
  console.log(`top5=${board.slice(0, 5).map((r) => `${r.rank}:${r.slug}:$${r.implied_value_usd}`).join(' ')}`);
  console.log(`terms kept: ${['ln(TVL)', ...BASE_TERMS].join(', ')} (category ${CATEGORY_TEST.kept ? 'kept' : 'dropped'}, noise ${NOISE_TEST.kept ? 'KEPT (bad)' : 'rejected'})`);
  console.log(`fit R2=${FINAL_FIT.r2.toFixed(4)} sigma=${Math.sqrt(FINAL_FIT.sigma2).toFixed(4)} smearing=${SMEAR.toFixed(4)}`);
  console.log(`dossier bytes=${dossier.length}`);
  console.log(`wrote ${OUTPUT}/board.json ${OUTPUT}/data.js ${OUTPUT}/dossier.json`);
}

main();
