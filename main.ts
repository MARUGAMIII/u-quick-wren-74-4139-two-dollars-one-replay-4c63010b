// Organic-traction momentum bot for the pump.fun replay (agent-fun/replay/v2).
//
// Idea, from studying the dev window: most coins that complete do so in one
// bundled slot and are unreachable; the reachable winners are coins that gather
// many distinct buyers quickly while their real reserve is still small. So the
// bot only enters young coins (age <= 3000 slots, real reserve 2..15 SOL) whose
// creator has not launched before in the window, that already have >= 24
// distinct buyers, sell volume below 90% of buy volume, and positive net flow
// over the last 300 slots. It buys the per-batch cap (1% of real reserve) and
// pyramids every >= 5 slots up to 0.9 SOL per coin, but only while the position
// is not down more than 3% (never average into a falling coin). Exits are
// mechanical: +35% take profit, -15% stop, 15% trailing drop from the peak
// price, sell-flow flip, or a 750-slot stall with no profit. No re-entry into a
// coin once traded. If the window turns out sparse, the buyer/creator filters
// relax late so the 20-coin guardrail can still be met.

import { runBot, type BotState, type Batch, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;
const FLOW_WIN = 300;          // slots of flow history for entry/exit signals
const REAL_LO = 2;             // SOL of real reserve: entry band
const REAL_HI = 15;
const PYR_REAL_HI = 60;        // pyramid adds allowed while reserve below this
const MAX_AGE = 3000;          // slots since creation for a fresh entry
const MIN_BUYERS = 24;         // distinct cumulative buyers required
const MAX_SELL_RATIO = 0.9;    // cumulative sell volume / buy volume
const MIN_NET_FLOW = 0.3;      // SOL net buy flow in FLOW_WIN
const MIN_IMB = 0.2;           // net / gross buy flow in FLOW_WIN
const MIN_BUY = 0.015;         // SOL; also clears the 0.01 round-trip guardrail
const MAX_BUY = 0.7;           // SOL per single order
const POS_BUDGET = 0.9;        // SOL total spent per coin
const PYR_GAP = 5;             // slots between adds
const PYR_MIN_GAIN = -0.03;    // add only while position gain above this
const TRAIL = 0.15;            // trailing exit drop from peak price
const TAKE_PROFIT = 0.35;
const STOP_LOSS = 0.15;
const STALL_AGE = 750;         // exit if held this long with no profit
const MAX_HOLD = 6000;
const CASH_RESERVE = 0.5;      // SOL kept unspent
const EQUITY_FLOOR = 5.5;      // SOL; stop entering below this (drawdown guard)
const SLIPPAGE_BPS = 5000;

interface TradeRec { slot: number; isBuy: boolean; sol: number; user: string }
interface CoinInfo {
  created: number | null;
  firstCreator: boolean;
  buyers: Set<string>;
  buyVol: number;
  sellVol: number;
  trades: TradeRec[];
}
interface PosMeta { entrySlot: number; peakPrice: number; spent: number; lastBuySlot: number }

const coins = new Map<string, CoinInfo>();
const creatorsSeen = new Set<string>();
const posMeta = new Map<string, PosMeta>();
const tradedCoins = new Set<string>();
let firstSlot: number | null = null;

function coinInfo(mint: string): CoinInfo {
  let c = coins.get(mint);
  if (!c) {
    c = { created: null, firstCreator: false, buyers: new Set(), buyVol: 0, sellVol: 0, trades: [] };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: string): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

// SOL value of selling `tokens` into the curve now, after the ~1.25% curve fee.
function sellValueSol(state: BotState, mint: string, tokens: bigint): number {
  const curve = state.curves.get(mint);
  if (!curve) return 0;
  const vq = Number(curve.virtual_quote_reserves) / SOL;
  const vt = Number(curve.virtual_token_reserves);
  const t = Number(tokens);
  if (vt + t <= 0) return 0;
  return (vq * t) / (vt + t) * 0.9875;
}

function flow(c: CoinInfo, slot: number): { buy: number; sell: number; recentBuyers: number } {
  let buy = 0, sell = 0;
  const buyers = new Set<string>();
  for (const t of c.trades) {
    if (t.slot <= slot - FLOW_WIN) continue;
    if (t.isBuy) { buy += t.sol; buyers.add(t.user); } else sell += t.sol;
  }
  return { buy, sell, recentBuyers: buyers.size };
}

function onBatch(state: BotState, batch: Batch): OrderInput[] {
  const slot = batch.slot;
  if (firstSlot === null) firstSlot = slot;
  const elapsed = slot - firstSlot;

  // Fold this batch's events into our per-coin bookkeeping.
  const touched = new Set<string>();
  for (const e of batch.events) {
    touched.add(e.mint);
    const c = coinInfo(e.mint);
    if (e.event === 'CreateEvent') {
      c.created = e.slot;
      c.firstCreator = !creatorsSeen.has(e.creator);
      creatorsSeen.add(e.creator);
    } else if (e.event === 'TradeEvent') {
      const sol = Number(BigInt(e.sol_amount)) / SOL;
      c.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });
      while (c.trades.length && c.trades[0].slot <= slot - FLOW_WIN - 50) c.trades.shift();
      if (e.is_buy) { c.buyers.add(e.user); c.buyVol += sol; } else c.sellVol += sol;
    }
  }
  // Fold fills into position metadata.
  for (const f of batch.fills) {
    if (f.status !== 'filled') continue;
    if (f.side === 'buy') {
      tradedCoins.add(f.mint);
      const spent = Number(BigInt(f.quote_lamports)) / SOL;
      const meta = posMeta.get(f.mint);
      if (meta) { meta.spent += spent; meta.lastBuySlot = slot; }
      else posMeta.set(f.mint, { entrySlot: slot, peakPrice: priceOf(state, f.mint), spent, lastBuySlot: slot });
    } else if (!state.positions.has(f.mint)) {
      posMeta.delete(f.mint);
    }
  }

  const orders: OrderInput[] = [];
  const pendingSell = new Set<string>();
  const pendingBuy = new Set<string>();
  for (const p of state.pending.values()) {
    if (p.order.side === 'sell') pendingSell.add(p.order.mint);
    else pendingBuy.add(p.order.mint);
  }

  // Exits first: they free position slots and cash for entries.
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += sellValueSol(state, mint, holding.token_amount);
    let meta = posMeta.get(mint);
    if (!meta) {
      // A position we somehow hold without metadata still gets mechanical
      // exits: treat now as its entry and its spent as the reported cost.
      meta = {
        entrySlot: slot,
        peakPrice: priceOf(state, mint),
        spent: Number(holding.cost_lamports) / SOL,
        lastBuySlot: slot,
      };
      posMeta.set(mint, meta);
      tradedCoins.add(mint);
    }
    const price = priceOf(state, mint);
    if (price > meta.peakPrice) meta.peakPrice = price;
    if (pendingSell.has(mint)) continue;
    const age = slot - meta.entrySlot;
    const cost = Number(holding.cost_lamports) / SOL;
    const gain = cost > 0 ? sellValueSol(state, mint, holding.token_amount) / cost - 1 : 0;
    const drop = meta.peakPrice > 0 ? 1 - price / meta.peakPrice : 0;
    const c = coins.get(mint);
    const f = c ? flow(c, slot) : { buy: 0, sell: 0, recentBuyers: 0 };
    const exit =
      gain >= TAKE_PROFIT ||
      gain <= -STOP_LOSS ||
      drop >= TRAIL ||
      age >= MAX_HOLD ||
      (age >= STALL_AGE && gain < 0) ||
      (f.sell > f.buy && f.sell > 0.5);
    if (exit) {
      orders.push({ side: 'sell', mint, token_amount: holding.token_amount, max_slippage_bps: SLIPPAGE_BPS });
      pendingSell.add(mint);
    }
  }

  // Entries and pyramid adds, best traction first.
  const sparse = elapsed > 40000 && tradedCoins.size < 20;
  const verySparse = elapsed > 80000 && tradedCoins.size < 20;
  const minBuyers = verySparse ? 10 : sparse ? 16 : MIN_BUYERS;
  let committed = state.committedPositionCount();
  let freeCash = Number(state.freeCashLamports()) / SOL;
  const maxOrders = state.hello.caps.max_orders_per_batch;
  const maxPositions = state.hello.caps.max_open_positions;

  const candidates: { score: number; mint: string }[] = [];
  for (const mint of touched) {
    const curve = state.curves.get(mint);
    const c = coins.get(mint);
    if (!curve || !c || curve.complete || c.created === null) continue;
    const real = Number(curve.real_quote_reserves) / SOL;
    const held = state.positions.has(mint);
    if (real < REAL_LO || real > (held ? PYR_REAL_HI : REAL_HI)) continue;
    if (!held) {
      if (slot - c.created > MAX_AGE) continue;
      if (!sparse && !c.firstCreator) continue;
      if (c.buyers.size < minBuyers) continue;
      if (c.sellVol > MAX_SELL_RATIO * Math.max(c.buyVol, 1e-9)) continue;
      if (tradedCoins.has(mint)) continue;
    }
    const f = flow(c, slot);
    const net = f.buy - f.sell;
    if (net < MIN_NET_FLOW || f.buy <= 0 || net / f.buy < MIN_IMB) continue;
    if (f.recentBuyers < 2) continue;
    const age = Math.max(1, slot - c.created);
    candidates.push({ score: c.buyers.size / Math.max(1, age / 150) + net, mint });
  }
  // Deterministic order: score first, mint as tie-break, so the two graded
  // executions always place identical orders.
  candidates.sort((a, b) => (b.score - a.score) || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

  for (const { mint } of candidates) {
    if (orders.length >= maxOrders) break;
    if (pendingBuy.has(mint) || pendingSell.has(mint)) continue;
    if (equity < EQUITY_FLOOR) break;
    const capSol = Number(state.maxBuyLamports(mint)) / SOL;
    let amount = Math.min(capSol, MAX_BUY);
    if (amount < MIN_BUY) continue;
    const holding = state.positions.get(mint);
    if (holding) {
      const meta = posMeta.get(mint);
      if (!meta || slot - meta.lastBuySlot < PYR_GAP || meta.spent >= POS_BUDGET) continue;
      const cost = Number(holding.cost_lamports) / SOL;
      const gain = cost > 0 ? sellValueSol(state, mint, holding.token_amount) / cost - 1 : 0;
      if (gain < PYR_MIN_GAIN) continue;
      amount = Math.min(amount, POS_BUDGET - meta.spent);
      if (amount < MIN_BUY * 0.5) continue;
    } else {
      if (committed >= maxPositions) continue;
    }
    if (freeCash - amount < CASH_RESERVE) continue;
    orders.push({
      side: 'buy',
      mint,
      quote_lamports: BigInt(Math.floor(amount * SOL)),
      max_slippage_bps: SLIPPAGE_BPS,
    });
    pendingBuy.add(mint);
    freeCash -= amount;
    if (!holding) committed += 1;
  }
  return orders;
}

await runBot({ onBatch });
