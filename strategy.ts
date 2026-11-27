// Replay sprint strategy: traction momentum with hard exits.
//
// Idea in one paragraph: most pump.fun coins pump once and die, and chasing the rise means
// buying the top, so this bot does the opposite. A coin becomes a candidate on its
// CreateEvent and is only bought after it has pumped hard (peak at least 2.2x its create
// price), pulled back deep (now at 30-62% of that peak) and stopped falling, with enough
// real SOL reserve left that the size cap allows a real stake and buyers still dominating
// lifetime flow. Positions are small and capped at five, every position carries a take
// profit, a stop loss, a trailing stop and a time stop, and capital is recycled fast so the
// bot can complete round trips on many distinct coins instead of marrying a few bags.
//
// All decisions are pure functions of the batches seen so far: no clock, no randomness, no
// environment, so the two grading executions produce identical orders.

import {
  LAMPORTS_PER_SOL,
  type Batch,
  type BotState,
  type OrderInput,
  type Pubkey,
} from './vendor/makefun-bot.ts';

/** Buy at most this much SOL into one coin (the per-reply size cap may lower it). */
const STAKE_LAMPORTS = LAMPORTS_PER_SOL / 16n; // 0.0625 SOL
/** Never buy less than this: a round trip must clear the 0.01 SOL guardrail with margin. */
const MIN_STAKE_LAMPORTS = LAMPORTS_PER_SOL / 50n; // 0.02 SOL
/** A candidate needs at least this much real SOL in its curve before it can be bought. */
const MIN_REAL_RESERVE = LAMPORTS_PER_SOL * 3n; // 3 SOL -> size cap is 0.03 SOL
/** ...and at least this many trades: traction, not a single wallet painting the tape. */
const MIN_TRADES = 12;
/** Buyers must dominate the coin's quote volume by this ratio before an entry. */
const BUY_PRESSURE = 1.2;
/** Skip coins whose price already multiplied past this since creation (buying the top). */
const MAX_RUNUP = 40.0;
/** Recent price must be at least flat-to-up versus the reference sample. */
const MIN_RECENT_GAIN = 1.02;
/** Exit when the position's mark value reaches this multiple of its cost. */
const TAKE_PROFIT = 1.25;
/** Exit when the mark value falls to this fraction of cost. */
const STOP_LOSS = 0.85;
/** Once a position peaked above this multiple, sell when it gives back this share of peak. */
const TRAIL_ARM = 1.3;
const TRAIL_GIVEBACK = 0.8;
/** Recycle a stale position after this many slots unless it is clearly winning. */
const TIME_STOP_SLOTS = 2400;
const TIME_STOP_KEEP = 1.05;
/** Pause new entries when equity falls this far below its peak (drawdown guardrail is 50%). */
const DRAWDOWN_PAUSE = 0.68;
const PAUSE_SLOTS = 1500;
/** Slippage tolerance: buys moderate, sells wide so exits actually fill in a falling market. */
const BUY_SLIPPAGE_BPS = 900;
const SELL_SLIPPAGE_BPS = 2500;

interface CoinWatch {
  createdSlot: number;
  createPrice: number;
  trades: number;
  buyQuote: bigint;
  sellQuote: bigint;
  /** Price samples: one per batch in which the coin traded, oldest first, capped. */
  samples: { slot: number; price: number }[];
  /** Highest unit price seen on any trade so far. */
  peakPrice: number;
  peakRealReserve: bigint;
  decided: boolean;
}

interface HeldInfo {
  firstSeenSlot: number;
  peakRatio: number;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

/** Gross SOL a full sell would return on the constant-product curve, before sell fees. */
function sellQuoteOf(vq: bigint, vt: bigint, tokens: bigint): bigint {
  if (tokens <= 0n || vt <= 0n) return 0n;
  return (vq * tokens) / (vt + tokens);
}

export class SprintStrategy {
  private watch = new Map<Pubkey, CoinWatch>();
  private held = new Map<Pubkey, HeldInfo>();
  private entered = new Set<Pubkey>();
  private equityPeak = 0n;
  private pausedUntilSlot = -1;

  /** Fold this batch's events into the watch table before deciding orders. */
  private observe(state: BotState, batch: Batch): void {
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        if (!this.watch.has(e.mint)) {
          this.watch.set(e.mint, {
            createdSlot: batch.slot,
            createPrice: priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves)),
            trades: 0,
            buyQuote: 0n,
            sellQuote: 0n,
            samples: [],
            peakPrice: 0,
            peakRealReserve: 0n,
            decided: false,
          });
        }
        continue;
      }
      if (e.event !== 'TradeEvent') continue;
      const w = this.watch.get(e.mint);
      if (w === undefined) continue;
      w.trades += 1;
      const q = BigInt(e.quote_amount);
      if (e.is_buy) w.buyQuote += q;
      else w.sellQuote += q;
      const real = BigInt(e.real_quote_reserves);
      if (real > w.peakRealReserve) w.peakRealReserve = real;
      const tradePrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
      if (tradePrice > w.peakPrice) w.peakPrice = tradePrice;
    }
    // One price sample per traded coin per batch, from the state's post-batch reserves.
    const sampled = new Set<Pubkey>();
    for (const e of batch.events) {
      if (e.event !== 'TradeEvent' || sampled.has(e.mint)) continue;
      sampled.add(e.mint);
      const w = this.watch.get(e.mint);
      const c = state.curves.get(e.mint);
      if (w === undefined || c === undefined) continue;
      w.samples.push({ slot: batch.slot, price: priceOf(c.virtual_quote_reserves, c.virtual_token_reserves) });
      if (w.samples.length > 24) w.samples.shift();
    }
  }

  /** Price roughly `lookback` slots before the latest sample, or the oldest sample. */
  private referencePrice(w: CoinWatch, nowSlot: number, lookback: number): number {
    let ref = w.samples[0];
    for (const s of w.samples) {
      if (s.slot <= nowSlot - lookback) ref = s;
      else break;
    }
    return ref === undefined ? w.createPrice : ref.price;
  }

  private hasPending(state: BotState, mint: Pubkey, side: 'buy' | 'sell'): boolean {
    for (const p of state.pending.values()) {
      if (p.order.mint === mint && p.order.side === side) return true;
    }
    return false;
  }

  onBatch(state: BotState, batch: Batch): OrderInput[] {
    const { caps } = state.hello;
    const tx = state.txFeeLamports();
    const orders: OrderInput[] = [];
    this.observe(state, batch);

    // ---- exits first: they free slots and cash for new entries -------------------------
    let equity = state.cash;
    for (const [mint, pos] of state.positions) {
      const curve = state.curves.get(mint);
      if (curve === undefined) continue;
      const value = sellQuoteOf(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount);
      equity += value;
      if (!this.held.has(mint)) {
        this.held.set(mint, { firstSeenSlot: batch.slot, peakRatio: 1 });
      }
      const info = this.held.get(mint)!;
      if (pos.cost_lamports <= 0n) continue;
      const ratio = Number(value) / Number(pos.cost_lamports);
      if (ratio > info.peakRatio) info.peakRatio = ratio;
      if (curve.complete || this.hasPending(state, mint, 'sell')) continue;

      const w = this.watch.get(mint);
      const reserveCollapsed =
        w !== undefined && w.peakRealReserve > 0n && curve.real_quote_reserves * 10n < w.peakRealReserve * 3n;
      const heldSlots = batch.slot - info.firstSeenSlot;
      const exit =
        ratio >= TAKE_PROFIT ||
        ratio <= STOP_LOSS ||
        (info.peakRatio >= TRAIL_ARM && ratio <= info.peakRatio * TRAIL_GIVEBACK) ||
        reserveCollapsed ||
        (heldSlots >= TIME_STOP_SLOTS && ratio < TIME_STOP_KEEP);
      if (exit && orders.length < caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
      }
    }
    // Forget bookkeeping for mints no longer held and with nothing in flight.
    for (const mint of [...this.held.keys()]) {
      if (!state.positions.has(mint) && !this.hasPending(state, mint, 'sell')) this.held.delete(mint);
    }

    // ---- drawdown brake ----------------------------------------------------------------
    if (equity > this.equityPeak) this.equityPeak = equity;
    if (
      this.equityPeak > 0n &&
      equity * 100n < this.equityPeak * BigInt(Math.round(DRAWDOWN_PAUSE * 100)) &&
      batch.slot > this.pausedUntilSlot
    ) {
      this.pausedUntilSlot = batch.slot + PAUSE_SLOTS;
    }
    if (batch.slot <= this.pausedUntilSlot) return orders;

    // ---- entries -----------------------------------------------------------------------
    let free = state.freeCashLamports();
    for (const p of state.pending.values()) if (p.order.side === 'sell') free += tx; // sells cost a fee too
    let slots = caps.max_open_positions - state.committedPositionCount();
    for (const e of batch.events) {
      if (orders.length >= caps.max_orders_per_batch || slots <= 0) break;
      if (e.event !== 'CreateEvent' && e.event !== 'TradeEvent') continue;
      const mint = e.mint;
      const w = this.watch.get(mint);
      if (w === undefined || w.decided || this.entered.has(mint)) continue;
      if (state.positions.has(mint) || this.hasPending(state, mint, 'buy')) continue;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) {
        w.decided = true;
        continue;
      }
      if (curve.real_quote_reserves < MIN_REAL_RESERVE || w.trades < MIN_TRADES) continue;
      const sellQ = w.sellQuote === 0n ? 1n : w.sellQuote;
      if (Number(w.buyQuote) / Number(sellQ) < BUY_PRESSURE) continue;
      const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (w.createPrice > 0 && price / w.createPrice > MAX_RUNUP) {
        w.decided = true; // already parabolic: never chase, now or later
        continue;
      }
      // Dip gate: the coin must have pumped hard, pulled back deep, and stopped falling.
      if (w.peakPrice <= 0 || w.createPrice <= 0) continue;
      if (w.peakPrice / w.createPrice < 2.2) continue; // never really pumped
      if (price / w.peakPrice > 0.62) continue; // pullback not deep enough yet
      if (price / w.peakPrice < 0.3) continue; // fell too far: dead, not dipping
      const ref = this.referencePrice(w, batch.slot, 240);
      if (ref > 0 && price / ref < 0.97) continue; // still in free fall

      const cap = state.maxBuyLamports(mint);
      const amount = cap < STAKE_LAMPORTS ? cap : STAKE_LAMPORTS;
      if (amount < MIN_STAKE_LAMPORTS) continue;
      if (free < amount + 2n * tx) continue;
      w.decided = true;
      this.entered.add(mint);
      orders.push({ side: 'buy', mint, quote_lamports: amount, max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      slots -= 1;
    }
    return orders;
  }
}
