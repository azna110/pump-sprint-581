// Pump Sprint 581 — a deterministic paper-trading bot for the pumpfun-replay/v2 harness.
//
// Why this shape: on pump.fun the average late buyer loses, because curve fees take about
// 1.25% a side and a two-slot latency means momentum chasers fill after the move. So this bot
// trades rarely and small, in two situations where the crowd has already done the confirming:
// (1) a "swarm" coin — at least 16 of its last 20 trades are buys from at least 14 different
// wallets, its real reserve is a healthy 3–25 SOL, and its price has lifted 1.5–4x off launch
// without dumping from its peak; it gets a tiny 0.02 SOL ticket. (2) a late-stage coin whose
// real reserve has reached 50–75 SOL, close to bonding-curve completion, still near its peak;
// it gets up to 0.12 SOL, because completion itself is the exit catalyst, but sized so one
// late-stage dump cannot erase many small wins. Every trade has a
// mechanical exit — stop-loss, take-profit, a trailing stop on swarm trades, and a time stop —
// each coin is bought at most once, at most five positions are open, and the bot stops opening
// new trades after 60 buys so a bad window cannot turn into a fee bonfire. A pacing rule adds
// tiny 0.012 SOL tickets on young, not-yet-dumping coins if buys are running below about one
// per twelve minutes, so the 20-coin round-trip guardrail is met even in a quiet six hours. Slippage limits are
// set so a fill that latency has already ruined is rejected for free instead of chased.
// Nothing reads a clock or a random source; the same event stream always gives the same orders.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const MAX_BUYS = 60;
const FILLER_STAKE = 12_000_000n; // 0.012 SOL pacing tickets (see below)
const SWARM_STAKE = 20_000_000n; // 0.02 SOL
const LATE_STAKE = 120_000_000n; // 0.12 SOL
const MIN_STAKE = 12_000_000n; // 0.012 SOL, just over the 0.01 SOL round-trip guardrail
const BUY_SLIPPAGE_BPS = 800;
const SELL_SLIPPAGE_BPS = 2000;

interface CoinWatch {
  firstPrice: number;
  peakPrice: number;
  trades: number;
  recentBuys: boolean[];
  recentBuyers: string[];
  bought: boolean;
}

interface OpenTrade {
  entryPrice: number;
  peakPrice: number;
  entrySlot: number;
  takeProfit: number;
  stopLoss: number;
  maxHoldSlots: number;
  trailArm: number;
  sellSent: boolean;
}

const watch = new Map<string, CoinWatch>();
const open = new Map<string, OpenTrade>();
const buyPending = new Set<string>();
let buysSent = 0;
let firstSlot = -1;

function curvePrice(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

await runBot({
  onBatch(state, batch) {
    const orders: OrderInput[] = [];
    const touched = new Set<string>();

    for (const fill of batch.fills) {
      if (fill.side === 'buy') {
        buyPending.delete(fill.mint);
        if (fill.status === 'filled' && BigInt(fill.token_amount) > 0n) {
          const entryPrice = Number(BigInt(fill.quote_lamports)) / Number(BigInt(fill.token_amount));
          const paid = BigInt(fill.quote_lamports);
          const late = paid > SWARM_STAKE;
          const filler = paid <= FILLER_STAKE;
          open.set(fill.mint, {
            entryPrice,
            peakPrice: entryPrice,
            entrySlot: fill.slot,
            takeProfit: late ? 1.35 : filler ? 1.4 : 1.6,
            stopLoss: late ? 0.85 : 0.8,
            maxHoldSlots: late ? 9000 : filler ? 3000 : 6000,
            trailArm: late || filler ? 99 : 1.35,
            sellSent: false,
          });
        }
      } else if (fill.status === 'filled') {
        open.delete(fill.mint);
      } else {
        const trade = open.get(fill.mint);
        if (trade) trade.sellSent = false;
      }
    }

    for (const event of batch.events) {
      if (event.event !== 'TradeEvent') continue;
      touched.add(event.mint);
      const price = curvePrice(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      let coin = watch.get(event.mint);
      if (!coin) {
        coin = { firstPrice: price, peakPrice: price, trades: 0, recentBuys: [], recentBuyers: [], bought: false };
        watch.set(event.mint, coin);
      }
      coin.trades += 1;
      coin.recentBuys.push(event.is_buy);
      coin.recentBuyers.push(event.is_buy ? event.user : '');
      if (coin.recentBuys.length > 20) {
        coin.recentBuys.shift();
        coin.recentBuyers.shift();
      }
      if (price > coin.peakPrice) coin.peakPrice = price;
    }

    // Exits first, so a freed slot can be reused in the same reply.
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
      const exit =
        ratio <= trade.stopLoss ||
        ratio >= trade.takeProfit ||
        (peakRatio >= trade.trailArm && price <= trade.peakPrice * 0.85) ||
        batch.slot - trade.entrySlot > trade.maxHoldSlots;
      if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SELL_SLIPPAGE_BPS });
        trade.sellSent = true;
      }
    }

    // Entries: late-stage coins first (bigger stake), then swarm coins (tiny tickets).
    let slots = state.hello.caps.max_open_positions - state.committedPositionCount();
    let free = state.freeCashLamports();
    const txFee = state.txFeeLamports();
    const lateCandidates: string[] = [];
    const swarmCandidates: string[] = [];
    for (const mint of touched) {
      const coin = watch.get(mint);
      const curve = state.curves.get(mint);
      if (!coin || !curve || curve.complete) continue;
      if (coin.bought || open.has(mint) || buyPending.has(mint)) continue;
      const realSol = Number(curve.real_quote_reserves) / SOL;
      const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      if (price <= 0 || coin.firstPrice <= 0) continue;
      if (realSol >= 50 && realSol <= 75 && coin.trades >= 30 && price >= coin.peakPrice * 0.85) {
        lateCandidates.push(mint);
        continue;
      }
      const recentBuyCount = coin.recentBuys.filter(Boolean).length;
      const distinctBuyers = new Set(coin.recentBuyers.filter((u) => u !== '')).size;
      const lift = price / coin.firstPrice;
      if (
        coin.trades >= 20 &&
        recentBuyCount >= 16 &&
        distinctBuyers >= 14 &&
        realSol >= 3 &&
        realSol <= 25 &&
        lift >= 1.5 &&
        lift <= 4 &&
        price >= coin.peakPrice * 0.8
      ) {
        swarmCandidates.push(mint);
      }
    }

    const tryBuy = (mint: string, wanted: bigint): void => {
      if (slots <= 0 || buysSent >= MAX_BUYS) return;
      if (orders.length >= state.hello.caps.max_orders_per_batch) return;
      let stake = wanted;
      const cap = state.maxBuyLamports(mint);
      if (cap < stake) stake = cap;
      if (stake < MIN_STAKE || free < stake + txFee) return;
      orders.push({ side: 'buy', mint, quote_lamports: stake, max_slippage_bps: BUY_SLIPPAGE_BPS });
      watch.get(mint)!.bought = true;
      buyPending.add(mint);
      buysSent += 1;
      free -= stake + txFee;
      slots -= 1;
    };
    for (const mint of lateCandidates) tryBuy(mint, LATE_STAKE);
    for (const mint of swarmCandidates) tryBuy(mint, SWARM_STAKE);

    // Pacing tickets: the guardrails need round trips on at least 20 coins, and a six-hour
    // final window may not offer 20 swarm/late coins. So the bot keeps a minimum pace of
    // about one tiny 0.012 SOL ticket per 1800 slots (roughly twelve minutes), up to 26,
    // on any young coin with a little real reserve that is not already dumping. The expected
    // cost of this insurance is a few hundredths of a SOL; missing the guardrail costs the
    // whole ranking.
    if (firstSlot < 0) firstSlot = batch.slot;
    const paceTarget = Math.min(26, Math.floor((batch.slot - firstSlot) / 1800));
    if (buysSent < paceTarget) {
      for (const mint of touched) {
        if (buysSent >= paceTarget) break;
        const coin = watch.get(mint);
        const curve = state.curves.get(mint);
        if (!coin || !curve || curve.complete) continue;
        if (coin.bought || open.has(mint) || buyPending.has(mint)) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        const price = curvePrice(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        if (price <= 0 || coin.firstPrice <= 0) continue;
        if (coin.trades >= 3 && realSol >= 1.2 && realSol <= 10 && price >= coin.peakPrice * 0.85 && price <= coin.firstPrice * 3) {
          tryBuy(mint, FILLER_STAKE);
        }
      }
    }

    return orders;
  },
});

