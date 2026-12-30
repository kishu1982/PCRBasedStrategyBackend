import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import * as fs from 'fs-extra';
import * as path from 'path';
import { OrdersService } from 'src/orders/orders.service'; // adjust
import { PcrStrategyConfigService } from './pcr-strategy-config.service';
import { PcrInstrumentService } from './pcr-instrument.service';
import { PcrStrategyConfigEntity } from './entities/pcr-strategy-config.entity';
import {
  PcrInstrument,
  PcrPosition,
  PcrSnapshot,
  PcrStrikeUsed,
} from './pcr-strategy.types';

import { ExchangeDataService } from 'src/strategy/exchange-data/exchange-data.service';
import { ConfigService } from '@nestjs/config';
import { isTradingWindowOpen } from './pcr-time.util';
import { PcrPoiService } from './pcr-poi.service';
import { PcrPartialBookingService } from './pcr-partial-booking.service';
import { getTrendExitStatus } from './pcr-trend-status';

/*
Every 10s: sums OI to get PCR, computes target lots, picks the contract, lists open positions, writes the snapshot JSON, deletes orphan snapshots, and holds the tick cache and subscription list
*/

interface PcrNetRow {
  exch: string;
  token: string;
  tsym: string;
  netQty: number;
  avgPrice: number;
  cashflow: number; // sell amount - buy amount
}

// export function computeLots(
//   pcr: number | null,
//   start: number,
//   step: number,
//   lotsPerTrade: number,
// ) {
//   if (pcr == null)
//     return {
//       direction: 'NA' as const,
//       pcrLots: 0,
//       lotsPerTrade,
//       targetLots: 0,
//     };
//   const diff = pcr >= start ? pcr - start : start - pcr;
//   // toFixed guards float error: (1.2 - 1) / 0.1 = 1.9999999 would floor to 1
//   const pcrLots = Math.floor(Number((diff / step).toFixed(6)));
//   return {
//     direction:
//       pcr > start
//         ? ('ABOVE' as const)
//         : pcr < start
//           ? ('BELOW' as const)
//           : ('AT' as const),
//     pcrLots,
//     lotsPerTrade,
//     targetLots: pcrLots * lotsPerTrade,
//   };
// }

// with only steps common to bullish and bearish, and separate start levels for each
// export function computeLots(
//   pcr: number | null,
//   bearish: number,
//   bullish: number,
//   step: number,
//   lotsPerTrade: number,
// ) {
//   if (pcr == null)
//     return {
//       direction: 'NA' as const,
//       pcrLots: 0,
//       lotsPerTrade,
//       targetLots: 0,
//     };

//   let direction: 'ABOVE' | 'BELOW' | 'NEUTRAL' = 'NEUTRAL';
//   let diff = 0;
//   if (pcr > bullish) {
//     direction = 'ABOVE';
//     diff = pcr - bullish;
//   } else if (pcr < bearish) {
//     direction = 'BELOW';
//     diff = bearish - pcr;
//   }
//   const pcrLots = Math.floor(Number((diff / step).toFixed(6)));
//   return {
//     direction,
//     pcrLots,
//     lotsPerTrade,
//     targetLots: pcrLots * lotsPerTrade,
//   };
// }

// calcualte lots with steps indivisually for bullish and bearish
export function computeLots(
  pcr: number | null,
  bearish: number,
  bullish: number,
  bullStep: number,
  bearStep: number,
  lotsPerTrade: number,
  maxTrades: number, // <-- new
) {
  if (pcr == null)
    return {
      direction: 'NA' as const,
      pcrLots: 0,
      rawPcrLots: 0,
      capped: false,
      lotsPerTrade,
      targetLots: 0,
    };

  let direction: 'ABOVE' | 'BELOW' | 'NEUTRAL' = 'NEUTRAL';
  let diff = 0;
  let step = bullStep;
  if (pcr > bullish) {
    direction = 'ABOVE';
    diff = pcr - bullish;
    step = bullStep;
  } else if (pcr < bearish) {
    direction = 'BELOW';
    diff = bearish - pcr;
    step = bearStep;
  }
  const rawPcrLots =
    step > 0 ? Math.floor(Number((diff / step).toFixed(6))) : 0;
  const pcrLots = Math.min(rawPcrLots, maxTrades); // <-- the cap
  return {
    direction,
    pcrLots,
    rawPcrLots, // what the steps alone would have given (useful on the UI)
    capped: rawPcrLots > maxTrades,
    lotsPerTrade,
    targetLots: pcrLots * lotsPerTrade,
  };
}

const pcrOptionInstrument = (exchange: string) =>
  exchange === 'MCX' ? 'OPTFUT' : 'OPTIDX';
const keyOf = (r: { exchange: string; token: string }) =>
  `${r.exchange}|${r.token}`;

// true if the strike is an exact multiple of `step` (e.g. 26000 with step 1000)
const isRoundStrike = (strike: number, step: number) =>
  step > 0 &&
  Number.isFinite(strike) &&
  Math.abs(Math.round(strike / step) * step - strike) < 1e-6;

/** Price-level gate for NEW trades. level 0 = off. Bullish needs price above level, bearish below. */
export function priceGateOk(
  level: number,
  direction: string | undefined,
  undLtp: number | null | undefined,
): boolean {
  if (!(level > 0)) return true;
  if (undLtp == null) return false;
  if (direction === 'ABOVE') return undLtp > level;
  if (direction === 'BELOW') return undLtp < level;
  return true; // neutral/NA: nothing to open anyway
}

@Injectable()
export class PcrCalculationService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PcrCalculationService.name);
  private readonly DATA_DIR = path.join(process.cwd(), 'data', 'pcrStrategy');
  private readonly CYCLE_MS = 10_000;

  // private readonly ticks = new Map<string, { lp?: number; oi?: number }>();
  private readonly ticks = new Map<
    string,
    { lp?: number; oi?: number; poi?: number }
  >();
  private required = new Set<string>();
  private readonly lastExecution = new Map<string, any>();
  private timer: NodeJS.Timeout | null = null;
  private running = false;

  constructor(
    private readonly configService: PcrStrategyConfigService,
    private readonly instruments: PcrInstrumentService,
    private readonly orders: OrdersService,
    private readonly exchangeData: ExchangeDataService,
    private readonly env: ConfigService,
    private readonly poi: PcrPoiService, // <-- previous open interest service
    private readonly partial: PcrPartialBookingService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => void this.runCycle(), this.CYCLE_MS);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /* ---------- hooks used by WebsocketService ---------- */

  getRequiredSubscriptions(): string[] {
    return Array.from(this.required);
  }

  onTick(tick: any) {
    if (!tick?.e || !tick?.tk) return;
    const key = `${tick.e}|${tick.tk}`;
    if (!this.required.has(key)) return;
    const cur = this.ticks.get(key) ?? {};
    // 'tf' ticks only carry changed fields, so merge into the cache
    if (tick.lp !== undefined && Number(tick.lp) > 0) cur.lp = Number(tick.lp);
    if (tick.oi !== undefined && !Number.isNaN(Number(tick.oi)))
      cur.oi = Number(tick.oi);
    if (tick.poi !== undefined && !Number.isNaN(Number(tick.poi)))
      cur.poi = Number(tick.poi);
    this.ticks.set(key, cur);
  }

  recordExecution(configId: string, info: any) {
    this.lastExecution.set(configId, info);
  }

  /* ---------- positions ---------- */

  /** Net positions from MAGIC-tagged trades whose remarks also contain 'PCR_' (our own orders only). */
  // async fetchNetPositions(
  //   fresh = false,
  // ): Promise<{ ok: boolean; rows: PcrNetRow[] }> {
  //   if (fresh) await this.exchangeData.forceSyncFromWebsocket(true);

  //   const map = new Map<string, any>();
  //   for (const t of this.exchangeData.getFilteredTrades()) {
  //     const r = t.raw || t;
  //     if (!String(r.remarks || '').includes('PCR_')) continue;

  //     const key = `${r.exch}|${r.token}`;
  //     const qty = Number(r.flqty ?? r.qty ?? 0);
  //     const prc = Number(r.flprc ?? r.avgprc ?? r.prc ?? 0);
  //     const cur = map.get(key) ?? {
  //       exch: r.exch,
  //       token: String(r.token),
  //       tsym: r.tsym,
  //       buyQty: 0,
  //       sellQty: 0,
  //       buyAmt: 0,
  //       sellAmt: 0,
  //     };
  //     if (r.trantype === 'B') {
  //       cur.buyQty += qty;
  //       cur.buyAmt += qty * prc;
  //     } else if (r.trantype === 'S') {
  //       cur.sellQty += qty;
  //       cur.sellAmt += qty * prc;
  //     }
  //     map.set(key, cur);
  //   }

  //   const rows: PcrNetRow[] = [...map.values()].map((c) => {
  //     const netQty = c.buyQty - c.sellQty;
  //     const avgPrice =
  //       netQty > 0
  //         ? c.buyAmt / c.buyQty
  //         : netQty < 0
  //           ? c.sellAmt / c.sellQty
  //           : 0;
  //     return {
  //       exch: c.exch,
  //       token: c.token,
  //       tsym: c.tsym,
  //       netQty,
  //       avgPrice,
  //       cashflow: c.sellAmt - c.buyAmt,
  //     };
  //   });
  //   return { ok: true, rows };
  // }
  /** Net positions straight from the broker (includes carried-forward positions, no remarks/magic filter). */
  async fetchNetPositions(): Promise<{ ok: boolean; rows: PcrNetRow[] }> {
    try {
      const res: any = await this.orders.getNetPositions();

      if (!res?.success) {
        // some brokers answer "no data" for a flat account; treat that as empty, anything else as a failure
        const msg = String(res?.message ?? res?.emsg ?? '').toLowerCase();
        if (msg.includes('no data')) return { ok: true, rows: [] };
        return { ok: false, rows: [] }; // never assume "flat" on an API failure
      }

      const map = new Map<string, PcrNetRow>();
      for (const p of Array.isArray(res.data) ? res.data : []) {
        const netQty = Number(p.netqty || 0);
        const cashflow =
          Number(p.totsellamt ?? p.daysellamt ?? 0) -
          Number(p.totbuyamt ?? p.daybuyamt ?? 0);
        const key = `${p.exch}|${p.token}`;
        const cur = map.get(key);
        if (cur) {
          // same contract under different product types: add them up
          if (cur.netQty === 0) cur.avgPrice = Number(p.netavgprc || 0);
          cur.netQty += netQty;
          cur.cashflow += cashflow;
        } else {
          map.set(key, {
            exch: p.exch,
            token: String(p.token),
            tsym: p.tsym,
            netQty,
            avgPrice: Number(p.netavgprc || 0),
            cashflow,
          });
        }
      }
      return { ok: true, rows: [...map.values()] };
    } catch (e: any) {
      this.logger.error(`Broker net positions failed: ${e?.message}`);
      return { ok: false, rows: [] };
    }
  }

  async getTradeUniverse(
    cfg: PcrStrategyConfigEntity,
  ): Promise<PcrInstrument[]> {
    return this.instruments.find({
      exchange: cfg.tradeExchange,
      symbol: cfg.tradeContractName,
      instrument: cfg.tradeInstrumentType,
      expiry: cfg.tradeExpiry,
    });
  }

  mapPositions(universe: PcrInstrument[], rows: PcrNetRow[]): PcrPosition[] {
    const byKey = new Map(universe.map((u) => [keyOf(u), u]));
    const byTsym = new Map(universe.map((u) => [u.tradingSymbol, u]));
    const out: PcrPosition[] = [];
    for (const p of rows) {
      const u = byKey.get(`${p.exch}|${p.token}`) ?? byTsym.get(p.tsym);
      if (!u) continue;
      const lotSize = u.lotSize || 1;
      const ltp = this.ticks.get(keyOf(u))?.lp ?? 0;
      out.push({
        exchange: u.exchange,
        token: u.token,
        tradingSymbol: u.tradingSymbol,
        optType: u.optType,
        lotSize,
        netQty: p.netQty,
        netLots: p.netQty / lotSize,
        avgPrice: p.avgPrice,
        ltp,
        pnl: ltp > 0 ? p.cashflow + p.netQty * ltp : 0, // realised + open, from PCR trades only
      });
    }
    return out;
  }

  /* ---------- main cycle (every 10s) ---------- */

  private async runCycle() {
    if (this.running) return;
    this.running = true;
    try {
      const configs = await this.configService.findAll();
      await this.pruneOrphanSnapshots(configs); // fucntion to remove orphan snapshots that don't belong to any saved config
      if (!configs.length) {
        this.required = new Set();
        return;
      }

      const pos = await this.fetchNetPositions();
      const nextRequired = new Set<string>();

      for (const cfg of configs) {
        try {
          const snap = await this.buildSnapshot(cfg, pos, nextRequired);
          await this.writeSnapshot(cfg, snap);
        } catch (e: any) {
          this.logger.error(
            `PCR cycle failed for ${cfg.contractName} ${cfg.pcrExpiry}: ${e?.message}`,
          );
        }
      }
      this.required = nextRequired;
    } finally {
      this.running = false;
    }
  }

  private async resolveUnderlying(cfg: PcrStrategyConfigEntity) {
    if (cfg.underlyingExchange && cfg.underlyingToken) {
      return { exchange: cfg.underlyingExchange, token: cfg.underlyingToken };
    }
    // fallback: nearest future of the same symbol
    const fut = await this.instruments.findNearestFuture(
      cfg.pcrExchange,
      cfg.contractName,
      cfg.pcrExpiry, // notBefore: don't pick a future that expires before the PCR expiry
    );
    return fut ? { exchange: fut.exchange, token: fut.token } : null;
  }

  private async buildSnapshot(
    cfg: PcrStrategyConfigEntity,
    pos: { ok: boolean; rows: any[] },
    nextRequired: Set<string>,
  ): Promise<PcrSnapshot> {
    // --- PCR from the full option chain ---
    // --- PCR from the option chain (full, or N strikes around the underlying) ---
    const fullChain = await this.instruments.find({
      exchange: cfg.pcrExchange,
      symbol: cfg.contractName,
      instrument: pcrOptionInstrument(cfg.pcrExchange),
      expiry: cfg.pcrExpiry,
    });

    // underlying first, because the strike window depends on its LTP
    // const und = await this.resolveUnderlying(cfg);
    // let undLtp: number | null = null;
    // if (und) {
    //   nextRequired.add(keyOf(und));
    //   undLtp = this.ticks.get(keyOf(und))?.lp ?? null;
    // }

    // now use synthetic underlying (from the option chain) if the real underlying is not available
    // underlying first, because the strike window depends on its LTP
    const und = await this.resolveUnderlying(cfg);
    let spotLtp: number | null = null;
    let undLtp: number | null = null;
    let undSource: 'SPOT' | 'SYNTHETIC' = 'SPOT';
    if (und) {
      nextRequired.add(keyOf(und)); // spot is still needed to locate ATM
      spotLtp = this.ticks.get(keyOf(und))?.lp ?? null;
      undLtp = spotLtp;

      // NSE / BSE index underlying: use synthetic future instead of spot
      // NSE / BSE index underlying: use synthetic future instead of spot, only if enabled in env
      const useSynthetic =
        String(this.env.get('PCR_USE_SYNTHETIC_UNDERLYING') ?? 'false')
          .trim()
          .toLowerCase() === 'true';

      if (
        useSynthetic &&
        (und.exchange === 'NSE' || und.exchange === 'BSE') &&
        spotLtp != null
      ) {
        const syn = this.syntheticUnderlying(fullChain, spotLtp, nextRequired);
        if (syn != null) {
          undLtp = syn;
          undSource = 'SYNTHETIC';
        } // else: stays on spot until both ATM legs have ticks
      } // closes the inner if
    }

    // const n = cfg.strikesAroundAtm ?? 0; // 0 or missing = all strikes (old behaviour)
    // const chain =
    //   n > 0 ? this.pickStrikeWindow(fullChain, undLtp, n) : fullChain;
    // chain.forEach((r) => nextRequired.add(keyOf(r)));

    const n = cfg.strikesAroundAtm ?? 0; // 0 or missing = all strikes (old behaviour)
    const chain =
      n > 0 ? this.pickStrikeWindow(fullChain, undLtp, n) : fullChain;
    chain.forEach((r) => nextRequired.add(keyOf(r)));

    // round strikes stay in the chain (window and strike count unchanged), but their OI counts as 0
    const ignoreRound = Number(this.env.get('PCR_IGNORE_STRIKE_ROUND') ?? 0);

    const useChange = cfg.useOiChange === true;

    // drop strikes with no usable OI (subscriptions stay on, so they can come back)
    const bad = this.unusableStrikes(chain, useChange);
    const pcrChain = chain.filter((r) => !bad.has(Number(r.strikePrice)));

    // change-OI mode: only look up POI for strikes that DO have OI but no websocket POI
    if (useChange) {
      this.poi.ensure(
        pcrChain.filter((r) => {
          const t = this.ticks.get(keyOf(r));
          return t !== undefined && (t.oi ?? 0) > 0 && !((t.poi ?? 0) > 0);
        }),
      );
    }

    let callOi = 0,
      putOi = 0,
      received = 0;
    for (const r of pcrChain) {
      // const v = this.oiValue(this.ticks.get(keyOf(r)), useChange);
      const v = this.oiValue(this.ticks.get(keyOf(r)), useChange, keyOf(r));

      if (v === null) continue; // no tick yet (or poi missing in change mode)
      received++;
      const oi = isRoundStrike(Number(r.strikePrice), ignoreRound) ? 0 : v;
      if (r.optType === 'CE') callOi += oi;
      else if (r.optType === 'PE') putOi += oi;
    }

    // const pcr = callOi > 0 ? Number((putOi / callOi).toFixed(4)) : null;
    // const pcr = this.calcPcr(callOi, putOi, useChange);
    // net mode: callOi must be > 0. change mode: any non-zero call change (negative allowed)
    // const pcr = (useChange ? callOi !== 0 : callOi > 0)
    //   ? Number((putOi / callOi).toFixed(4))
    //   : null;

    // net mode: callOi must be > 0. change mode: handles unwinding sides (see calcPcr)
    const pcr = this.calcPcr(callOi, putOi, useChange);

    // --- lots ---
    // const lots = computeLots(
    //   pcr,
    //   cfg.pcrStartLevel ?? 1,
    //   cfg.pcrStep ?? 0.1,
    //   cfg.lotsPerTrade,
    // );

    // const bull = cfg.pcrBullishStartLevel ?? 1.2; // ?? covers old Mongo docs
    // const bear = cfg.pcrBearishStartLevel ?? 0.8;
    // const lots = computeLots(
    //   pcr,
    //   bear,
    //   bull,
    //   cfg.pcrStep ?? 0.1,
    //   cfg.lotsPerTrade,
    // );

    const bull = cfg.pcrBullishStartLevel ?? 1.2; // ?? covers old Mongo docs
    const bear = cfg.pcrBearishStartLevel ?? 0.8;
    const bullStep = cfg.pcrBullishStep ?? cfg.pcrStep ?? 0.1; // falls back to the old single step
    const bearStep = cfg.pcrBearishStep ?? cfg.pcrStep ?? 0.1;
    const maxTrades = cfg.maxTradesPerSide ?? 5; // <-- covers old Mongo docs
    const lots = computeLots(
      pcr,
      bear,
      bull,
      bullStep,
      bearStep,
      cfg.lotsPerTrade,
      maxTrades, // <-- max trades cap, new param
    );

    // check levels gate
    const priceLevel = Number(cfg.priceLevel ?? 0);
    const priceOk = priceGateOk(priceLevel, lots.direction, undLtp);

    // --- contract to trade + matching open positions ---
    const universe = await this.getTradeUniverse(cfg);
    const openPositions = this.mapPositions(universe, pos.rows).filter(
      (p) => p.netQty !== 0,
    );
    const pick = this.pickContract(cfg, pcr, undLtp, universe, openPositions);

    openPositions.forEach((p) => nextRequired.add(keyOf(p)));
    if (pick.contract) nextRequired.add(keyOf(pick.contract));

    // spot, not synthetic: the unlock candles are spot candles, so lock on the same series
    const lock = await this.partial.evaluate({
      cfg,
      positionsOk: pos.ok,
      openPositions,
      und,
      ltp: spotLtp,
    });

    // to get option total postions
    // const dirSign = cfg.side === 'BUY' ? 1 : -1;
    // to get option total postions
    const isOpt = cfg.tradeInstrumentType.startsWith('OPT');
    // options: config side. futures: PCR decides
    const dirSign = isOpt
      ? cfg.side === 'BUY'
        ? 1
        : -1
      : pcr != null && pcr >= 1
        ? 1
        : -1;
    const totalOpenLots = openPositions
      .filter(
        (p) =>
          Math.sign(p.netQty) === dirSign &&
          (pick.optType
            ? p.optType === pick.optType
            : pick.contract
              ? keyOf(p) === keyOf(pick.contract)
              : true),
      )
      .reduce((s, p) => s + Math.abs(p.netLots), 0);

    return {
      configId: String(cfg.id),
      contractName: cfg.contractName,
      pcrExchange: cfg.pcrExchange,
      pcrExpiry: cfg.pcrExpiry,
      strategyActive: cfg.status === 'ACTIVE',
      // side: cfg.side,
      side: isOpt ? cfg.side : pcr != null && pcr >= 1 ? 'BUY' : 'SELL',
      timeframeMinutes: cfg.timeframeMinutes,
      // underlying: und ? { ...und, ltp: undLtp } : null,
      underlying: und
        ? { ...und, ltp: undLtp, spotLtp, source: undSource }
        : null,
      totalCallOi: callOi,
      totalPutOi: putOi,
      pcr,
      useOiChange: useChange, // <-- change in pcr value, if true, else absolute pcr value
      // pcrStartLevel: cfg.pcrStartLevel ?? 1,
      // in the returned object, replace pcrStartLevel with:
      pcrBullishStartLevel: bull,
      pcrBearishStartLevel: bear,
      // pcrStep: cfg.pcrStep ?? 0.1,
      pcrBullishStep: bullStep,
      pcrBearishStep: bearStep,
      maxTradesPerSide: maxTrades,
      startTime: cfg.startTime ?? null,
      stopTime: cfg.stopTime ?? null,
      tradingWindowOpen: isTradingWindowOpen(cfg.startTime, cfg.stopTime),
      priceLevel,
      priceOk,
      partialBooking: {
        enabled: cfg.enablePartialBookingLogic === true,
        farPercentage: cfg.farPercentage ?? 0.16,
        lockMaxQuantityPercent: cfg.lockMaxQuantityPercent ?? 50,
        locked: !!lock,
        trend: lock?.trend ?? null,
        lockedMaxTrades: lock?.lockedMaxTrades ?? null,
        lockedAt: lock?.lockedAt ?? null,
      },
      lots,
      optionType: pick.optType,
      contractToTrade: pick.contract,
      contractReason: pick.reason,
      openPositions,
      totalOpenLots,
      positionsOk: pos.ok,
      feed: {
        totalStrikes: pcrChain.length,
        received,
        coverage: pcrChain.length
          ? Number((received / pcrChain.length).toFixed(3))
          : 0,
        excluded: chain.length - pcrChain.length,
      },
      pcrStrikes: {
        strikesAroundAtm: n,
        // ...this.describeStrikes(chain, undLtp),
        // ...this.describeStrikes(chain, undLtp, ignoreRound), // <-- new arg
        ...this.describeStrikes(pcrChain, undLtp, ignoreRound, useChange),
      },
      lastExecution: this.lastExecution.get(String(cfg.id)) ?? null,
      trendExit: getTrendExitStatus(String(cfg.id)), // to get timer of trend exit, if any
      updatedAt: new Date().toISOString(),
    };
  }

  private pickContract(
    cfg: PcrStrategyConfigEntity,
    pcr: number | null,
    undLtp: number | null,
    universe: PcrInstrument[],
    open: PcrPosition[],
  ): {
    contract: PcrInstrument | null;
    optType: 'CE' | 'PE' | null;
    reason: string | null;
  } {
    if (cfg.tradeInstrumentType.startsWith('FUT')) {
      const c = universe[0] ?? null;
      return {
        contract: c,
        optType: null,
        reason: c ? null : 'Future not found in instrument file',
      };
    }
    if (pcr == null)
      return { contract: null, optType: null, reason: 'PCR not available yet' };

    // const optType = pcr >= 1 ? 'CE' : 'PE';
    const isBuy = cfg.side === 'BUY';
    // BUY : pcr>=1 → CE, else PE   |   SELL: pcr>=1 → PE, else CE
    const optType = pcr >= 1 === isBuy ? 'CE' : 'PE';

    // sticky strike: if a position already exists on this option side, keep trading that strike
    // const held = open.find((p) => p.optType === optType);
    // if (held) {
    //   const row = universe.find((u) => keyOf(u) === keyOf(held));
    //   if (row) return { contract: row, optType, reason: null };
    // }
    if (undLtp == null)
      return {
        contract: null,
        optType,
        reason: 'Underlying LTP not available yet',
      };

    const row = this.instruments.pickNearestStrike(universe, optType, undLtp);
    return {
      contract: row,
      optType,
      reason: row ? null : 'No option contract for trade expiry',
    };
  }

  /* ---------- JSON files ---------- */

  snapshotPath(cfg: { contractName: string; pcrExpiry: string }) {
    return path.join(
      this.DATA_DIR,
      `${cfg.contractName}_${cfg.pcrExpiry}.json`,
    );
  }

  private async writeSnapshot(cfg: PcrStrategyConfigEntity, snap: PcrSnapshot) {
    await fs.ensureDir(this.DATA_DIR);
    const file = this.snapshotPath(cfg);
    const tmp = `${file}.tmp`;
    await fs.writeJson(tmp, snap, { spaces: 2 });
    await fs.move(tmp, file, { overwrite: true }); // atomic: readers never see half a file
  }

  async readSnapshot(cfg: {
    contractName: string;
    pcrExpiry: string;
  }): Promise<PcrSnapshot | null> {
    const file = this.snapshotPath(cfg);
    return (await fs.pathExists(file)) ? fs.readJson(file) : null;
  }

  async readAllSnapshots(): Promise<PcrSnapshot[]> {
    await fs.ensureDir(this.DATA_DIR);
    const files = (await fs.readdir(this.DATA_DIR)).filter((f) =>
      f.endsWith('.json'),
    );
    return Promise.all(
      files.map((f) => fs.readJson(path.join(this.DATA_DIR, f))),
    );
  }

  /** Delete snapshot files that don't belong to any saved config. */
  private async pruneOrphanSnapshots(configs: PcrStrategyConfigEntity[]) {
    await fs.ensureDir(this.DATA_DIR);
    const keep = new Set(
      configs.map((c) => path.basename(this.snapshotPath(c))),
    );
    for (const f of await fs.readdir(this.DATA_DIR)) {
      if (!f.endsWith('.json') || keep.has(f)) continue;
      await fs.remove(path.join(this.DATA_DIR, f));
      this.logger.log(`Removed orphan PCR snapshot: ${f}`);
    }
  }

  // finding strikes around atm
  /** N strikes below + ATM + N strikes above, for both CE and PE */
  private pickStrikeWindow(
    chain: PcrInstrument[],
    ltp: number | null,
    n: number,
  ): PcrInstrument[] {
    if (ltp == null) return []; // underlying not ticking yet
    const strikes = [
      ...new Set(
        chain
          .map((r) => Number(r.strikePrice))
          .filter((s) => Number.isFinite(s)),
      ),
    ].sort((a, b) => a - b);
    if (!strikes.length) return [];

    let atm = 0;
    let best = Infinity;
    strikes.forEach((s, i) => {
      const d = Math.abs(s - ltp);
      if (d < best) {
        best = d;
        atm = i;
      }
    });
    const keep = new Set(strikes.slice(Math.max(0, atm - n), atm + n + 1));
    return chain.filter((r) => keep.has(Number(r.strikePrice)));
  }

  /** Synthetic future = K + CE - PE at the strike nearest to spot (put-call parity). */
  private syntheticUnderlying(
    chain: PcrInstrument[],
    spot: number,
    nextRequired: Set<string>,
  ): number | null {
    const byStrike = new Map<
      number,
      { ce?: PcrInstrument; pe?: PcrInstrument }
    >();
    for (const r of chain) {
      const k = Number(r.strikePrice);
      if (!Number.isFinite(k)) continue;
      const e = byStrike.get(k) ?? {};
      if (r.optType === 'CE') e.ce = r;
      else if (r.optType === 'PE') e.pe = r;
      byStrike.set(k, e);
    }

    let best: { k: number; ce: PcrInstrument; pe: PcrInstrument } | null = null;
    let bestDiff = Infinity;
    for (const [k, v] of byStrike) {
      if (!v.ce || !v.pe) continue; // need both legs at the same strike
      const d = Math.abs(k - spot);
      if (d < bestDiff) {
        bestDiff = d;
        best = { k, ce: v.ce, pe: v.pe };
      }
    }
    if (!best) return null;

    // always subscribe to both ATM legs, even if the strike window doesn't include them yet
    nextRequired.add(keyOf(best.ce));
    nextRequired.add(keyOf(best.pe));

    const c = this.ticks.get(keyOf(best.ce))?.lp;
    const p = this.ticks.get(keyOf(best.pe))?.lp;
    if (!(c && c > 0) || !(p && p > 0)) return null; // no live price on a leg yet

    return Number((best.k + c - p).toFixed(2));
  }

  // new helper to list out pcr strikes used in the snapshot
  /** Lists which CE/PE strikes were used for the PCR sums, with their current OI. */
  private describeStrikes(
    chain: PcrInstrument[],
    undLtp: number | null,
    ignoreRound: number, // <-- new
    useChange: boolean, // <-- new
  ): {
    atmStrike: number | null;
    callCount: number;
    putCount: number;
    strikes: PcrStrikeUsed[];
  } {
    const byStrike = new Map<number, PcrStrikeUsed>();
    let callCount = 0;
    let putCount = 0;

    for (const r of chain) {
      const k = Number(r.strikePrice);
      if (!Number.isFinite(k)) continue;
      // const row = byStrike.get(k) ?? { strike: k, ce: null, pe: null };
      const row = byStrike.get(k) ?? {
        strike: k,
        pcr: null,
        ce: null,
        pe: null,
      };

      const tick = this.ticks.get(keyOf(r));
      // const v = this.oiValue(tick, useChange);
      const v = this.oiValue(tick, useChange, keyOf(r)); // was: this.oiValue(tick, useChange)
      const leg = {
        tradingSymbol: r.tradingSymbol,
        token: r.token,
        oi: isRoundStrike(k, ignoreRound) ? 0 : v, // value used for PCR
        totalOi: tick?.oi ?? null, // raw
        // poi: tick?.poi ?? null, // raw
        poi: this.effectivePoi(keyOf(r), tick) ?? null, // was: tick?.poi ?? null
        ltp: tick?.lp ?? null,
      };
      if (r.optType === 'CE') {
        row.ce = leg;
        callCount++;
      } else if (r.optType === 'PE') {
        row.pe = leg;
        putCount++;
      }
      byStrike.set(k, row);
    }

    // const strikes = [...byStrike.values()].sort((a, b) => a.strike - b.strike);
    const strikes = [...byStrike.values()]
      .map((s) => {
        const callOi = s.ce?.oi ?? 0;
        const putOi = s.pe?.oi ?? 0;
        return {
          ...s,
          // pcr: callOi > 0 ? Number((putOi / callOi).toFixed(4)) : null,
          // pcr:
          //   useChange && (s.ce?.oi == null || s.pe?.oi == null)
          //     ? null // missing data must not be read as "no change"
          //     : this.calcPcr(callOi, putOi, useChange),
          // pcr: (useChange ? callOi !== 0 : callOi > 0)
          //   ? Number((putOi / callOi).toFixed(4))
          //   : null,

          pcr:
            useChange && (s.ce?.oi == null || s.pe?.oi == null)
              ? null // missing data must not be read as "no change"
              : this.calcPcr(callOi, putOi, useChange),
        };
      })
      .sort((a, b) => a.strike - b.strike);

    let atmStrike: number | null = null;
    if (undLtp != null && strikes.length) {
      atmStrike = strikes.reduce((best, s) =>
        Math.abs(s.strike - undLtp) < Math.abs(best.strike - undLtp) ? s : best,
      ).strike;
    }

    return { atmStrike, callCount, putCount, strikes };
  }

  /** OI value used for PCR. Returns null when the needed fields haven't arrived yet. */
  // private oiValue(
  //   t: { oi?: number; poi?: number } | undefined,
  //   useChange: boolean,
  // ): number | null {
  //   if (!t) return null;
  //   if (!useChange) return t.oi ?? 0; // old behaviour
  //   if (t.oi === undefined || t.poi === undefined) return null; // need both
  //   return t.oi - t.poi; // 120000 - 100000 = 20000
  // }

  /** POI: websocket value if > 0, else the cached 09:15 candle OI, else whatever the websocket had */
  private effectivePoi(
    key: string,
    t: { poi?: number } | undefined,
  ): number | undefined {
    if (t?.poi !== undefined && t.poi > 0) return t.poi;
    return this.poi.get(key) ?? t?.poi; // no fallback found: leave as it is
  }

  /** Strikes (either leg) that can never give a usable OI value: dropped from PCR. */
  private unusableStrikes(
    chain: PcrInstrument[],
    useChange: boolean,
  ): Set<number> {
    const bad = new Set<number>();
    for (const r of chain) {
      const key = keyOf(r);
      const t = this.ticks.get(key);
      if (!t) continue; // no tick yet = unknown, keep (coverage handles it)

      const noOi = !((t.oi ?? 0) > 0); // feed is live but carries no OI
      const hasPrev = useChange && (this.effectivePoi(key, t) ?? 0) > 0;

      if (noOi && !hasPrev)
        bad.add(Number(r.strikePrice)); // checked BEFORE any POI lookup
      else if (useChange && !hasPrev && this.poi.isDead(key))
        bad.add(Number(r.strikePrice));
    }
    return bad;
  }

  /** OI value used for PCR. Returns null when the needed fields haven't arrived yet. */
  private oiValue(
    t: { oi?: number; poi?: number } | undefined,
    useChange: boolean,
    key: string,
  ): number | null {
    if (!t) return null;
    if (!useChange) return t.oi ?? 0; // old behaviour
    const poi = this.effectivePoi(key, t);
    if (t.oi === undefined || poi === undefined) return null; // need both
    return t.oi - poi;
  }

  /** PCR from summed call/put values. In change mode it also handles unwinding (negative) sides. */
  private calcPcr(
    callOi: number,
    putOi: number,
    useChange: boolean,
  ): number | null {
    const r = (v: number) => Number(v.toFixed(4));
    if (!useChange) return callOi > 0 ? r(putOi / callOi) : null; // net mode unchanged

    const cap = Number(this.env.get('PCR_CHANGE_CAP') ?? 5);
    if (callOi > 0) return r(putOi / callOi); // puts unwinding gives a negative value, which is bearish
    // if (callOi > 0) return Math.min(r(putOi / callOi), cap);

    if (putOi > 0) return cap; // calls unwinding (or flat) + puts building: bullish extreme
    return null; // both unwinding, or nothing changed: no signal
  }
}
