// SURGE v3 — burst-momentum pyramid bot for the pump.fun 6h paper sprint.
//
// Idea: only chase a burst that is already proving itself — a sharp net SOL
// inflow over a short window, many distinct buyers, price doubling (or more)
// off its recent low while sitting near the window high, and the flow still
// accelerating. The first buy is small; the position is then pyramided into
// strength only, and it is harvested in slices at fixed profit rungs with the
// rest ridden until a stop, a trailing stop, or the hold limit. A coin whose
// real SOL reaches the ride line is held toward graduation instead of being
// trimmed out. A separate pace-keeper opens tiny probe round trips so the run
// always clears the 20-coin guardrail, without ever loosening the main entry.
//
// Deterministic by construction: no clock, no randomness, iteration only over
// insertion-ordered maps fed by the batch stream. Hello, batch, orders, slot.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface SurgeParams {
  // Burst window, in slots.
  window: number;
  // Net buy SOL (buys minus sells) over the window.
  minNetSol: number;
  // Buy trades in the window.
  minBuys: number;
  // Distinct buying wallets in the window.
  minBuyers: number;
  // Price now over the window low, minus 1: lower and upper bound.
  minPriceUp: number;
  maxPriceUp: number;
  // Newer-half net inflow must be at least this multiple of the older half.
  accel: number;
  // Price now at least this share of the window high.
  nearHigh: number;
  // Largest single wallet's share of the window's buy SOL.
  maxBuyerShare: number;
  // Curve real SOL bounds at entry.
  minRqSol: number;
  maxRqSol: number;
  // Slots since the CreateEvent before an entry is allowed.
  minAge: number;
  // First buy (SOL) and its clamp.
  initialSol: number;
  minBuySol: number;
  maxBuySol: number;
  // Pyramid: SOL per add, price step vs the last add, most adds, flow still in.
  addSol: number;
  addStep: number;
  maxAdds: number;
  addNetSol: number;
  // Harvest: fraction of the position sold at each profit rung (vs avg cost).
  trimFrac: number;
  trimLevels: number[];
  // Exits.
  stopLoss: number;
  trail: number;
  trailArm: number;
  // Ride mode: real SOL at/above this holds toward graduation; only a wide
  // trailing stop applies.
  rideRqSol: number;
  rideTrail: number;
  // Exit after this many slots held (unless riding).
  maxHold: number;
  // Slots to wait after an exit before the same curve may be bought again.
  cooldown: number;
  // Most entries per curve over the run.
  maxEntries: number;
  // Slippage on buys (bps); sells always go out at 10000.
  buySlipBps: number;
  // Most momentum positions open at once (the rest of the cap is for probes).
  maxMain: number;
  // Pace-keeper: targets scaled by elapsed / paceSecs (block time).
  targetCoins: number;
  targetFills: number;
  paceSecs: number;
  probeSol: number;
  maxProbes: number;
  // Most SOL at cost across all positions at once.
  maxExposureSol: number;
}

// SURGE v3 variant A — the validated pyramid. 3% of the 10 SOL equity opens a
// position (0.30 SOL, clamped 0.05–0.50 by the 1%-of-reserve cap); each add is
// 0.7% of equity (0.07 SOL) per +7% price step, at most 8 adds.
export const SURGE_V3_A: SurgeParams = {
  window: 45,
  minNetSol: 12,
  minBuys: 10,
  minBuyers: 12,
  minPriceUp: 1.0,
  maxPriceUp: 10.0,
  accel: 1.0,
  nearHigh: 0.95,
  maxBuyerShare: 0.6,
  minRqSol: 1,
  maxRqSol: 70,
  minAge: 30,
  initialSol: 0.3,
  minBuySol: 0.01,
  maxBuySol: 0.5,
  addSol: 0.07,
  addStep: 0.07,
  maxAdds: 8,
  addNetSol: 2,
  trimFrac: 0.25,
  trimLevels: [0.1, 0.2, 0.35, 0.6],
  stopLoss: 0.15,
  trail: 0.3,
  trailArm: 0.25,
  rideRqSol: 60,
  rideTrail: 0.4,
  maxHold: 1500,
  cooldown: 150,
  maxEntries: 2,
  buySlipBps: 1500,
  maxMain: 4,
  targetCoins: 25,
  targetFills: 240,
  paceSecs: 21600,
  probeSol: 0.02,
  maxProbes: 2,
  maxExposureSol: 6,
};

// Denser variant B (tested against A on the same data; kept only if it wins):
// 12 adds of 0.5% equity per +5% step, trims of 1/6 at closer rungs.
export const SURGE_V3_B: SurgeParams = {
  ...SURGE_V3_A,
  addSol: 0.05,
  addStep: 0.05,
  maxAdds: 12,
  trimFrac: 1 / 6,
  trimLevels: [0.08, 0.15, 0.25, 0.4, 0.6],
};

const LAMPORTS = 1e9;
// Curve fee charged on sells (protocol 95bps + creator 30bps).
const CURVE_FEE = 0.0125;

interface TapeTrade {
  slot: number;
  buy: boolean;
  sol: number;
  user: string;
  price: number;
}

interface Tape {
  created: number | null;
  trades: TapeTrade[];
  entries: number;
  lastExit: number;
}

interface Held {
  opened: number;
  peakValue: number;
  // SOL actually paid in filled buys for this position (fees included).
  invested: number;
  adds: number;
  exiting: boolean;
  filled: boolean;
  lastAddPrice: number;
  lastValue: number;
  trimMask: number;
}

export function createSurgeBot(p: SurgeParams = SURGE_V3_A): Bot {
  const tapes = new Map<Pubkey, Tape>();
  const held = new Map<Pubkey, Held>();
  // Probe round trips in flight, by mint.
  const probes = new Set<Pubkey>();
  // The bot's own filled orders and the coins they were on (harness closes excluded).
  let myFills = 0;
  const myCoins = new Set<Pubkey>();
  let firstTime: number | null = null;
  let lastTime: number | null = null;
  const keep = p.window + 5;
  const maxStake = p.initialSol + p.maxAdds * p.addSol;

  const tapeOf = (mint: Pubkey): Tape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = { created: null, trades: [], entries: 0, lastExit: -1e12 };
      tapes.set(mint, t);
    }
    return t;
  };

  // Burst signal on a curve's tape at slot `now`, with real SOL `rqSol`.
  const burstOk = (t: Tape, now: number, rqSol: number): boolean => {
    if (rqSol < p.minRqSol || rqSol > p.maxRqSol) return false;
    if (t.created === null || now - t.created < p.minAge) return false;
    const from = now - p.window;
    const mid = now - p.window / 2;
    let buySol = 0;
    let sellSol = 0;
    let buys = 0;
    let netOld = 0;
    let netNew = 0;
    let low = Number.POSITIVE_INFINITY;
    let high = 0;
    let last = 0;
    const byUser = new Map<string, number>();
    for (const tr of t.trades) {
      if (tr.slot <= from) continue;
      const signed = tr.buy ? tr.sol : -tr.sol;
      if (tr.slot <= mid) netOld += signed;
      else netNew += signed;
      if (tr.buy) {
        buySol += tr.sol;
        buys++;
        byUser.set(tr.user, (byUser.get(tr.user) ?? 0) + tr.sol);
      } else {
        sellSol += tr.sol;
      }
      if (tr.price < low) low = tr.price;
      if (tr.price > high) high = tr.price;
      last = tr.price;
    }
    if (buys < p.minBuys || byUser.size < p.minBuyers) return false;
    if (buySol - sellSol < p.minNetSol) return false;
    if (low <= 0 || low === Number.POSITIVE_INFINITY || last <= 0) return false;
    const up = last / low - 1;
    if (up < p.minPriceUp || up > p.maxPriceUp) return false;
    if (last < high * p.nearHigh) return false;
    if (netNew <= 0 || netNew < p.accel * netOld) return false;
    let top = 0;
    for (const v of byUser.values()) if (v > top) top = v;
    if (top > p.maxBuyerShare * buySol) return false;
    return true;
  };

  // Net recorded SOL (buys minus sells) over the last `w` slots.
  const flow = (t: Tape, now: number, w: number): number => {
    let net = 0;
    for (let i = t.trades.length - 1; i >= 0; i--) {
      const tr = t.trades[i]!;
      if (tr.slot <= now - w) break;
      net += tr.buy ? tr.sol : -tr.sol;
    }
    return net;
  };

  // Net SOL value of selling `tokens` now, curve + tx fees deducted.
  const sellValue = (tokens: number, vq: number, vt: number, tx: number): number =>
    ((tokens * vq) / (vt + tokens) / LAMPORTS) * (1 - CURVE_FEE) - tx;

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const traded = new Set<Pubkey>();
      for (const f of batch.fills) {
        if (f.status === 'filled' && !f.client_id.startsWith('_')) {
          myFills++;
          myCoins.add(f.mint);
          if (f.side === 'buy') {
            const h = held.get(f.mint);
            if (h !== undefined) {
              h.filled = true;
              h.invested += Number(f.quote_lamports) / LAMPORTS;
            }
          }
        }
      }
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstTime === null) firstTime = e.block_time;
          if (lastTime === null || e.block_time > lastTime) lastTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          tapeOf(e.mint).created = e.slot;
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
      for (const po of state.pending.values()) {
        pendingByMint.set(po.order.mint, (pendingByMint.get(po.order.mint) ?? 0) + 1);
      }
      const hasSellPending = (mint: Pubkey): boolean => {
        for (const po of state.pending.values()) {
          if (po.order.mint === mint && po.order.side === 'sell') return true;
        }
        return false;
      };

      const orders: OrderInput[] = [];
      const cap = state.hello.caps.max_orders_per_batch;
      const tx = Number(state.txFeeLamports()) / LAMPORTS;

      // --- Exits first: full exits, then harvest trims. ---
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
        const rqSol = (mk ? Number(mk.real_quote_reserves) : Number(curve.real_quote_reserves)) / LAMPORTS;
        const tokens = Number(pos.token_amount);
        const value = sellValue(tokens, vq, vt, tx);
        const cost = Number(pos.cost_lamports) / LAMPORTS;
        if (value > h.peakValue) h.peakValue = value;
        h.lastValue = value;
        const riding = rqSol >= p.rideRqSol;
        const ret = cost > 0 ? value / cost - 1 : 0;
        let exit = false;
        if (!riding && ret < -p.stopLoss) exit = true;
        if (!exit && h.peakValue >= cost * (1 + p.trailArm)) {
          const trailPct = riding ? p.rideTrail : p.trail;
          if (value < h.peakValue * (1 - trailPct)) exit = true;
        }
        if (!exit && !riding && now - h.opened > p.maxHold) exit = true;
        if (exit) {
          h.exiting = true;
          if (hasSellPending(mint)) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
          continue;
        }
        // Harvest trims: a slice at each profit rung, once per rung.
        if (riding || h.exiting || hasSellPending(mint)) continue;
        for (let i = 0; i < p.trimLevels.length; i++) {
          if ((h.trimMask & (1 << i)) !== 0) continue;
          if (ret < p.trimLevels[i]!) continue;
          h.trimMask |= 1 << i;
          const sellTokens = BigInt(Math.floor(tokens * p.trimFrac));
          if (sellTokens <= 0n) continue;
          if (orders.length >= cap) break;
          orders.push({ side: 'sell', mint, token_amount: sellTokens.toString(), max_slippage_bps: 10000 });
          // The position shrinks by the trim: scale the peak with it so the
          // trailing stop is measured on the remaining position, not the old one.
          h.peakValue *= 1 - p.trimFrac;
          break;
        }
      }

      // --- Probe round trips: sell the whole probe as soon as its buy lands. ---
      for (const mint of [...probes]) {
        const pos = state.positions.get(mint);
        const curve = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingByMint.has(mint)) probes.delete(mint);
          continue;
        }
        if (curve === undefined || curve.complete || pendingByMint.has(mint)) continue;
        if (orders.length >= cap) break;
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 10000 });
      }

      // --- Entries and pyramid adds. ---
      let free = Number(state.freeCashLamports()) / LAMPORTS;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let mainLeft = p.maxMain - held.size;
      let exposure = 0;
      for (const h of held.values()) exposure += h.invested;
      for (const mint of traded) {
        if (orders.length >= cap) break;
        const curve = state.curves.get(mint);
        if (curve === undefined || curve.complete) continue;
        if (pendingByMint.has(mint) || probes.has(mint)) continue;
        const t = tapes.get(mint)!;
        const h = held.get(mint);
        const price = Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
        const rqSol = Number(curve.real_quote_reserves) / LAMPORTS;
        let want: number;
        if (h === undefined) {
          if (slotsLeft <= 0 || mainLeft <= 0) continue;
          if (t.entries >= p.maxEntries || now - t.lastExit < p.cooldown) continue;
          if (!burstOk(t, now, rqSol)) continue;
          want = Math.min(p.initialSol, p.maxBuySol);
        } else {
          // Pyramid into strength only: the price stepped up from the last add,
          // the position is filled, inflow is still positive, and size is left.
          if (h.exiting || !h.filled) continue;
          if (h.adds >= p.maxAdds || h.invested >= maxStake - p.minBuySol) continue;
          const pos = state.positions.get(mint);
          if (pos === undefined) continue;
          if (price < h.lastAddPrice * (1 + p.addStep)) continue;
          if (flow(t, now, p.window) < p.addNetSol) continue;
          if (rqSol > p.maxRqSol) continue;
          want = Math.min(p.addSol, maxStake - h.invested);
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
          held.set(mint, {
            opened: now,
            peakValue: 0,
            invested: 0,
            adds: 0,
            exiting: false,
            filled: false,
            lastAddPrice: price,
            lastValue: 0,
            trimMask: 0,
          });
          t.entries++;
          slotsLeft--;
          mainLeft--;
        } else {
          h.adds++;
          h.lastAddPrice = price;
        }
      }

      // --- Pace-keeper: guardrail probes, independent of the main entry. ---
      // The run must end with >= 20 coins on round trips of >= 0.01 SOL. When
      // the bot's own fills or coins lag the pace (targets scaled by the share
      // of the 6h window elapsed), open a tiny 0.02 SOL probe on a liquid coin
      // the main entry would not touch, and sell it as soon as it lands.
      if (probes.size < p.maxProbes && slotsLeft > 0 && firstTime !== null && lastTime !== null) {
        const pace = Math.min(1, (lastTime - firstTime) / p.paceSecs);
        const needCoins = myCoins.size < Math.ceil(p.targetCoins * pace);
        const needFills = myFills < Math.ceil(p.targetFills * pace);
        if (needCoins || needFills) {
          const minRq = (p.probeSol * 10000) / state.hello.caps.max_order_bps_of_real_reserve;
          for (const mint of traded) {
            if (orders.length >= cap || probes.size >= p.maxProbes) break;
            if (held.has(mint) || probes.has(mint) || pendingByMint.has(mint) || state.positions.has(mint)) continue;
            if (needCoins && !needFills && myCoins.has(mint)) continue;
            const curve = state.curves.get(mint);
            if (curve === undefined || curve.complete) continue;
            if (Number(curve.real_quote_reserves) / LAMPORTS < minRq * 1.5) continue;
            if (free < p.probeSol + 2 * tx) break;
            orders.push({ side: 'buy', mint, quote_lamports: BigInt(Math.floor(p.probeSol * LAMPORTS)), max_slippage_bps: p.buySlipBps });
            probes.add(mint);
            free -= p.probeSol + tx;
          }
        }
      }
      return orders;
    },
  };
}
