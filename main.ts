// BTC Ledger bot — "Patient Basket" (entry for make.fun bounty
// u-elha-btc-ledger-trade-14-assets-keep-the-most-2f05f6c4).
//
// Strategy (see STRATEGY.md for the full reasoning):
//   * ETH rides the trend: after a short 8-candle warm-up, buy 33% of
//     total holdings the first time its close is at or above its 8-candle
//     average. ETH's practice path was a smooth grind (max dip 1.8%), so
//     waiting for a dip only forfeits the rally.
//   * SOL and RAY buy the dip: buy 33% when the close is at least 2.0%
//     below its 48-candle high, the candle closes up (bounce confirmation),
//     and the close is at or above its 8-candle average (trend filter).
//     SOL/RAY had repeated 2-4.7% pullbacks that recovered, so the dip
//     entry buys below the recent high and rides the recovery.
//   * One leg per asset (33% each, ~70% deployed in total). No
//     take-profit and no trend-break exit: in the practice window both
//     cut winners and added fee churn. The only exit is the drawdown
//     brake: if total holdings fall 3.0% below their running peak, sell
//     everything and sit out 24 steps (6 hours).
//   * Exact BigInt integer arithmetic for all prices/amounts; no floats
//     for money, no randomness, no network, no Date. Deterministic: the
//     same input lines always produce the same answers.
//   * One JSON decision per input line, answered before the next line
//     arrives (lockstep). Any malformed input line is answered with hold.
//   * Buy/sell percentages are clamped to the harness range 20-100, so
//     the bot can never emit a malformed decision.
//
// Practice-window results (kit grade-local, --driver process, 5 Dec 2026):
//   score 1.0770 (1,076,973,335,175 pBTC), final 1.0983 BTC, worst
//   drawdown 1.9457%, 3 trades (ETH 1, SOL 1, RAY 1), 0 of 864 decisions
//   rejected, bar met. Two executions, L1 regrade reproduced byte for
//   byte (action_log_sha256 0dedc4a6989fbaeaf6a385b8a1bc6464ce9e26055291bb670b625c606e5d9ca6).
//   Split-half: steps 0-143 score 0.9946 (final 1.0068), steps 144-287
//   score 1.0668 (final 1.0879). See REPORT.md for the full test log.
import { createInterface } from 'node:readline';

const STEP_MS = 15 * 60_000;
const PBTC = 10n ** 12n;
const DIP_BP_1 = 200; // leg 1: dip from 48-candle high, basis points
const DIP_BP_2 = 200; // leg 2: deeper dip (unused; one leg per asset)
const TP_BP = 10000; // take-profit, basis points (10000 = disabled)
const BRAKE_BP = 300; // portfolio drawdown that triggers the brake, bp
const BRAKE_COOL_STEPS = 24; // steps to sit out after a brake
const SMA_LEN = 8; // trend window, candles
const HIGH_LEN = 48; // dip-reference window, candles
const LEG_PCT = 33; // buy size per leg, % of total holdings
const TREND_ON = 1; // 1 = require close >= SMA for first-leg buys
const BREAK_BP = 10000; // trend-break exit, basis points (10000 = disabled)
const RIDE = 0; // 1 = trend-ride entries for all assets, 0 = dip-buy
const RIDE_ASSETS = 'ETH'; // assets that ride even when RIDE=0
const COOL_STEPS = 12; // steps to wait after a sell before re-buying
const LEG2_ON = 0; // 1 = allow a second leg (scale-in), 0 = one leg only
const LEG2_PCT = 33; // buy size of the second leg, % of total holdings

const HOLD = '{"action":"hold"}';

interface Pending { side: 'buy' | 'sell'; amount: bigint; t: number }
interface AssetState {
  closes: bigint[]; // last closes, oldest first (cap 128)
  qty: bigint;
  avgCost: bigint; // price per unit, qty-weighted entry cost (0 when flat)
  pending: Pending | null;
  legs: number; // open legs (0..2)
  cooldownUntil: number; // step index before which no re-buy after a sell
}

const assets = new Map<string, AssetState>();
let btc = PBTC; // 1 BTC paper, pBTC
let peakE = PBTC;
let firstT: number | null = null;
let brakeUntilStep = -1;

function stateFor(a: string): AssetState {
  let s = assets.get(a);
  if (!s) { s = { closes: [], qty: 0n, avgCost: 0n, pending: null, legs: 0, cooldownUntil: -1 }; assets.set(a, s); }
  return s;
}
const afterFee = (x: bigint): bigint => (x * 9970n) / 10000n;
const valueOf = (q: bigint, p: bigint): bigint => (q * p) / PBTC;

/** Total holdings E: BTC + positions at latest closes. Pending fills of
 *  assets whose lines have not arrived yet this step are not yet applied;
 *  the error is bounded (fee + one gap move) and the buy/sell guards below
 *  are exact despite it (a pending spend counts in `waiting` until its fill
 *  removes it from both btc and waiting at once). */
function equity(): bigint {
  let e = btc;
  for (const s of assets.values()) {
    if (s.qty > 0n) {
      const latest = s.closes[s.closes.length - 1];
      if (latest !== undefined) e += valueOf(s.qty, latest);
    }
  }
  return e;
}
function waitingBuys(): bigint {
  let w = 0n;
  for (const s of assets.values()) if (s.pending?.side === 'buy') w += s.pending.amount;
  return w;
}

function decide(line: string): string {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try { c = JSON.parse(line); } catch { return HOLD; }
  if (!c || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string') return HOLD;
  if (!/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const o = BigInt(open);
  const k = BigInt(close);
  if (o <= 0n || k <= 0n) return HOLD;
  if (firstT === null) firstT = t as number;
  const step = Math.floor(((t as number) - firstT) / STEP_MS);
  const st = stateFor(asset as string);

  // 1. Apply this asset's pending fill (fills at this step's open) — but
  // only when this line is the very next step after the decision; a later
  // line means the replay rejected it (no_candle), so drop it.
  if (st.pending !== null) {
    if ((t as number) === st.pending.t + STEP_MS) {
      if (st.pending.side === 'buy') {
        const q = (afterFee(st.pending.amount) * PBTC) / o;
        if (q > 0n) {
          const oldQ = st.qty;
          st.avgCost = oldQ === 0n ? o : (oldQ * st.avgCost + q * o) / (oldQ + q);
          st.qty = oldQ + q;
          btc -= st.pending.amount;
        }
      } else {
        const gross = valueOf(st.pending.amount, o);
        btc += afterFee(gross);
        st.qty -= st.pending.amount;
        if (st.qty === 0n) { st.avgCost = 0n; st.legs = 0; }
      }
    }
    st.pending = null;
  }

  // 2. Record the candle, update equity and peak.
  st.closes.push(k);
  if (st.closes.length > 128) st.closes.shift();
  const e = equity();
  if (e > peakE) peakE = e;
  const inBrake = step < brakeUntilStep;

  // 3. Drawdown brake: sell everything, sit out BRAKE_COOL_STEPS.
  // This is the only exit. It never triggered on the practice window
  // (max drawdown 1.95% < 3.0%); it exists for a down final window.
  if (!inBrake && (e * 10000n < peakE * BigInt(10000 - BRAKE_BP))) {
    brakeUntilStep = step + BRAKE_COOL_STEPS;
    if (st.qty > 0n && st.pending === null) {
      const q = (e * PBTC) / k;
      const sellQ = q >= st.qty ? st.qty : q;
      if (sellQ > 0n) { st.pending = { side: 'sell', amount: sellQ, t: t as number }; st.cooldownUntil = step + COOL_STEPS; return '{"action":"sell","pct":100}'; }
    }
    return HOLD;
  }
  if (inBrake) {
    if (st.qty > 0n && st.pending === null) {
      const q = (e * PBTC) / k;
      const sellQ = q >= st.qty ? st.qty : q;
      if (sellQ > 0n) { st.pending = { side: 'sell', amount: sellQ, t: t as number }; st.cooldownUntil = step + COOL_STEPS; return '{"action":"sell","pct":100}'; }
    }
    return HOLD;
  }

  // 4. Helpers over this asset's history.
  const n = st.closes.length;
  const prevClose = n >= 2 ? st.closes[n - 2]! : null;
  let sma = 0n;
  if (n >= SMA_LEN) {
    let sum = 0n;
    for (let i = n - SMA_LEN; i < n; i++) sum += st.closes[i]!;
    sma = sum / BigInt(SMA_LEN);
  }
  let high = 0n;
  const hStart = Math.max(0, n - HIGH_LEN);
  for (let i = hStart; i < n; i++) if (st.closes[i]! > high) high = st.closes[i]!;

  // 5. Exits for a held position: take-profit, then trend break.
  // Both are disabled in this entry (TP_BP / BREAK_BP = 10000), so a
  // held position is only ever sold by the drawdown brake above.
  if (st.qty > 0n && st.pending === null) {
    if (st.avgCost > 0n && k * 10000n >= st.avgCost * BigInt(10000 + TP_BP)) {
      const q = (e * PBTC) / k;
      const sellQ = q >= st.qty ? st.qty : q;
      if (sellQ > 0n) { st.pending = { side: 'sell', amount: sellQ, t: t as number }; st.cooldownUntil = step + COOL_STEPS; return '{"action":"sell","pct":100}'; }
    }
    if (sma > 0n && k * 10000n < sma * BigInt(10000 - BREAK_BP)) {
      const q = (e * PBTC) / k;
      const sellQ = q >= st.qty ? st.qty : q;
      if (sellQ > 0n) { st.pending = { side: 'sell', amount: sellQ, t: t as number }; st.cooldownUntil = step + COOL_STEPS; return '{"action":"sell","pct":100}'; }
    }
    // No exit: fall through to section 6 — a deeper dip may add leg 2.
  }

  // 6. Entries: warm-up, cooldown, then dip-buy or trend-ride.
  // The trend filter applies only to the FIRST leg; leg 2 is a scale-in
  // on a deeper dip of an already-open position (disabled here).
  if (st.pending !== null || st.legs >= 2 || (st.legs === 1 && LEG2_ON === 0) || n < SMA_LEN) return HOLD;
  if (step < st.cooldownUntil) return HOLD;
  if (TREND_ON === 1 && st.legs === 0 && sma > 0n && k < sma) return HOLD;
  const rideThis = RIDE === 1 || (RIDE_ASSETS !== '' && RIDE_ASSETS.split(',').includes(asset as string));
  if (!rideThis || st.legs > 0) {
    // Dip-buy path (or leg-2 scale-in in either mode): bounce + dip.
    if (prevClose === null || k <= prevClose) return HOLD; // bounce confirmation
    const dipBp = st.legs === 0 ? DIP_BP_1 : DIP_BP_2;
    if (high <= 0n || k * 10000n > high * BigInt(10000 - dipBp)) return HOLD;
  }
  // RIDE mode, first leg: no dip/bounce needed — trend confirmation suffices.
  // Clamp the percentage to the harness range 20-100: a malformed
  // decision would be rejected AND corrupt this bot's internal mirror of
  // its own fills, so the clamp is load-bearing, not cosmetic.
  const pct = Math.min(100, Math.max(20, st.legs === 0 ? LEG_PCT : LEG2_PCT));
  const spend = (e * BigInt(pct)) / 100n;
  if (spend > btc - waitingBuys()) return HOLD;
  st.pending = { side: 'buy', amount: spend, t: t as number };
  st.legs += 1;
  return `{"action":"buy","pct":${pct}}`;
}

const rl = createInterface({ input: process.stdin, terminal: false });
rl.on('line', (line) => {
  const ans = decide(line);
  if (!process.stdout.write(ans + '\n')) rl.pause(), process.stdout.once('drain', () => rl.resume());
});
