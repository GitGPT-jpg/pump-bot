// Pump.fun Bot Sprint: momentum bot with exits.
// Buys each new coin early (0.05 SOL) once its size cap allows, then exits:
// take profit at +50% over cost basis, stop loss at -30%. Holding to the
// end only when neither triggers. Exits create the round trips the
// guardrails count (>=20 coins, >=0.01 SOL each) and lock in gains instead
// of riding memecoins to zero.
//
// Run by the grader as `node /bot/main.ts` with this directory mounted at /bot.

import { LAMPORTS_PER_SOL, runBot, type BuyInput, type SellInput } from './vendor/makefun-bot.ts';

const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 20n; // 0.05 SOL per coin
const MIN_BUY_LAMPORTS = LAMPORTS_PER_SOL / 200n; // 0.005 SOL: wait for the cap
const MAX_SLIPPAGE_BPS = 10_000;
// Take profit at +50%, stop loss at -30% (ratios in basis points of cost).
const TAKE_PROFIT_BPS = 15_000n; // 1.50x cost basis
const STOP_LOSS_BPS = 7_000n; // 0.70x cost basis

/** Coins created and not yet decided. */
const candidates = new Set<string>();

/** Current price in lamports per token, from the curve's virtual reserves. */
function pricePerToken(curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint }): bigint | null {
  if (curve.virtual_token_reserves === 0n) return null;
  return curve.virtual_quote_reserves / curve.virtual_token_reserves;
}

/**
 * Current price over cost basis, in basis points, computed in one bigint
 * expression so the tiny per-token values never truncate to zero:
 * (vq / vt) / (cost / tokens) * 10000 = vq * tokens * 10000 / (vt * cost).
 */
function ratioBps(
  curve: { virtual_token_reserves: bigint; virtual_quote_reserves: bigint },
  holding: { token_amount: bigint; cost_lamports: bigint },
): bigint | null {
  if (curve.virtual_token_reserves === 0n || holding.cost_lamports === 0n || holding.token_amount === 0n) return null;
  return (curve.virtual_quote_reserves * holding.token_amount * 10_000n) / (curve.virtual_token_reserves * holding.cost_lamports);
}

await runBot({
  onBatch(state, batch) {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    let free = state.freeCashLamports();
    let slots = caps.max_open_positions - state.committedPositionCount();
    const orders: Array<BuyInput | SellInput> = [];

    // 1. Exits first: take profit / stop loss on held positions.
    for (const [mint, holding] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const ratio = ratioBps(curve, holding);
      if (ratio === null) continue;
      if (ratio >= TAKE_PROFIT_BPS || ratio <= STOP_LOSS_BPS) {
        if (orders.length >= caps.max_orders_per_batch) continue;
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }

    // 2. Entries: buy each new coin once, as soon as the size cap allows.
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') candidates.add(e.mint);
      if (!candidates.has(e.mint)) continue;
      const curve = state.curves.get(e.mint);
      if (curve === undefined || curve.complete) {
        candidates.delete(e.mint);
        continue;
      }
      const cap = state.maxBuyLamports(e.mint);
      if (cap < MIN_BUY_LAMPORTS) continue;
      candidates.delete(e.mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (orders.length >= caps.max_orders_per_batch || slots <= 0 || free < amount + tx) continue;
      orders.push({ side: 'buy', mint: e.mint, quote_lamports: amount, max_slippage_bps: MAX_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  },
});
