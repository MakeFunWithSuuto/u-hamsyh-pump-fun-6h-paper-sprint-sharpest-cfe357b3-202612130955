import type { Batch, Bot, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

export interface StrategyConfig {
  // Entry: Crowd Absorption into Whale/Dev Distribution
  minAgeSlots: number;
  minRqSol: number;
  maxRqSol: number;
  minBuyers15: number;
  maxFlow30: number;
  maxNet15Sol: number;
  maxTop1Share: number;
  cooldownSlots: number;
  maxEntriesPerMint: number;

  // Sizing & Proof-Band Hammer Pyramiding
  ddBrakeKnee: number;
  ddBrakeEnd: number;
  ddBrakeFloor: number;
  probationEqFrac: number;
  probationImpactFrac: number;
  proof1Mult: number;
  proof2Mult: number;
  proof1EqFrac: number;
  proof2EqFrac: number;
  maxSingleEqFrac: number;
  provenImpactFrac: number;
  addMinCostGain: number;
  addMinBuyers15: number;
  maxAddRqSol: number;
  maxPortfolioExposure: number;
  cashReserveSol: number;
  buyCapScale: number;
  minBuySol: number;
  buySlipBps: number;

  // Exits: Convexity Stop, Profit Lock, Trailing Stop, Door Harvest, Max Hold
  slBase: number;
  slHighRq: number;
  slHighRqThresh: number;
  lockPeakGain: number;
  lockFloorGain: number;
  trailArmMult: number;
  trailKeepFrac: number;
  door1RqSol: number;
  door1HarvestFrac: number;
  door2RqSol: number;
  maxHoldSlots: number;
  holdBonusGain: number;

  // Guardrail Pacer (>= 20 distinct coins with >= 0.01 SOL round trip)
  targetQualifyingCoins: number;
  paceSecs: number;
  probeSol: number;
  probeMinRqSol: number;
}

export const DEFAULT_CONFIG: StrategyConfig = {
  minAgeSlots: 4,
  minRqSol: 8,
  maxRqSol: 57,
  minBuyers15: 20,
  maxFlow30: 0.35,
  maxNet15Sol: 0,
  maxTop1Share: 0.15,
  cooldownSlots: 40,
  maxEntriesPerMint: 3,

  ddBrakeKnee: 0.22,
  ddBrakeEnd: 0.40,
  ddBrakeFloor: 0.35,
  probationEqFrac: 0.20,
  probationImpactFrac: 0.14,
  proof1Mult: 1.15,
  proof2Mult: 1.40,
  proof1EqFrac: 0.65,
  proof2EqFrac: 0.80,
  maxSingleEqFrac: 0.85,
  provenImpactFrac: 0.16,
  addMinCostGain: 0.04,
  addMinBuyers15: 12,
  maxAddRqSol: 70,
  maxPortfolioExposure: 0.92,
  cashReserveSol: 0.05,
  buyCapScale: 0.90,
  minBuySol: 0.012,
  buySlipBps: 4000,

  slBase: 0.35,
  slHighRq: 0.24,
  slHighRqThresh: 35,
  lockPeakGain: 0.25,
  lockFloorGain: 0.02,
  trailArmMult: 1.40,
  trailKeepFrac: 0.82,
  door1RqSol: 75,
  door1HarvestFrac: 0.50,
  door2RqSol: 83,
  maxHoldSlots: 850,
  holdBonusGain: 0.35,

  targetQualifyingCoins: 22,
  paceSecs: 16_200,
  probeSol: 0.011,
  probeMinRqSol: 2.0,
};

const LAMPORTS = 1e9;
const CURVE_FEE_FRAC = 0.0125;
const QUALIFYING_BUY_LAMPORTS = 10_000_000n;
const MIN_SELL_RQ_LAMPORTS = 2_000_000n;
const MAX_SELL_RETRIES = 6;

interface TradeTick {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface CoinTape {
  createdSlot: number | null;
  trades: TradeTick[];
  boughtByUser: Map<string, number>;
  soldByUser: Map<string, number>;
  sumPositiveNetSol: number;
  entries: number;
  lastExitSlot: number;
}

interface PositionBook {
  openedSlot: number;
  entryRqSol: number;
  fillPrice: number;
  peakPrice: number;
  peakCostGain: number;
  filledOnce: boolean;
  proofLevel: number;
  exiting: boolean;
  doorStage: number;
  partialPending: boolean;
  sellFails: number;
}

interface ProbeBook {
  sellSent: boolean;
  sellFails: number;
}

export function createStrategy(cfg: StrategyConfig = DEFAULT_CONFIG): Bot {
  const tapes = new Map<Pubkey, CoinTape>();
  const books = new Map<Pubkey, PositionBook>();
  const probes = new Map<Pubkey, ProbeBook>();

  const qualifyingBought = new Set<Pubkey>();
  const qualifyingDone = new Set<Pubkey>();
  let firstBlockTime: number | null = null;
  let lastBlockTime: number | null = null;
  let peakEquitySol = 10;

  const getTape = (mint: Pubkey): CoinTape => {
    let t = tapes.get(mint);
    if (t === undefined) {
      t = {
        createdSlot: null,
        trades: [],
        boughtByUser: new Map(),
        soldByUser: new Map(),
        sumPositiveNetSol: 0,
        entries: 0,
        lastExitSlot: -1_000_000_000,
      };
      tapes.set(mint, t);
    }
    return t;
  };

  const markValueSol = (tokens: bigint, vq: number, vt: number, txSol: number): number => {
    const t = Number(tokens);
    if (t <= 0 || vt + t <= 0) return 0;
    const rawSol = ((t * vq) / (vt + t)) / LAMPORTS;
    return Math.max(0, rawSol * (1 - CURVE_FEE_FRAC) - txSol);
  };

  // Cap sell quantity so expected gross quote never exceeds available real reserves
  // across the 2-slot execution latency window, and skip economically worthless dust.
  const safeSellTokens = (
    tokens: bigint,
    vq: bigint,
    vt: bigint,
    rq: bigint,
    fails: number,
    txFeeLamports: bigint,
  ): bigint => {
    if (tokens <= 0n || rq <= MIN_SELL_RQ_LAMPORTS) return 0n;
    const scaleNum = fails === 0 ? 92n : fails === 1 ? 80n : fails === 2 ? 60n : 40n;
    const rqCap = (rq * scaleNum) / 100n;
    let sellQty = tokens;
    if ((tokens * vq) / (vt + tokens) > rqCap && vq > rqCap) {
      const maxTokens = (rqCap * vt) / (vq - rqCap) - 1n;
      sellQty = maxTokens > 0n ? (maxTokens < tokens ? maxTokens : tokens) : 0n;
    }
    if (sellQty <= 0n) return 0n;
    const grossLamports = (sellQty * vq) / (vt + sellQty);
    if (grossLamports <= txFeeLamports * 2n) return 0n;
    return sellQty;
  };

  return {
    onBatch(state: BotState, batch: Batch): OrderInput[] {
      const now = batch.slot;
      const txFeeLamports = state.txFeeLamports();
      const txSol = Number(txFeeLamports) / LAMPORTS;
      const capBps = state.hello.caps.max_order_bps_of_real_reserve;

      // 1. Reconcile fills and guardrail round-trip counters
      for (const f of batch.fills) {
        if (f.status === 'filled') {
          if (f.side === 'buy' && BigInt(f.quote_lamports) >= QUALIFYING_BUY_LAMPORTS) {
            qualifyingBought.add(f.mint);
          } else if (f.side === 'sell' && qualifyingBought.has(f.mint)) {
            qualifyingDone.add(f.mint);
          }
        }
        if (f.side === 'sell') {
          const bk = books.get(f.mint);
          if (bk !== undefined) {
            if (f.status === 'rejected') bk.sellFails++;
            else if (f.status === 'filled') bk.sellFails = 0;
          }
          const pr = probes.get(f.mint);
          if (pr !== undefined) {
            if (f.status === 'rejected') pr.sellFails++;
            else if (f.status === 'filled') pr.sellFails = 0;
          }
        }
      }

      // 2. Update deterministic tape and holder concentration maps
      const tradedMints = new Set<Pubkey>();
      for (const e of batch.events) {
        if (e.block_time !== null) {
          if (firstBlockTime === null) firstBlockTime = e.block_time;
          if (lastBlockTime === null || e.block_time > lastBlockTime) lastBlockTime = e.block_time;
        }
        if (e.event === 'CreateEvent') {
          getTape(e.mint).createdSlot = e.slot;
        } else if (e.event === 'TradeEvent') {
          const t = getTape(e.mint);
          const sol = Number(e.sol_amount) / LAMPORTS;
          t.trades.push({ slot: e.slot, isBuy: e.is_buy, sol, user: e.user });

          const prevBought = t.boughtByUser.get(e.user) ?? 0;
          const prevSold = t.soldByUser.get(e.user) ?? 0;
          const oldNet = Math.max(0, prevBought - prevSold);
          if (e.is_buy) t.boughtByUser.set(e.user, prevBought + sol);
          else t.soldByUser.set(e.user, prevSold + sol);
          const newNet = Math.max(
            0,
            (t.boughtByUser.get(e.user) ?? 0) - (t.soldByUser.get(e.user) ?? 0),
          );
          t.sumPositiveNetSol += newNet - oldNet;
          tradedMints.add(e.mint);
        }
      }
      for (const mint of tradedMints) {
        const t = tapes.get(mint)!;
        let cut = 0;
        while (cut < t.trades.length && t.trades[cut]!.slot <= now - 35) cut++;
        if (cut > 0) t.trades.splice(0, cut);
      }

      // 3. Index in-flight orders and mark-to-market portfolio equity
      const pendingBuySol = new Map<Pubkey, number>();
      const pendingSell = new Set<Pubkey>();
      const pendingAny = new Set<Pubkey>();
      for (const po of state.pending.values()) {
        pendingAny.add(po.order.mint);
        if (po.order.side === 'buy') {
          pendingBuySol.set(
            po.order.mint,
            (pendingBuySol.get(po.order.mint) ?? 0) + Number(po.order.quote_lamports) / LAMPORTS,
          );
        } else {
          pendingSell.add(po.order.mint);
        }
      }

      const markMap = new Map(batch.marks.map((m) => [m.mint, m] as const));
      let equitySol = Number(state.cash) / LAMPORTS;
      const valMap = new Map<Pubkey, number>();
      for (const [mint, pos] of state.positions) {
        const mk = markMap.get(mint);
        const cv = state.curves.get(mint);
        if (mk === undefined && cv === undefined) continue;
        const vq = mk ? Number(mk.virtual_quote_reserves) : Number(cv!.virtual_quote_reserves);
        const vt = mk ? Number(mk.virtual_token_reserves) : Number(cv!.virtual_token_reserves);
        const val = markValueSol(pos.token_amount, vq, vt, txSol);
        valMap.set(mint, val);
        equitySol += val;
      }

      // Thresholded drawdown brake protects the 50% drawdown guardrail without
      // dragging on healthy runs.
      if (equitySol > peakEquitySol) peakEquitySol = equitySol;
      const curDd = peakEquitySol > 0 ? (peakEquitySol - equitySol) / peakEquitySol : 0;
      let ddScale = 1.0;
      if (curDd > cfg.ddBrakeKnee && cfg.ddBrakeEnd > cfg.ddBrakeKnee) {
        const frac = Math.min(1, (curDd - cfg.ddBrakeKnee) / (cfg.ddBrakeEnd - cfg.ddBrakeKnee));
        ddScale = 1.0 - frac * (1.0 - cfg.ddBrakeFloor);
      }
      const effEqSol = equitySol * ddScale;

      const orders: OrderInput[] = [];
      const maxOrders = state.hello.caps.max_orders_per_batch;
      const cashSol = Number(state.cash) / LAMPORTS;

      // 4. Manage active positions: Proof-band promotion, exits, and door harvest
      for (const [mint, bk] of books) {
        const pos = state.positions.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) {
            books.delete(mint);
            const t = getTape(mint);
            if (bk.filledOnce) t.lastExitSlot = now;
            else t.entries = Math.max(0, t.entries - 1);
          }
          continue;
        }

        const mk = markMap.get(mint);
        const vqB = mk ? BigInt(mk.virtual_quote_reserves) : (cv?.virtual_quote_reserves ?? 0n);
        const vtB = mk ? BigInt(mk.virtual_token_reserves) : (cv?.virtual_token_reserves ?? 1n);
        const rqB = mk ? BigInt(mk.real_quote_reserves) : (cv?.real_quote_reserves ?? 0n);
        const vq = Number(vqB);
        const vt = Number(vtB);
        const rqSol = Number(rqB) / LAMPORTS;
        const price = vq / vt;

        if (!bk.filledOnce) {
          bk.filledOnce = true;
          bk.fillPrice = price;
          if (price > bk.peakPrice) bk.peakPrice = price;
        }
        if (!pendingSell.has(mint)) bk.partialPending = false;
        if (cv === undefined || cv.complete) continue;

        const valSol = valMap.get(mint) ?? markValueSol(pos.token_amount, vq, vt, txSol);
        const costSol = Number(pos.cost_lamports) / LAMPORTS;
        const costGain = costSol > 0 ? valSol / costSol - 1 : 0;
        if (costGain > bk.peakCostGain) bk.peakCostGain = costGain;
        if (price > bk.peakPrice) bk.peakPrice = price;
        const peakMult = bk.fillPrice > 0 ? bk.peakPrice / bk.fillPrice : 1;

        if (peakMult >= cfg.proof2Mult && bk.proofLevel < 2) bk.proofLevel = 2;
        else if (peakMult >= cfg.proof1Mult && bk.proofLevel < 1) bk.proofLevel = 1;

        let shouldExit = bk.exiting;
        const stopLoss = bk.entryRqSol >= cfg.slHighRqThresh ? cfg.slHighRq : cfg.slBase;
        if (!shouldExit && costSol > 0 && costGain < -stopLoss) shouldExit = true;
        if (!shouldExit && bk.peakCostGain >= cfg.lockPeakGain && costGain < cfg.lockFloorGain) {
          shouldExit = true;
        }
        if (!shouldExit && peakMult >= cfg.trailArmMult && price <= bk.peakPrice * cfg.trailKeepFrac) {
          shouldExit = true;
        }
        if (!shouldExit && rqSol >= cfg.door2RqSol) shouldExit = true;
        if (!shouldExit && now - bk.openedSlot >= cfg.maxHoldSlots && costGain < cfg.holdBonusGain) {
          shouldExit = true;
        }

        if (shouldExit) {
          bk.exiting = true;
          if (
            !pendingSell.has(mint) &&
            bk.sellFails < MAX_SELL_RETRIES &&
            cashSol > txSol &&
            orders.length < maxOrders
          ) {
            const sellQty = safeSellTokens(pos.token_amount, vqB, vtB, rqB, bk.sellFails, txFeeLamports);
            if (sellQty > 0n) {
              orders.push({ side: 'sell', mint, token_amount: sellQty, max_slippage_bps: 10_000 });
              pendingSell.add(mint);
            }
          }
          continue;
        }

        // Door Harvest Stage 1: lock 50% into the 75 SOL pre-graduation wall
        if (!bk.partialPending && !pendingSell.has(mint) && cashSol > txSol && orders.length < maxOrders) {
          if (bk.doorStage < 1 && rqSol >= cfg.door1RqSol) {
            bk.doorStage = 1;
            const part = (pos.token_amount * BigInt(Math.round(cfg.door1HarvestFrac * 1000))) / 1000n;
            const sellQty = safeSellTokens(part, vqB, vtB, rqB, 0, txFeeLamports);
            if (sellQty > 0n && sellQty < pos.token_amount) {
              orders.push({ side: 'sell', mint, token_amount: sellQty, max_slippage_bps: 10_000 });
              bk.partialPending = true;
              pendingSell.add(mint);
            }
          }
        }
      }

      // 5. Close guardrail probes immediately on next batch
      for (const [mint, pr] of probes) {
        const pos = state.positions.get(mint);
        const cv = state.curves.get(mint);
        if (pos === undefined) {
          if (!pendingAny.has(mint)) probes.delete(mint);
          continue;
        }
        if (
          cv === undefined ||
          cv.complete ||
          pendingSell.has(mint) ||
          pr.sellFails >= MAX_SELL_RETRIES ||
          cashSol <= txSol ||
          orders.length >= maxOrders
        ) {
          continue;
        }
        const mk = markMap.get(mint);
        const vqB = mk ? BigInt(mk.virtual_quote_reserves) : cv.virtual_quote_reserves;
        const vtB = mk ? BigInt(mk.virtual_token_reserves) : cv.virtual_token_reserves;
        const rqB = mk ? BigInt(mk.real_quote_reserves) : cv.real_quote_reserves;
        const sellQty = safeSellTokens(pos.token_amount, vqB, vtB, rqB, pr.sellFails, txFeeLamports);
        if (sellQty > 0n) {
          orders.push({ side: 'sell', mint, token_amount: sellQty, max_slippage_bps: 10_000 });
          pendingSell.add(mint);
          pr.sellSent = true;
        }
      }

      // 6. Entries (Crowd Absorption) & Proof-Band Hammer Pyramiding
      let freeCashSol = Number(state.freeCashLamports()) / LAMPORTS - cfg.cashReserveSol;
      let slotsLeft = state.hello.caps.max_open_positions - state.committedPositionCount();
      let portExpSol = 0;
      for (const [mint, pos] of state.positions) {
        portExpSol += Number(pos.cost_lamports) / LAMPORTS + (pendingBuySol.get(mint) ?? 0);
      }
      for (const [mint, pb] of pendingBuySol) {
        if (!state.positions.has(mint)) portExpSol += pb;
      }
      const maxPortSol = effEqSol * cfg.maxPortfolioExposure;

      for (const mint of tradedMints) {
        if (orders.length >= maxOrders) break;
        const cv = state.curves.get(mint);
        if (cv === undefined || cv.complete || pendingSell.has(mint) || probes.has(mint)) continue;
        const bk = books.get(mint);
        if (bk !== undefined && bk.exiting) continue;

        const mk = markMap.get(mint);
        if (mk !== undefined && BigInt(mk.real_token_reserves) <= 0n) continue;

        const t = tapes.get(mint)!;
        const rqSol = Number(cv.real_quote_reserves) / LAMPORTS;
        const vqSol = Number(cv.virtual_quote_reserves) / LAMPORTS;
        const price = Number(cv.virtual_quote_reserves) / Number(cv.virtual_token_reserves);
        const effRqSol = mk ? Math.min(rqSol, Number(mk.real_quote_reserves) / LAMPORTS) : rqSol;
        const maxBuySol =
          Math.floor(effRqSol * (capBps / 10_000) * cfg.buyCapScale * LAMPORTS) / LAMPORTS;
        if (maxBuySol < cfg.minBuySol) continue;

        let b15 = 0;
        let s15 = 0;
        let b30 = 0;
        let s30 = 0;
        const u15 = new Set<string>();
        for (let i = t.trades.length - 1; i >= 0 && t.trades[i]!.slot > now - 30; i--) {
          const tr = t.trades[i]!;
          if (tr.isBuy) {
            b30 += tr.sol;
            if (tr.slot > now - 15) {
              b15 += tr.sol;
              u15.add(tr.user);
            }
          } else {
            s30 += tr.sol;
            if (tr.slot > now - 15) s15 += tr.sol;
          }
        }
        const flow30 = b30 + s30 > 0 ? (b30 - s30) / (b30 + s30) : 0;
        const net15 = b15 - s15;

        if (bk === undefined) {
          if (slotsLeft <= 0 || pendingAny.has(mint)) continue;
          if (t.entries >= cfg.maxEntriesPerMint || now - t.lastExitSlot < cfg.cooldownSlots) continue;
          if (t.createdSlot === null || now - t.createdSlot < cfg.minAgeSlots) continue;
          if (rqSol < cfg.minRqSol || rqSol > cfg.maxRqSol) continue;
          if (u15.size < cfg.minBuyers15 || flow30 > cfg.maxFlow30 || net15 > cfg.maxNet15Sol) {
            continue;
          }

          let top1Net = 0;
          for (const [user, bought] of t.boughtByUser) {
            const net = Math.max(0, bought - (t.soldByUser.get(user) ?? 0));
            if (net > top1Net) top1Net = net;
          }
          if (t.sumPositiveNetSol > 0 && top1Net / t.sumPositiveNetSol > cfg.maxTop1Share) continue;

          const probCap = Math.min(effEqSol * cfg.probationEqFrac, vqSol * cfg.probationImpactFrac);
          const want = Math.min(maxBuySol, probCap, maxPortSol - portExpSol, freeCashSol - txSol);
          if (want < cfg.minBuySol) continue;

          const lamports = BigInt(Math.floor(want * LAMPORTS));
          if (lamports <= 0n) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: lamports,
            max_slippage_bps: cfg.buySlipBps,
          });
          freeCashSol -= want + txSol;
          portExpSol += want;
          slotsLeft--;
          t.entries++;
          books.set(mint, {
            openedSlot: now,
            entryRqSol: rqSol,
            fillPrice: price,
            peakPrice: price,
            peakCostGain: 0,
            filledOnce: false,
            proofLevel: 0,
            exiting: false,
            doorStage: 0,
            partialPending: false,
            sellFails: 0,
          });
        } else {
          if (rqSol > cfg.maxAddRqSol || bk.doorStage > 0) continue;
          const pos = state.positions.get(mint);
          const costSol = pos ? Number(pos.cost_lamports) / LAMPORTS : 0;
          const pendSol = pendingBuySol.get(mint) ?? 0;
          const valSol = pos ? (valMap.get(mint) ?? 0) : 0;
          const costGain = costSol > 0 ? valSol / costSol - 1 : 0;

          let capSol: number;
          if (bk.proofLevel === 0) {
            capSol = Math.min(effEqSol * cfg.probationEqFrac, vqSol * cfg.probationImpactFrac);
          } else {
            if (costSol > 0 && costGain < cfg.addMinCostGain) continue;
            const targetFrac = bk.proofLevel >= 2 ? cfg.proof2EqFrac : cfg.proof1EqFrac;
            capSol = Math.min(
              effEqSol * targetFrac,
              effEqSol * cfg.maxSingleEqFrac,
              vqSol * cfg.provenImpactFrac,
            );
          }
          const remaining = capSol - (costSol + pendSol);
          if (remaining < cfg.minBuySol || u15.size < cfg.addMinBuyers15) continue;

          const want = Math.min(maxBuySol, remaining, maxPortSol - portExpSol, freeCashSol - txSol);
          if (want < cfg.minBuySol) continue;

          const lamports = BigInt(Math.floor(want * LAMPORTS));
          if (lamports <= 0n) continue;
          orders.push({
            side: 'buy',
            mint,
            quote_lamports: lamports,
            max_slippage_bps: cfg.buySlipBps,
          });
          freeCashSol -= want + txSol;
          portExpSol += want;
        }
      }

      // 7. Guardrail Pacer: guarantees >= 20 completed >= 0.01 SOL round trips
      if (
        probes.size === 0 &&
        slotsLeft > 0 &&
        firstBlockTime !== null &&
        lastBlockTime !== null &&
        orders.length < maxOrders
      ) {
        const elapsed = lastBlockTime - firstBlockTime;
        const pace = Math.min(1, elapsed / cfg.paceSecs);
        const need = Math.ceil(cfg.targetQualifyingCoins * pace);
        const currentCount = elapsed >= cfg.paceSecs ? qualifyingDone.size : qualifyingBought.size;
        if (qualifyingDone.size < cfg.targetQualifyingCoins && currentCount < need) {
          for (const mint of tradedMints) {
            if (
              books.has(mint) ||
              probes.has(mint) ||
              pendingAny.has(mint) ||
              state.positions.has(mint)
            ) {
              continue;
            }
            if (qualifyingBought.has(mint) || qualifyingDone.has(mint)) continue;
            const cv = state.curves.get(mint);
            if (cv === undefined || cv.complete) continue;
            if (Number(cv.real_quote_reserves) / LAMPORTS < cfg.probeMinRqSol) continue;
            if (freeCashSol < cfg.probeSol + 2 * txSol) break;
            orders.push({
              side: 'buy',
              mint,
              quote_lamports: BigInt(Math.floor(cfg.probeSol * LAMPORTS)),
              max_slippage_bps: 3000,
            });
            probes.set(mint, { sellSent: false, sellFails: 0 });
            freeCashSol -= cfg.probeSol + txSol;
            slotsLeft--;
            break;
          }
        }
      }

      return orders;
    },
  };
}
