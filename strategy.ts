// Sustained-flow rider for the pump.fun bonding-curve replay (agent-fun/replay/v2).
//
// Thesis (from the dev window's data): almost every coin dies, and the 2-slot fill latency
// punishes every fast entry — a vertical spike is already over by the time a buy fills
// (median +18% slippage vs the trigger price). What survives the latency is slow, persistent
// buying on a coin that has already lived a while: two consecutive windows of positive net
// flow with many distinct buyers, a price grinding up rather than spiking, and a real SOL
// reserve large enough to size into. Those coins keep being bought after entry, so the
// position can be pyramided as the curve grows and ridden with a trailing stop; the
// losers are cut by a tight hard stop.
//
// Entry: a coin aged at least minAge slots whose net SOL flow is positive over both the
// recent window and the window before it, with enough distinct buyers, a modest price rise
// (not vertical), no creator sell, and no single wallet dominating the buys. Sizing: a
// modest first buy, added to in steps only while the price keeps stepping up and flow stays
// positive, up to a per-coin cap. Exits: hard stop, trailing stop once up, fade exit on
// reversing flow, exit when the creator sells, and a long time limit. Cash is never fully
// deployed: a floor is kept so sells can always pay their transaction fee.
//
// Deterministic by construction: no clock, no randomness, no I/O; iteration only over
// insertion-ordered maps fed by the batch stream.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  // --- sustained-flow entry ---
  /** Entry lookback in slots (each of the two windows). */
  window: number;
  /** Net buy SOL over the recent window, at least. */
  minNetSol: number;
  /** Net buy SOL over the window before it, at least. */
  minNetSol2: number;
  /** Buy trades in the recent window, at least. */
  minBuys: number;
  /** Distinct buying wallets in the recent window, at least. */
  minBuyers: number;
  /** Price now over price at the recent window's start, minus 1: lower bound. */
  minPriceUp: number;
  /** Same: upper bound (skip curves that already ran vertical). */
  maxPriceUp: number;
  /** Price now at least this share of the recent window's high. */
  nearHigh: number;
  /** Largest single wallet's share of the recent window's buy SOL, at most. */
  maxBuyerShare: number;
  /** Curve real SOL bounds at entry. */
  minRqSol: number;
  maxRqSol: number;
  /** Slots since CreateEvent before an entry is allowed / after which it is not. */
  minAge: number;
  maxAge: number;
  // --- sizing ---
  /** SOL to put into one position in total. */
  stakeSol: number;
  /** First buy of a position (SOL). */
  initialSol: number;
  /** Each add-on buy (SOL). */
  addSol: number;
  /** Add only once the price is this much above the last buy's decision price. */
  addStep: number;
  /** Add only while net SOL over the entry window is at least this. */
  addNetSol: number;
  /** Smallest buy worth sending. */
  minBuySol: number;
  /** Slippage on buys (bps); sells use sellSlipBps. */
  buySlipBps: number;
  /** Slippage on sells (bps): a sell whose fill would be worse than the decision price by
   * more than this is rejected and retried next batch (rejection costs nothing). */
  sellSlipBps: number;
  // --- exits ---
  /** Exit when close value falls this far under cost (fraction). */
  stopLoss: number;
  /** Trailing stop arms once value reached cost * (1 + trailArm). */
  trailArm: number;
  /** Exit when value falls this far under its peak (fraction). */
  trail: number;
  /** Exit when net SOL over `window` slots falls below -fadeNetSol. */
  fadeNetSol: number;
  /** Exit when the creator sells while held. */
  exitOnDevSell: boolean;
  /** Exit after holding this many slots (0 = off). */
  maxHold: number;
  /** Slots to wait after an exit before the same curve may be bought again. */
  cooldown: number;
  /** Most entries per curve over the run. */
  maxEntries: number;
  // --- portfolio ---
  /** Most positions open at once. */
  maxOpen: number;
  /** Most SOL at cost across all positions at once. */
  maxExposureSol: number;
  /** SOL of cash never deployed (keeps sells payable). */
  cashFloorSol: number;
}

export const DEFAULT_PARAMS: Params = {
  // Tuned on the dev window with split-half (coin-parity) validation; see STRATEGY.md.
  // Filters swept to "off" (minBuys 0, nearHigh 0, maxBuyerShare 1, price bounds wide,
  // reserve bounds wide, fade off, dev-sell exit off) because they did not help on either
  // half; adds are disabled by sizing (stake == initial) because pyramiding hurt.
  window: 100,
  minNetSol: 1,
  minNetSol2: 2,
  minBuys: 0,
  minBuyers: 5,
  minPriceUp: -1,
  maxPriceUp: 1e9,
  nearHigh: 0,
  maxBuyerShare: 1,
  minRqSol: 0,
  maxRqSol: 1e9,
  minAge: 100,
  maxAge: 1500,
  stakeSol: 0.05,
  initialSol: 0.05,
  addSol: 0.05,
  addStep: 0.03,
  addNetSol: 0,
  minBuySol: 0.01,
  buySlipBps: 10_000,
  sellSlipBps: 10_000,
  stopLoss: 0.1,
  trailArm: 0.1,
  trail: 0.08,
  fadeNetSol: 1e9,
  exitOnDevSell: false,
  maxHold: 500,
  cooldown: 100,
  maxEntries: 1,
  maxOpen: 5,
  maxExposureSol: 3,
  cashFloorSol: 0.05,
};

const LAMPORTS = 1e9;
const CURVE_FEE = 0.0125;

interface Trade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  creator: string | null;
  trades: Trade[];
  entries: number;
  lastExit: number;
  devSold: boolean;
}

interface Held {
  opened: number;
  peakValue: number;
  invested: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  const keep = 2 * p.window + 5;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, creator: null, trades: [], entries: 0, lastExit: -1e12, devSold: false };
      tapes.set(mint, t);
    }
    return t;
  };

  /** Net recorded SOL (buys minus sells) over the last `w` slots. */
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  /** Net SOL over the window ending `ago` slots ago (length `w`). */
  const flowAgo = (t: Tape, now: number, ago: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot > now - ago) continue;
      if (tr.slot <= now - ago - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  const entrySignal = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null) return false;
    const age = now - t.created;
    if (age < p.minAge || age > p.maxAge) return false;
    if (t.devSold) return false;
    // Sustained flow: positive net over both the recent window and the one before it.
    if (flow(t, now, p.window) < p.minNetSol) return false;
    if (flowAgo(t, now, p.window, p.window) < p.minNetSol2) return false;
    // Recent-window tape stats.
    const from = now - p.window;
    let buySol = 0;
    let buys = 0;
    let startPrice = -1;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) {
        startPrice = tr.price;
        continue;
      }
      if (startPrice < 0) startPrice = tr.price;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      }
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (startPrice <= 0) return false;
    const up = last / startPrice - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.event === 'CreateEvent') {
          const t = tapeOf(e.mint);
          t.created = e.slot;
          t.creator = e.creator;
        } else if (e.event === 'TradeEvent') {
          const t = tapeOf(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({
            slot: e.slot,
            buy: e.is_buy,
            sol,
            user: e.user,
            price: Number(e.virtual_quote_reserves) / Number(e.virtual_token_reserves),
          });
          if (!e.is_buy && t.creator !== null && e.user === t.creator) t.devSold = true;
          traded.add(e.mint);
        }
      }
      for (const mint of traded) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - keep) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }
      const marks = new Map(batch.marks.map((m) => [m.mint, m] as const));
      const pendingByMint = new Map<Pubkey, number>();
      for (const po of state.pending.values()) pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // Exits first.
      for (const [mint, h] of held) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) {
            held.delete(mint);
            const t = tapeOf(mint);
            if (h.filled) t.lastExit = now;
            else t.entries--;
          }
          continue;
        }
        h.filled = true;
        if (curve === undefined || curve.complete) continue;
        const mk = marks.get(mint);
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(curve.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(curve.virtual_token_reserves);
        const tokens = Number(pos.token_amount);
        const value = ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        let exit = h.exiting;
        const t = tapeOf(mint);
        if (!exit && value < cost * (1 - p.stopLoss)) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm) && value < h.peakValue * (1 - p.trail)) exit = true;
        if (!exit && flow(t, now, p.window) < -p.fadeNetSol) exit = true;
        if (!exit && p.exitOnDevSell && t.devSold) exit = true;
        if (!exit && p.maxHold > 0 && now - h.opened > p.maxHold) exit = true;
        if (!exit) continue;
        h.exiting = true;
        if (pendingByMint.has(mint)) {
          let sellPending = false;
          for (const po of state.pending.values()) if (po.order.mint === mint && po.order.side === 'sell') sellPending = true;
          if (sellPending) continue;
        }
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: p.sellSlipBps });
      }

      // Entries and adds.
      let free = Number(state.freeCashLamports()) / LAMPORTS - p.cashFloorSol;
      let slotsLeft = p.maxOpen - state.committedPositionCount();
      let exposure = 0;
      for (const [mint, h] of held) exposure += Math.max(h.invested, Number(state.positions.get(mint)?.cost_lamports ?? 0n) / LAMPORTS);
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!entrySignal(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.stakeSol);
        } else {
          // Pyramid into strength only: price stepped up from the last add, flow still positive.
          if (h.exiting || !h.filled || h.invested >= p.stakeSol - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          want = Math.min(p.addSol, p.stakeSol - h.invested);
        }
        const capSol = Math.floor(Number(state.maxBuyLamports(mint))) / LAMPORTS;
        let amount = Math.min(capSol, want, p.maxExposureSol - exposure);
        if (amount > free - tx) amount = free - tx;
        if (amount < p.minBuySol) continue;
        const lamports = BigInt(Math.floor(amount * LAMPORTS));
        orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: p.buySlipBps });
        free -= amount + tx;
        exposure += amount;
        if (h === undefined) {
          held.set(mint, { opened: now, peakValue: 0, invested: amount, exiting: false, filled: false, lastAddPrice: price, lastValue: 0 });
          t.entries++;
          slotsLeft--;
        } else {
          h.invested += amount;
          h.lastAddPrice = price;
        }
      }
      return orders;
    },
  };
}
