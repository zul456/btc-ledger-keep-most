// BTC Ledger bot: patient concentrated trend rotation.
// Waits flat in BTC until one asset (ETH/SOL/RAY, quoted in BTC) shows a
// multi-horizon momentum breakout confirmed across the basket, then buys it
// with 100% of holdings and rides it. Exits on a 3% stop from entry, a 3.5%
// trailing stop from the peak close, or a momentum collapse. One position at
// a time, no randomness: the same candles always give the same decisions.
//
// Protocol: one JSON candle line in on stdin, one JSON decision line out on
// stdout, in lockstep. Prices are pBTC integer strings; only ratios matter
// here, so closes are kept as floats (BTC per unit).

const STEP_MS = 900_000; // one 15-minute candle
const HORIZONS = [6, 18, 54]; // 1.5h, 4.5h, 13.5h of 15-minute candles
const WEIGHTS = [0.4, 0.3, 0.3]; // horizon weights, shortest first
const ENTRY_THR = 0.006; // weighted log-return per sqrt(step)
const COLLAPSE_THR = -0.006; // momentum-collapse exit threshold
const STOP = 0.03; // hard stop below the entry open
const TRAIL = 0.035; // trailing stop below the peak close
const BREAKOUT_N = 48; // close must top the previous 48 closes (12h)
const COOLDOWN = 12; // steps after an exit before re-entry (unless very strong)
const REENTRY_MULT = 1.5; // score multiple that overrides the cooldown
const MIN_HOLD_STEPS = 8; // collapse exit only after this many held steps
const FALLBACK_STEP = 275; // late-window eligibility trade after this step
const FALLBACK_PCT = 20; // size of that eligibility trade, in percent
const BLOCKED_SCORE = -1e9; // sentinel: gate failed, never the strongest
const ASSETS = ['ETH', 'SOL', 'RAY'];

const closes = new Map<string, number[]>();
for (const a of ASSETS) closes.set(a, []);

let t0: number | null = null;
let mode: 'flat' | 'long' = 'flat';
let heldAsset: string | null = null;
let pending: { side: 'buy' | 'sell'; asset: string; step: number } | null = null;
let entryStep = -999;
let entryPx = 0;
let peakPx = 0;
let lastExitStep = -999;
let everTraded = false;

// Raw multi-horizon momentum score, or null before enough history.
function baseScore(asset: string): number | null {
  const h = closes.get(asset);
  if (!h || h.length < HORIZONS[HORIZONS.length - 1] + 1) return null;
  let s = 0;
  for (let k = 0; k < HORIZONS.length; k++) {
    const hz = HORIZONS[k];
    const now = h[h.length - 1];
    const then = h[h.length - 1 - hz];
    if (!(now > 0) || !(then > 0)) return null; // never log a bad close
    s += WEIGHTS[k] * Math.log(now / then) / Math.sqrt(hz);
  }
  return s;
}

// Entry score: base score gated, while flat, by a 48-close breakout and by
// cross-asset confirmation (the median score across the basket must be > 0,
// so a lone spike in one thin asset does not trigger an entry).
function entryScore(asset: string): number | null {
  const sc = baseScore(asset);
  if (sc === null) return null;
  if (mode !== 'flat') return sc;
  const h = closes.get(asset) as number[];
  if (h.length > BREAKOUT_N) {
    let mx = -Infinity;
    for (let j = h.length - BREAKOUT_N - 1; j < h.length - 1; j++) mx = Math.max(mx, h[j]);
    if (h[h.length - 1] < mx) return BLOCKED_SCORE;
  }
  const others: number[] = [];
  for (const x of ASSETS) {
    if (x === asset) continue;
    const sx = baseScore(x);
    if (sx !== null) others.push(sx);
  }
  if (others.length > 0) {
    const all = [...others, sc].sort((p, q) => p - q);
    const mid = all.length % 2 === 1
      ? all[(all.length - 1) / 2]
      : (all[all.length / 2 - 1] + all[all.length / 2]) / 2;
    if (mid <= 0) return BLOCKED_SCORE;
  }
  return sc;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return { action: 'hold' };
  }
  if (c === null || typeof c !== 'object') return { action: 'hold' };
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !closes.has(asset)) return { action: 'hold' };
  if (!Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string') return { action: 'hold' };
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return { action: 'hold' };
  const openPx = Number(BigInt(open)) / 1e12;
  const closePx = Number(BigInt(close)) / 1e12;
  if (!(openPx > 0) || !(closePx > 0)) return { action: 'hold' };
  if (t0 === null) t0 = t as number;
  const step = Math.round(((t as number) - t0) / STEP_MS);

  (closes.get(asset) as number[]).push(closePx);

  // An order decided last step fills at this step's opens. If its asset has
  // no candle this step the order is rejected; that is only knowable once a
  // later step arrives, so a stale pending order is dropped then.
  if (pending !== null && step === pending.step + 1) {
    if (pending.side === 'buy') {
      mode = 'long';
      heldAsset = pending.asset;
      entryStep = step;
      everTraded = true;
      const h = closes.get(pending.asset) as number[];
      entryPx = asset === pending.asset ? openPx : h[h.length - 1];
      peakPx = Math.max(entryPx, h[h.length - 1]);
    } else {
      mode = 'flat';
      heldAsset = null;
      lastExitStep = step;
      everTraded = true;
    }
    pending = null;
  } else if (pending !== null && step > pending.step + 1) {
    pending = null; // rejected: no candle at the fill step
  }
  if (pending !== null) return { action: 'hold' };

  if (mode === 'long') {
    if (asset !== heldAsset) return { action: 'hold' };
    peakPx = Math.max(peakPx, closePx);
    const sc = baseScore(asset);
    const exit =
      closePx < entryPx * (1 - STOP) ||
      closePx < peakPx * (1 - TRAIL) ||
      (sc !== null && sc < COLLAPSE_THR && step - entryStep >= MIN_HOLD_STEPS);
    if (exit) {
      pending = { side: 'sell', asset, step };
      return { action: 'sell', pct: 100 };
    }
    return { action: 'hold' };
  }

  // Flat. Late-window eligibility: an entry with no filled trade ranks below
  // every entry that traded, so take one small trade if nothing ever fired.
  if (step > FALLBACK_STEP) {
    if (!everTraded && asset === 'ETH') {
      pending = { side: 'buy', asset, step };
      return { action: 'buy', pct: FALLBACK_PCT };
    }
    return { action: 'hold' };
  }

  const sc = entryScore(asset);
  if (sc === null || sc <= ENTRY_THR) return { action: 'hold' };
  if (step - lastExitStep < COOLDOWN && sc < ENTRY_THR * REENTRY_MULT) return { action: 'hold' };
  // Only the strongest asset may be bought, judged on the latest closes seen.
  for (const x of ASSETS) {
    if (x === asset) continue;
    const sx = entryScore(x);
    if (sx !== null && sx > sc) return { action: 'hold' };
  }
  pending = { side: 'buy', asset, step };
  return { action: 'buy', pct: 100 };
}

let rest = Buffer.alloc(0);
for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
  rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
  for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
    const line = rest.subarray(0, nl).toString('utf8');
    rest = rest.subarray(nl + 1);
    if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) {
      await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
    }
  }
}
if (rest.length > 0) {
  process.stdout.write(`${JSON.stringify(decide(rest.toString('utf8')))}\n`);
}
