# Strategy: patient concentrated trend rotation

The bot starts flat in BTC and holds at most one asset (ETH, SOL or RAY,
quoted in BTC) at a time. It is built for a 288-step (3-day) window scored
as final BTC × (1 − worst drawdown), with a 0.3% fee per trade and a 20%
minimum order size: churn is fatal (the kit's candle-momentum baseline
scores ~0.62 on the practice window), so the bot trades rarely and, when it
trades, with full concentration.

## Entry

For each asset, a momentum score combines log returns over 6, 18 and 54
candles (1.5h / 4.5h / 13.5h), each divided by the square root of its
horizon, weighted 0.4 / 0.3 / 0.3. An asset may be bought only when all of
these hold on its own candle line:

- its score exceeds 0.006;
- it is the highest-scoring asset on the latest closes seen;
- its close breaks out above the previous 48 closes (12h high);
- the median score across the three assets is positive (basket-wide
  confirmation, so a lone spike in one thin asset does not trigger entry);
- at least 12 steps have passed since the last exit, unless the score is
  at least 1.5× the entry threshold.

The buy is 100% of total holdings. Orders fill at the next candle's open,
as the rules specify; the bot tracks its pending order and reconciles the
fill (or rejection, if the asset has no candle at the fill step) from the
line timestamps.

## Exit

While long, the whole position is sold (100%) on the held asset's line when
any of these fires:

- stop-loss: close 3% below the entry fill price;
- trailing stop: close 3.5% below the highest close since entry — this
  locks in gains and caps the drawdown the score is multiplied by;
- momentum collapse: score below −0.006 at least 8 steps after entry.

After an exit the bot is flat in BTC and may re-enter under the entry rules
above (possibly a different asset: rotation happens through BTC).

## Eligibility fallback

An entry with no filled trade ranks below every entry that traded. If no
signal has fired by step 276, the bot buys 20% ETH once so the entry is
prize-eligible; the position is then closed by the end-of-window sale.

## Determinism and robustness

No randomness, no clock, no network, no imports: identical candles give
identical decisions. Parameters are round numbers chosen from a small set of
strategy families (trend rotation at several concentrations, mean
reversion, conservative 20% sizing) compared on the practice window and on
resampled paths (joint block bootstrap of the practice candles, raw and
demeaned, plus synthetic daily-regime paths), favouring the upper tail of
the score distribution while keeping the median and drawdown sane. On the
practice window the bot makes one trade (buys RAY at step 230, holds to the
end) for a score of about 1.042 (final BTC ≈ 1.078, worst drawdown ≈ 3.4%),
versus 1.000 for holding BTC and ≈ 0.621 for the momentum baseline.
