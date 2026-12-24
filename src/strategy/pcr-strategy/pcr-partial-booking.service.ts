import { Injectable, Logger } from '@nestjs/common';
import * as fs from 'fs-extra';
import * as path from 'path';
import { MarketService } from 'src/market/market.service';
import { PcrStrategyConfigEntity } from './entities/pcr-strategy-config.entity';
import { PcrPosition } from './pcr-strategy.types';

/*
Partial booking: when price runs far beyond priceLevel in the trade's favour, cap the
trades per side (without touching the config). Unlock when flat or price returns to the level.


 High-Level Flow

Every ~10 seconds, your main trading engine calls evaluate(). The logic splits into two paths depending on whether a lock already exists on disk:
1. Validation Check: Is the partial booking feature enabled, strategy ACTIVE, maxTrades > 1, and priceLevel > 0? If no → delete any lock and exit.
2. Broker Health Check: If the broker API failed to fetch positions (!positionsOk), do nothing and return the existing lock state safely.
3. Path A — Lock ALREADY Exists:
	• Are positions closed? If no open positions match the locked trend for 3 consecutive cycles (~30 seconds), unlock and exit.
	• Did config change? If you updated priceLevel or lockMaxQuantityPercent in the database, update the lock file.
	• Did price pull back? Check live price (ltp) and recent 1-minute candles. If price touched or crossed back over priceLevel, unlock and exit.
4. Path B — NO Lock Exists:
	• Check every open position's trend (BULLISH or BEARISH).
	• Calculate if the price moved beyond priceLevel by more than farPercentage.
	• If yes → create a lock JSON file on disk capping lockedMaxTrades and return it.

*/

export type PcrTrend = 'BULLISH' | 'BEARISH';

export interface PcrPartialLock {
  trend: PcrTrend;
  lockedMaxTrades: number;
  priceLevel: number;
  lockedAt: string;
}

@Injectable()
export class PcrPartialBookingService {
  private readonly logger = new Logger(PcrPartialBookingService.name);
  // NOT inside data/pcrStrategy: that folder's *.json files are pruned and read as snapshots
  private readonly DIR = path.join(process.cwd(), 'data', 'pcrStrategyLock');
  private readonly lastCandleCheck = new Map<string, number>(); // configId -> minute
  private readonly flatCount = new Map<string, number>(); // configId -> empty cycles

  private file(id: string) {
    return path.join(this.DIR, `${id}.json`);
  }

  async getLock(id: string): Promise<PcrPartialLock | null> {
    try {
      return (await fs.pathExists(this.file(id)))
        ? await fs.readJson(this.file(id))
        : null;
    } catch (e: any) {
      this.logger.error(`Read lock failed ${id}: ${e?.message}`);
      return null;
    }
  }

  private async saveLock(id: string, lock: PcrPartialLock) {
    await fs.ensureDir(this.DIR);
    await fs.writeJson(this.file(id), lock, { spaces: 2 });
  }

  private async clearLock(id: string, why: string) {
    if (!(await fs.pathExists(this.file(id)))) return;
    await fs.remove(this.file(id));
    this.lastCandleCheck.delete(id);
    this.flatCount.delete(id); // additional: reset flat count when lock is cleared
    this.logger.log(`Partial booking unlocked (${id}): ${why}`);
  }

  private trendOf(cfg: PcrStrategyConfigEntity, p: PcrPosition): PcrTrend {
    const isOpt = cfg.tradeInstrumentType.startsWith('OPT');
    const bullish = isOpt
      ? (p.optType === 'CE') === p.netQty > 0 // long CE / short PE
      : p.netQty > 0;
    return bullish ? 'BULLISH' : 'BEARISH';
  }

  /** Called every cycle. Returns the lock in force (or null). */
  async evaluate(args: {
    cfg: PcrStrategyConfigEntity;
    positionsOk: boolean;
    openPositions: PcrPosition[];
    und: { exchange: string; token: string } | null;
    ltp: number | null;
  }): Promise<PcrPartialLock | null> {
    const { cfg, positionsOk, openPositions, und, ltp } = args;
    const id = String(cfg.id);
    const maxTrades = cfg.maxTradesPerSide ?? 5;
    const level = Number(cfg.priceLevel ?? 0);

    if (
      cfg.enablePartialBookingLogic !== true ||
      cfg.status !== 'ACTIVE' ||
      maxTrades <= 1 ||
      !(level > 0)
    ) {
      await this.clearLock(id, 'feature off or not applicable');
      return null;
    }

    const lock = await this.getLock(id);
    // never lock or unlock on a broker API failure
    if (!positionsOk) return lock;

    const pct = Number(cfg.lockMaxQuantityPercent ?? 50);
    const lockedMaxTrades = Math.max(1, Math.floor((maxTrades * pct) / 100));
    const open = new Set(openPositions.map((p) => this.trendOf(cfg, p)));

    if (lock) {
      if (!open.has(lock.trend)) {
        const n = (this.flatCount.get(id) ?? 0) + 1;
        this.flatCount.set(id, n);
        if (n < 3) return lock; // about 30s of confirmed flat
        await this.clearLock(
          id,
          `no open ${lock.trend} positions for ${n} cycles`,
        );
        return null;
      }
      this.flatCount.delete(id);

      let dirty = false;
      if (lock.priceLevel !== level) {
        this.logger.log(
          `Partial lock level moved (${id}): ${lock.priceLevel} -> ${level}`,
        );
        lock.priceLevel = level;
        lock.lockedAt = new Date().toISOString(); // ignore candles from before the change
        dirty = true;
      }
      if (await this.touchedLevel(id, lock, und, ltp)) {
        await this.clearLock(
          id,
          `price returned to level ${level}, ltp ${ltp}`,
        );
        return null;
      }
      if (lock.lockedMaxTrades !== lockedMaxTrades) {
        lock.lockedMaxTrades = lockedMaxTrades;
        dirty = true;
      }
      if (dirty) await this.saveLock(id, lock);
      return lock;
    }

    if (ltp == null) return null;
    const farPct = Number(cfg.farPercentage ?? 0.16);
    const distance = (level * farPct) / 100; // 25000 * 0.16% = 40

    for (const trend of open) {
      const move = trend === 'BULLISH' ? ltp - level : level - ltp;
      if (move <= distance) continue;
      const created: PcrPartialLock = {
        trend,
        lockedMaxTrades,
        priceLevel: level,
        lockedAt: new Date().toISOString(),
      };
      await this.saveLock(id, created);
      this.logger.log(
        `Partial booking LOCKED ${cfg.contractName} ${trend}: ltp ${ltp}, level ${level}, ` +
          `moved ${move.toFixed(2)} > ${distance.toFixed(2)}, max trades ${maxTrades} -> ${lockedMaxTrades}`,
      );
      return created;
    }
    return null;
  }

  /** Once a minute: did a 1-min candle that started after the lock touch the level? */
  private async touchedLevel(
    id: string,
    lock: PcrPartialLock,
    und: { exchange: string; token: string } | null,
    ltp: number | null,
  ): Promise<boolean> {
    const bull = lock.trend === 'BULLISH';
    const level = lock.priceLevel;

    // live price already back at the level
    if (ltp != null && ltp > 0 && (bull ? ltp <= level : ltp >= level))
      return true;

    if (!und) return false;

    const minute = Math.floor(Date.now() / 60_000);
    if (this.lastCandleCheck.get(id) === minute) return false;
    this.lastCandleCheck.set(id, minute);

    const now = Math.floor(Date.now() / 1000);
    // skip the candle in which we locked: its low/high can include prices from before the move
    const from =
      (Math.floor(new Date(lock.lockedAt).getTime() / 60_000) + 1) * 60;

    try {
      let timer: NodeJS.Timeout | undefined;
      const res: any = await Promise.race([
        this.market.getTimePriceSeries({
          exchange: und.exchange,
          token: und.token,
          starttime: String(now - 300),
          endtime: String(now),
          interval: '1',
        }),
        // a hung API call must not stall the 10s PCR cycle
        new Promise((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), 5000);
        }),
      ]).finally(() => clearTimeout(timer));

      if (!Array.isArray(res)) return false;
      return res.some((c: any) => {
        if (c?.stat !== 'Ok' || Number(c.ssboe) < from) return false;
        const v = Number(bull ? c.intl : c.inth);
        return v > 0 && (bull ? v <= level : v >= level);
      });
    } catch (e: any) {
      this.logger.warn(`Partial booking candle check failed: ${e?.message}`);
      return false; // keep the lock, retry next minute
    }
  }

  constructor(private readonly market: MarketService) {}
}
