# STRATEGY.md — BTC Ledger bot ("Patient Basket")

How this bot decides. No backtest claims beyond the measured dev numbers
at the bottom; the final window (11–14 Dec) is unseen, and nothing here
promises how it will behave there.

## The game

The bot starts with 1.0 BTC (paper). It reads 15-minute candle lines for
ETH, SOL and RAY quoted against BTC (BTC's own line is never sent), and
answers each line with exactly one JSON decision before the next line
arrives: `{"action":"hold"}`, or `{"action":"buy"/"sell","pct":N}` with N
a whole number from 20 to 100 (% of total holdings). Every trade fills at
the NEXT candle's open and pays a 0.3% fee. Score = floor(final BTC ×
(1 − worst drawdown)). At least one filled trade is required, or the bot
ranks below every trader. The final window is a different 3 days from the
practice window, so the strategy is built for robustness across regimes,
not for the highest practice score.

## What the bot does

**One leg per asset, 33% of total holdings each (~70% deployed in total).**
Three assets, three decisions, then it mostly holds. Few trades is a
feature: at a 0.3% fee per fill, every round trip costs 0.6%, and the
measured 1-candle momentum baseline scored 0.6209 on the practice data
precisely because it traded 440 times.

**ETH rides the trend.** After an 8-candle warm-up, ETH is bought the
first time its close is at or above its 8-candle average. ETH's practice
path was a smooth grind (largest dip from its running high: 1.8%, no
recovered dip of 2% or more), so waiting for a dip only forfeits the
rally. Buying on trend confirmation gets the position on early.

**SOL and RAY buy the dip.** A first leg is bought when all three hold:
the close is at least 2.0% below its 48-candle high, the candle closes up
(bounce confirmation — never buy a still-falling candle), and the close is
at or above its 8-candle average (trend filter — never buy into a
downtrend). SOL and RAY had repeated 2–4.7% pullbacks that recovered, so
the dip entry buys below the recent high and rides the recovery.

**The only exit is the drawdown brake.** If total holdings fall 3.0%
below their running peak, the bot sells everything and sits out 24 steps
(6 hours). There is no take-profit and no trend-break exit: both were
tested and both hurt — a +4%/+6% take-profit capped the rally and added
fee churn (practice score fell from 1.0770 to 1.0457), and a tight brake
(1.5%) sold into a pullback and missed the recovery (score 0.9675). The
3% brake never triggered on the practice window; it exists for a down
final window, where it was verified on inverted practice data (score
1.0060, 6 trades, brake fired once and protected the book).

## What the bot does NOT do

- No take-profit, no trend-break exit, no second leg (scale-in). A
  second leg was tested: it pushed drawdown past the brake, the brake
  fired mid-rally, and the practice score fell to 0.9458–0.9612.
- No per-candle momentum or trend-following entries: candle direction is
  ~50/50, so naive momentum whipsaws and the fee destroys it.
- No floats for money or prices: all arithmetic is exact BigInt. No
  randomness, no network, no clock. The same input always produces the
  same answers (verified: two executions byte-identical, kit L1 regrade
  reproduced byte for byte).
- Buy/sell percentages are clamped to 20–100 before sending. A malformed
  decision would be rejected by the engine AND corrupt this bot's
  internal mirror of its own fills, so the clamp is load-bearing.

## Measured dev results (practice window 1–4 Dec, kit grade-local)

- Score **1.0770** (1,076,973,335,175 pBTC), final **1.0983 BTC**,
  worst drawdown **1.9457%**, **3 trades** (ETH 1, SOL 1, RAY 1),
  0 of 864 decisions rejected, minimum-trade bar met.
- Split-half robustness: steps 0–143 (flat regime) score 0.9946
  (final 1.0068, drawdown 1.21%); steps 144–287 (rally regime) score
  1.0668 (final 1.0879, drawdown 1.94%). The strategy does not depend
  on one half of the window.
- Down-market probe (practice prices inverted, alt/BTC ratio falling
  ~9%): score 1.0060, final 1.0226, drawdown 1.62%, 6 trades.

## Risks (honest)

- The final window is unseen. If it is flat, the bot scores near 1.0
  (its flat-half practice score was 0.9946). If alts fall hard, the
  brake caps the loss near 3% plus gap risk, but the bot will still
  finish below 1.0. If alts rally, it should capture most of it.
- Only 3 paid places exist and 1,538 entries were already on the
  practice leaderboard; the practice top was 1.2769. This entry's
  practice score (1.0770) is above the practice median (1.0401) but
  below the top 15 (1.1084–1.1516), so a prize needs the final window
  to suit a patient holder.
- The 2.0% dip threshold and the 8-candle trend window were chosen on
  the practice window's structure (SOL/RAY pullback depths, ETH's
  smoothness). They are principled, not curve-fitted to the decimal —
  deeper dips (2.5%) were tested and scored worse (1.0521, one asset
  never bought) — but any parameter chosen on one 3-day window carries
  regime risk.
