// Pump Sprint 581 — a deterministic paper-trading bot for the pumpfun-replay/v2 harness.
//
// Idea, in one paragraph: most brand-new pump.fun coins die within minutes, and the ones that
// run usually show it early — repeated buys from several different wallets, buy volume clearly
// ahead of sell volume, and a price that has already lifted off its launch level without going
// fully vertical. This bot waits for that confirmation instead of sniping creations blind, buys
// a modest fixed slice (never more than the harness size cap, which is 1% of the coin's real SOL
// reserve), and then manages the exit mechanically: a hard stop-loss, a take-profit, a trailing
// stop once a trade is meaningfully green, and a time stop so a dead position frees its slot
// for the next candidate. At most five positions are open at once, each coin is bought at most
// once, and position size shrinks as free cash falls, so a bad streak cannot compound. Curve
// fees (about 1.25% a side) plus the per-order transaction fee are the reason every threshold
// here is set well away from zero: a trade has to move several percent before it pays for
// itself, so the bot only acts on moves that are already large. Nothing reads a clock or a
// random source; the same event stream always produces the same orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

// ---- tunables (all plain constants; the strategy is the same on every window) ----
const SOL = Number(LAMPORTS_PER_SOL);
const MAX_STAKE_LAMPORTS = 400_000_000n; // 0.40 SOL: big enough to matter, small vs 10 SOL capital
const MIN_STAKE_LAMPORTS = 50_000_000n; // 0.05 SOL: below this the round trip cannot pay its fees
const MIN_REAL_RESERVE_SOL = 5; // real SOL in the curve: some liquidity must already exist
const MAX_REAL_RESERVE_SOL = 60; // past this the curve is near completion and the move is spent
const MIN_TRADES = 10; // observed trades before a coin may be bought
const MIN_BUYERS = 6; // distinct buying wallets: one whale is not confirmation
const MIN_BUY_SHARE = 0.62; // buys must be at least this share of observed SOL volume
const MIN_LIFT = 1.25; // price vs first observed price: momentum must already be real
const MAX_LIFT = 4.5; // beyond this we would be chasing the top of the move
const MAX_PULLBACK_FROM_PEAK = 0.88; // skip coins already dumping off their peak
const MAX_BATCH_JUMP = 1.35; // skip a coin that just went vertical in one batch (latency trap)
const STOP_LOSS = 0.82; // exit at -18% from entry: fees make deeper holes hard to climb out of
const TAKE_PROFIT = 1.9; // exit at +90%: bonding-curve runs rarely stay orderly past a double
const TRAIL_ARM = 1.35; // trailing stop arms once a trade is +35%
const TRAIL_GIVEBACK = 0.82; // then exit if price falls 18% from its peak
const MAX_HOLD_SLOTS = 6000; // ~40 minutes: a coin that has not moved by then is dead weight
const BUY_SLIPPAGE_BPS = 1500; // wide enough that 2-slot latency rarely fails the fill
const SELL_SLIPPAGE_BPS = 2500; // exits value certainty over the last percent

interface CoinWatch {
  firstPrice: number;
  peakPrice: number;
  prevBatchPrice: number;
  trades: number;
  buySol: number;
  sellSol: number;
  buyers: Set<string>;
  bought: boolean;
}

interface OpenTrade {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const buyPending = new Set<string>();

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    // Record fills first: a filled buy opens a managed trade at its real fill price, and a
    // filled (or failed) sell closes the bookkeeping for that mint.
    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        buyPending.delete(fill.mint);
        if (fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
          const entryPrice = Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
          open.set(fill.mint, { entryPrice, peakPrice: entryPrice, entrySlot: fill.slot, sellSent: false });
        }
      } else if (fill.status === 'filled') {
        open.delete(fill.mint);
      } else {
        const trade = open.get(fill.mint);
        if (trade) trade.sellSent = false; // failed sell: retry on a later batch
      }
    }

    // Fold this batch's trades into the per-coin watch statistics.
    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      touched.add(event.mint);
      const price = curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      let coin = watch.get(event.mint);
      if (!coin) {
        coin = {
          firstPrice: price,
          peakPrice: price,
          prevBatchPrice: price,
          trades: 0,
          buySol: 0,
          sellSol: 0,
          buyers: new Set<string>(),
          bought: false,
        };
        watch.set(event.mint, coin);
      }
      coin.trades += 1;
      const sol = Number(BigInt(event.sol_amount)) / SOL;
      if (event.is_buy) {
        coin.buySol += sol;
        coin.buyers.add(event.user);
      } else {
        coin.sellSol += sol;
      }
      if (price > coin.peakPrice) coin.peakPrice = price;
    }

    // Exits before entries, so a freed slot can be reused in the same reply.
    for (const [mint, trade] of open) {
      const holding = state.positions.get(mint);
      const curve = state.curves.get(mint);
      if (!holding || holding.token_amount === 0n) {
        open.delete(mint);
        continue;
      }
      if (!curve || curve.complete || trade.sellSent) continue;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || trade.entryPrice <= 0) continue;
      if (price > trade.peakPrice) trade.peakPrice = price;
      const ratio = price / trade.entryPrice;
      const peakRatio = trade.peakPrice / trade.entryPrice;
      const aged = batch.slot - trade.entrySlot > MAX_HOLD_SLOTS;
      const stopped = ratio <= STOP_LOSS;
      const banked = ratio >= TAKE_PROFIT;
      const trailed = peakRatio >= TRAIL_ARM && price <= trade.peakPrice * TRAIL_GIVEBACK;
      if (stopped || banked || trailed || aged) {
        if (orders.length < state.hello.caps.max_orders_per_batch) {
          orders.push({
            side: 'sell',
            mint,
            token_amount: holding.token_amount,
            max_slippage_bps: SELL_SLIPPAGE_BPS,
          });
          trade.sellSent = true;
        }
      }
    }

    // Entries: only coins that traded in this batch, strongest buy share first.
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const candidates: { mint: string; buyShare: number; volume: number }[] = [];
    for (const mint of touched) {
      const coin = watch.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (coin.bought || open.has(mint) || buyPending.has(mint)) continue;
      const volume = coin.buySol + coin.sellSol;
      if (volume <= 0) continue;
      candidates.push({ mint, buyShare: coin.buySol / volume, volume });
    }
    candidates.sort((a, b) => b.buyShare - a.buyShare || b.volume - a.volume);

    for (const candidate of candidates) {
      if (slots <= 0 || orders.length >= state.hello.caps.max_orders_per_batch) break;
      const coin = watch.get(candidate.mint)!;
      const curve = state.curves.get(candidate.mint)!;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || coin.firstPrice <= 0) continue;
      const lift = price / coin.firstPrice;
      const batchJump = coin.prevBatchPrice > 0 ? price / coin.prevBatchPrice : 1;
      const confirmed =
        coin.trades >= MIN_TRADES &&
        coin.buyers.size >= MIN_BUYERS &&
        candidate.buyShare >= MIN_BUY_SHARE &&
        realSol >= MIN_REAL_RESERVE_SOL &&
        realSol <= MAX_REAL_RESERVE_SOL &&
        lift >= MIN_LIFT &&
        lift <= MAX_LIFT &&
        price >= coin.peakPrice * MAX_PULLBACK_FROM_PEAK &&
        batchJump <= MAX_BATCH_JUMP;
      if (!confirmed) continue;

      // Size: the fixed stake, the harness cap, and an eighth of free cash — whichever is
      // smallest. Shrinking with free cash is the drawdown brake.
      let stake = MAX_STAKE_LAMPORTS;
      const cap = state.maxBuyLamports(candidate.mint);
      if (cap < stake) stake = cap;
      const cashSlice = free / 8n;
      if (cashSlice < stake) stake = cashSlice;
      if (stake < MIN_STAKE_LAMPORTS || free < stake + txFee) continue;

      orders.push({
        side: 'buy',
        mint: candidate.mint,
        quote_lamports: stake,
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      coin.bought = true;
      buyPending.add(candidate.mint);
      free -= stake + txFee;
      slots -= 1;
    }

    // Remember each touched coin's price so the next batch can measure its jump.
    for (const mint of touched) {
      const coin = watch.get(mint);
      const curve = state.curves.get(mint);
      if (coin && curve) {
        coin.prevBatchPrice = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      }
    }

    return orders;
  },
});

