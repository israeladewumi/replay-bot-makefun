// Four-lane strategy for the pump.fun replay (agent-fun/replay/v2).
//
// The dev window taught a clear lesson: generic momentum entries lose, because
// by the time buy flow is visible in a batch the move is mostly over and the
// 2-slot latency fills into the rollover. What does pay is narrower:
//
//   Lane A (completion): coins whose real reserve has already reached the
//   upper part of the curve keep drifting toward completion for the next few
//   hundred slots, provided no single wallet holds enough of the supply to
//   dump the coin on its own (the whale-overhang filter).
//   Lane B (strong coins): high-reserve coins with heavy recent two-way
//   volume and low overhang show the same drift, weaker.
//   Lane C (filler): broad, high-multiple coins taken in small size; near
//   break-even per trade, they keep the round-trip count healthy.
//   Lane D (breadth): the same idea one rung lower and smaller still, so a
//   quiet six-hour window still clears the twenty-round-trip guardrail.
//   A held position graduates to a higher lane's stake and horizon when its
//   coin reaches that lane's conditions, which concentrates size into the
//   coins that keep proving themselves.
//
// Exits are mostly time-based: price stops gap through on this curve (a stop
// decided on one batch fills two slots later, after the dump), while a fixed
// holding horizon captures the completion drift and lets the harness close
// the position itself if the curve completes. A deep disaster stop and a
// profit lock sit behind the time exit. Buys use tight slippage so an order
// that would fill after a vertical move in the latency window is refused and
// retried on the next batch instead of chasing the top.
//
// Positions are assembled over several batches: the hello caps limit one
// reply to 1% of a mint's real reserve, so the bot adds a slice per batch
// while the reserve holds up, up to a per-lane stake target. Orders are
// decided from the batch stream only; nothing reads the clock or randomness.

import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface Params {
  /** Lane A: minimum real reserve (SOL) and minimum age in slots. */
  laneAMinRq: number;
  laneAMinAge: number;
  laneAStake: number;
  laneAHold: number;
  /** Lane B: reserve, recent-volume and stake settings. */
  laneBMinRq: number;
  laneBMinVol50: number;
  laneBStake: number;
  laneBHold: number;
  /** Lane C: reserve, price-multiple, breadth and stake settings. */
  laneCMinRq: number;
  laneCMinPm: number;
  laneCMinUsers: number;
  laneCMinVol50: number;
  laneCStake: number;
  laneCHold: number;
  /** Lane D: small-stake breadth lane that keeps the round-trip count up. */
  laneDMinRq: number;
  laneDMinPm: number;
  laneDMinUsers: number;
  laneDMinVol50: number;
  laneDStake: number;
  laneDHold: number;
  /** Entries require net flow over the last 50 slots at or above this (SOL). */
  minNet50: number;
  /** Whale overhang: largest single wallet's net tokens / tokens sold by the curve. */
  maxOverhang: number;
  /** Entry is refused when price is further than this below its peak. */
  maxDdPeak: number;
  /** Disaster stop: sell when net proceeds fall below this multiple of cost. */
  disasterMult: number;
  /** Profit lock: sell this fraction when the mark multiple reaches profitMult. */
  profitMult: number;
  profitFrac: number;
  /** Sell when the creator dumps at least this many SOL in one trade. */
  creatorDumpSol: number;
  /** Sell when the mint prints no trade for this many slots. */
  staleSlots: number;
  /** Slots between an exit and a possible re-entry on the same mint. */
  cooldownSlots: number;
  maxEntriesPerMint: number;
  /** Pyramid adds stop after this many slots from the first fill. */
  pyramidWindowSlots: number;
  /** Equity guards (SOL) and the total-exposure cap as a share of equity. */
  softEquitySol: number;
  hardEquitySol: number;
  exposureCapFrac: number;
  /** Whether a held position graduates to a higher lane's stake and horizon. */
  laneUpgrade: boolean;
  /** Shorter re-entry cooldown after a lane-D exit. */
  laneDCooldownSlots: number;
  buySlippageBps: number;
  exitSlippageBps: number;
  profitSlippageBps: number;
}

export const DEFAULT_PARAMS: Params = {
  laneAMinRq: 50,
  laneAMinAge: 15,
  laneAStake: 2.4,
  laneAHold: 220,
  laneBMinRq: 30,
  laneBMinVol50: 30,
  laneBStake: 2.4,
  laneBHold: 260,
  laneCMinRq: 22,
  laneCMinPm: 2.8,
  laneCMinUsers: 55,
  laneCMinVol50: 20,
  laneCStake: 0.2,
  laneCHold: 100,
  laneDMinRq: 13,
  laneDMinPm: 2.2,
  laneDMinUsers: 30,
  laneDMinVol50: 15,
  laneDStake: 0.08,
  laneDHold: 110,
  minNet50: -1,
  maxOverhang: 0.23,
  maxDdPeak: 0.35,
  disasterMult: 0.72,
  profitMult: 2.5,
  profitFrac: 0.6,
  creatorDumpSol: 3.5,
  staleSlots: 120,
  cooldownSlots: 120,
  maxEntriesPerMint: 3,
  pyramidWindowSlots: 250,
  softEquitySol: 8.0,
  hardEquitySol: 5.2,
  exposureCapFrac: 0.45,
  laneUpgrade: true,
  laneDCooldownSlots: 40,
  buySlippageBps: 1000,
  exitSlippageBps: 6000,
  profitSlippageBps: 2000,
};

const SOL = 1e9;
const FEE_FRAC = 0.0125;

interface TradeRec {
  slot: number;
  isBuy: boolean;
  quoteSol: number;
}

interface MintInfo {
  createdSlot: number;
  creator: string;
  launchPrice: number;
  peakPrice: number;
  lastTradeSlot: number;
  initialRealTokens: number;
  recent: TradeRec[];
  users: Set<string>;
  netTokensByUser: Map<string, number>;
  /** Our own fills' imprint on the curve, used to size sells the harness accepts. */
  offsetQuoteSol: number;
  offsetTokens: number;
  creatorDumped: boolean;
  entries: number;
  lastExitSlot: number;
  lastLane: number;
  // position state
  lane: number; // 0 none, 1 A, 2 B, 3 C, 4 D
  entrySlot: number;
  entryRq: number;
  stakeTarget: number;
  holdSlots: number;
  profitTaken: boolean;
  exiting: boolean;
}

function priceOf(vq: bigint, vt: bigint): number {
  if (vt <= 0n) return 0;
  return Number(vq) / Number(vt);
}

export function createStrategy(p: Params = DEFAULT_PARAMS): Bot {
  const infos = new Map<Pubkey, MintInfo>();

  function infoFor(mint: Pubkey, slot: number): MintInfo {
    let info = infos.get(mint);
    if (info === undefined) {
      info = {
        createdSlot: slot,
        creator: '',
        launchPrice: 0,
        peakPrice: 0,
        lastTradeSlot: slot,
        initialRealTokens: 0,
        recent: [],
        users: new Set(),
        netTokensByUser: new Map(),
        offsetQuoteSol: 0,
        offsetTokens: 0,
        creatorDumped: false,
        entries: 0,
        lastExitSlot: -1_000_000,
        lastLane: 0,
        lane: 0,
        entrySlot: -1,
        entryRq: 0,
        stakeTarget: 0,
        holdSlots: 0,
        profitTaken: false,
        exiting: false,
      };
      infos.set(mint, info);
    }
    return info;
  }

  function ingest(batch: Batch): Set<Pubkey> {
    const touched = new Set<Pubkey>();
    for (const e of batch.events) {
      touched.add(e.mint);
      if (e.event === 'CreateEvent') {
        const info = infoFor(e.mint, e.slot);
        info.createdSlot = e.slot;
        info.creator = e.creator;
        info.launchPrice = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        info.peakPrice = info.launchPrice;
        info.initialRealTokens = Number(BigInt(e.real_token_reserves)) / 1e6;
        info.lastTradeSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const info = infoFor(e.mint, e.slot);
        const price = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        if (info.launchPrice === 0) info.launchPrice = price;
        if (price > info.peakPrice) info.peakPrice = price;
        info.lastTradeSlot = e.slot;
        const quoteSol = Number(BigInt(e.quote_amount)) / SOL;
        const tok = Number(BigInt(e.token_amount)) / 1e6;
        info.recent.push({ slot: e.slot, isBuy: e.is_buy, quoteSol });
        if (info.recent.length > 600) info.recent.splice(0, info.recent.length - 600);
        info.users.add(e.user);
        const prev = info.netTokensByUser.get(e.user) ?? 0;
        info.netTokensByUser.set(e.user, e.is_buy ? prev + tok : prev - tok);
        if (!e.is_buy && info.creator !== '' && e.user === info.creator && quoteSol >= p.creatorDumpSol) {
          info.creatorDumped = true;
        }
      }
    }
    for (const f of batch.fills) {
      if (f.status !== 'filled') continue;
      const info = infos.get(f.mint);
      if (info === undefined) continue;
      const quoteSol = Number(BigInt(f.quote_lamports)) / SOL;
      const tok = Number(BigInt(f.token_amount)) / 1e6;
      if (f.side === 'buy') {
        info.offsetQuoteSol += quoteSol / (1 + FEE_FRAC);
        info.offsetTokens += tok;
        if (info.entrySlot < 0) {
          info.entrySlot = f.slot;
          info.profitTaken = false;
          info.exiting = false;
        }
      } else {
        info.offsetQuoteSol -= quoteSol / (1 - FEE_FRAC);
        info.offsetTokens -= tok;
      }
    }
    return touched;
  }

  function vol50(info: MintInfo, now: number): number {
    let v = 0;
    for (const t of info.recent) if (t.slot > now - 50) v += t.quoteSol;
    return v;
  }

  function net50(info: MintInfo, now: number): number {
    let v = 0;
    for (const t of info.recent) if (t.slot > now - 50) v += t.isBuy ? t.quoteSol : -t.quoteSol;
    return v;
  }

  function overhang(state: BotState, mint: Pubkey, info: MintInfo): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || info.initialRealTokens <= 0) return 1;
    const sold = info.initialRealTokens - Number(curve.real_token_reserves) / 1e6;
    if (sold <= 0) return 1;
    let top = 0;
    for (const v of info.netTokensByUser.values()) if (v > top) top = v;
    return top / sold;
  }

  function sellProceeds(state: BotState, mint: Pubkey, tokens: bigint): number {
    const curve = state.curves.get(mint);
    if (curve === undefined || tokens <= 0n) return 0;
    const vq = Number(curve.virtual_quote_reserves);
    const vt = Number(curve.virtual_token_reserves);
    const t = Number(tokens);
    if (vt <= 0) return 0;
    const q = Math.min((t * vq) / (vt + t), Number(curve.real_quote_reserves));
    return q * (1 - FEE_FRAC) - Number(state.txFeeLamports());
  }

  function maxSellableTokens(state: BotState, mint: Pubkey, tokens: bigint): bigint {
    const curve = state.curves.get(mint);
    if (curve === undefined) return tokens;
    // The harness rejects a sell whose quote exceeds the real reserve it
    // tracks: chain reserves shifted by our own fills. A rejected exit
    // during a dump is the costliest failure this bot has, so size sells
    // against an offset-aware reserve estimate and a conservative share of
    // it; the exit loop sends any remainder on later batches.
    const info = infos.get(mint);
    const offQ = info === undefined ? 0 : info.offsetQuoteSol * SOL;
    const offT = info === undefined ? 0 : info.offsetTokens * 1e6;
    const vq = Number(curve.virtual_quote_reserves) + offQ;
    const vt = Number(curve.virtual_token_reserves) - offT;
    const rq = Number(curve.real_quote_reserves) + offQ;
    if (vq <= 0 || vt <= 0 || rq <= 0) return tokens;
    const budget = rq * 0.7;
    if (vq <= budget) return tokens;
    const safe = Math.floor((budget * vt) / (vq - budget));
    const t = Number(tokens);
    return t < safe ? tokens : BigInt(Math.max(0, safe));
  }

  function equitySol(state: BotState): number {
    let equity = Number(state.cash) / SOL;
    for (const [mint, holding] of state.positions) {
      equity += Math.max(0, sellProceeds(state, mint, holding.token_amount)) / SOL;
    }
    return equity;
  }

  function pendingBuySol(state: BotState, mint: Pubkey): number {
    let sum = 0;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'buy' && pend.order.mint === mint) sum += Number(BigInt(pend.order.quote_lamports)) / SOL;
    }
    return sum;
  }

  function pendingSellTokens(state: BotState, mint: Pubkey): bigint {
    let sum = 0n;
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell' && pend.order.mint === mint) sum += BigInt(pend.order.token_amount);
    }
    return sum;
  }

  interface LaneHit {
    lane: number;
    stake: number;
    hold: number;
  }

  function laneFor(state: BotState, mint: Pubkey, info: MintInfo, now: number): LaneHit | null {
    const curve = state.curves.get(mint);
    if (curve === undefined || curve.complete) return null;
    const rq = Number(curve.real_quote_reserves) / SOL;
    const price = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
    if (price <= 0 || info.launchPrice <= 0) return null;
    if (info.peakPrice > 0 && price < info.peakPrice * (1 - p.maxDdPeak)) return null;
    if (now - info.lastTradeSlot > 25) return null;
    const age = now - info.createdSlot;
    const oh = overhang(state, mint, info);
    const vol = vol50(info, now);
    const net = net50(info, now);
    if (rq >= p.laneAMinRq && age >= p.laneAMinAge && oh < p.maxOverhang && net >= p.minNet50) {
      return { lane: 1, stake: p.laneAStake, hold: p.laneAHold };
    }
    if (rq >= p.laneBMinRq && oh < p.maxOverhang && vol >= p.laneBMinVol50 && net >= p.minNet50) {
      return { lane: 2, stake: p.laneBStake, hold: p.laneBHold };
    }
    if (
      rq >= p.laneCMinRq &&
      price / info.launchPrice >= p.laneCMinPm &&
      info.users.size >= p.laneCMinUsers &&
      vol >= p.laneCMinVol50 &&
      net >= p.minNet50 &&
      oh < p.maxOverhang + 0.05
    ) {
      return { lane: 3, stake: p.laneCStake, hold: p.laneCHold };
    }
    if (
      rq >= p.laneDMinRq &&
      price / info.launchPrice >= p.laneDMinPm &&
      info.users.size >= p.laneDMinUsers &&
      vol >= p.laneDMinVol50 &&
      net >= p.minNet50 &&
      oh < p.maxOverhang + 0.05
    ) {
      return { lane: 4, stake: p.laneDStake, hold: p.laneDHold };
    }
    return null;
  }

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const touched = ingest(batch);
      const now = batch.slot;
      const caps = state.hello.caps;
      const orders: OrderInput[] = [];
      const budget = caps.max_orders_per_batch;
      const txSol = Number(state.txFeeLamports()) / SOL;
      const equity = equitySol(state);
      const stakeScale = equity < p.softEquitySol ? 0.55 : equity < 9 ? 0.8 : 1;
      const entriesAllowed = equity >= p.hardEquitySol;

      // ---- exits ----
      for (const [mint, holding] of state.positions) {
        if (orders.length >= budget) break;
        const info = infos.get(mint);
        const curve = state.curves.get(mint);
        if (info === undefined || curve === undefined || curve.complete) continue;
        const tokens = holding.token_amount;
        if (tokens <= 0n || holding.cost_lamports <= 0n) continue;
        const freeTokens = tokens - pendingSellTokens(state, mint);
        if (freeTokens <= 0n) continue;
        const markMult = sellProceeds(state, mint, tokens) / Number(holding.cost_lamports);
        const held = info.entrySlot >= 0 ? now - info.entrySlot : 0;

        let frac = 0;
        let slippage = p.exitSlippageBps;
        if (info.exiting) frac = 1;
        else if (info.creatorDumped) frac = 1;
        else if (markMult <= p.disasterMult) frac = 1;
        else if (now - info.lastTradeSlot >= p.staleSlots) frac = 1;
        else if (info.entrySlot >= 0 && held >= info.holdSlots) frac = 1;
        else if (!info.profitTaken && markMult >= p.profitMult) {
          frac = p.profitFrac;
          slippage = p.profitSlippageBps;
        }
        if (frac <= 0) continue;
        let sellTokens = frac >= 1 ? freeTokens : (freeTokens * BigInt(Math.round(frac * 100))) / 100n;
        sellTokens = maxSellableTokens(state, mint, sellTokens);
        if (sellTokens <= 0n) continue;
        orders.push({ side: 'sell', mint, token_amount: sellTokens, max_slippage_bps: slippage });
        if (frac >= 1) info.exiting = true;
        else info.profitTaken = true;
      }

      // Stamp exits for positions that have left the account.
      for (const [mint, info] of infos) {
        if (info.entrySlot >= 0 && !state.positions.has(mint) && pendingBuySol(state, mint) === 0) {
          info.entrySlot = -1;
          info.lastLane = info.lane;
          info.lane = 0;
          info.lastExitSlot = now;
          info.creatorDumped = false;
          info.exiting = false;
          info.profitTaken = false;
        }
      }

      if (!entriesAllowed) return orders;

      // ---- entries and pyramid adds ----
      let freeCashSol = Number(state.freeCashLamports()) / SOL;
      let openSlots = caps.max_open_positions - state.committedPositionCount();

      interface Candidate {
        mint: Pubkey;
        lane: number;
        rq: number;
        buySol: number;
        isNew: boolean;
      }
      const candidates: Candidate[] = [];

      const consider = (mint: Pubkey): void => {
        const info = infos.get(mint);
        const curve = state.curves.get(mint);
        if (info === undefined || curve === undefined || curve.complete) return;
        const rq = Number(curve.real_quote_reserves) / SOL;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        if (capSol < 0.012) return;
        // The harness measures the size cap against reserves shifted by our
        // own fills. A buy larger than that shifted cap would be refused, so
        // skip it this batch and re-evaluate on the next one rather than
        // shrinking the order into a fill the shifted reserves do not support.
        const harnessCapSol = 0.01 * Math.max(rq + info.offsetQuoteSol, 0);
        const held = state.positions.get(mint);
        const inFlight = pendingBuySol(state, mint);

        if (held !== undefined) {
          if (info.exiting || info.entrySlot < 0) return;
          // A position opened in a lower lane graduates when its coin reaches
          // a higher lane's conditions: the stake target and holding horizon
          // rise with the coin instead of staying at the entry lane's.
          const hit = p.laneUpgrade ? laneFor(state, mint, info, now) : null;
          if (hit !== null && hit.lane < info.lane) {
            info.lane = hit.lane;
            info.stakeTarget = hit.stake;
            info.holdSlots = hit.hold;
          }
          if (now - info.entrySlot > p.pyramidWindowSlots) return;
          if (now - info.lastTradeSlot > 15) return;
          const costSol = Number(held.cost_lamports) / SOL;
          const target = info.stakeTarget * stakeScale;
          if (costSol + inFlight >= target) return;
          if (rq < info.entryRq * 0.92) return;
          const markMult = sellProceeds(state, mint, held.token_amount) / Number(held.cost_lamports);
          if (markMult < 0.95) return;
          const buySol = Math.min(capSol, target - costSol - inFlight);
          if (buySol < 0.012 || buySol > harnessCapSol) return;
          candidates.push({ mint, lane: info.lane, rq, buySol, isNew: false });
          return;
        }

        if (inFlight > 0) return;
        if (info.entries >= p.maxEntriesPerMint) return;
        const cooldown = info.lastLane === 4 ? p.laneDCooldownSlots : p.cooldownSlots;
        if (now - info.lastExitSlot < cooldown) return;
        const hit = laneFor(state, mint, info, now);
        if (hit === null) return;
        const buySol = Math.min(capSol, hit.stake * stakeScale);
        if (buySol < 0.012 || buySol > harnessCapSol) return;
        candidates.push({ mint, lane: hit.lane, rq, buySol, isNew: true });
      };

      for (const mint of touched) consider(mint);
      for (const mint of state.positions.keys()) if (!touched.has(mint)) consider(mint);

      candidates.sort((a, b) => (a.lane - b.lane) || (b.rq - a.rq) || (a.mint < b.mint ? -1 : 1));
      // Total exposure (position costs plus buys in flight) is capped as a
      // share of marked equity, so even a correlated dump across all open
      // positions cannot push the equity drawdown near the 50% guardrail.
      let exposureSol = 0;
      for (const holding of state.positions.values()) exposureSol += Number(holding.cost_lamports) / SOL;
      for (const pend of state.pending.values()) {
        if (pend.order.side === 'buy') exposureSol += Number(BigInt(pend.order.quote_lamports)) / SOL;
      }
      const exposureCapSol = p.exposureCapFrac * equity;
      for (const c of candidates) {
        if (orders.length >= budget) break;
        if (c.isNew && openSlots <= 0) continue;
        if (freeCashSol < c.buySol + txSol) continue;
        if (exposureSol + c.buySol > exposureCapSol) continue;
        exposureSol += c.buySol;
        orders.push({
          side: 'buy',
          mint: c.mint,
          quote_lamports: BigInt(Math.floor(c.buySol * SOL)),
          max_slippage_bps: p.buySlippageBps,
        });
        freeCashSol -= c.buySol + txSol;
        if (c.isNew) {
          openSlots -= 1;
          const info = infos.get(c.mint);
          if (info !== undefined) {
            const hit = laneFor(state, c.mint, info, now);
            info.entries += 1;
            info.lane = c.lane;
            info.entryRq = c.rq;
            info.stakeTarget = hit === null ? c.buySol : hit.stake;
            info.holdSlots = hit === null ? p.laneBHold : hit.hold;
          }
        }
      }

      return orders;
    },
  };
}
