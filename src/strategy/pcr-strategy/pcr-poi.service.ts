import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import * as fs from 'fs-extra';
import * as path from 'path';
import { MarketService } from 'src/market/market.service';

/*
Fallback for previous open interest (POI) when the websocket sends 0 / nothing.
Uses the OI of the first 1-minute candle of the day (09:15 NSE/BSE, 09:00 MCX).
Values are cached in memory and in data/pcrStrategy/OIdataCollection/<IST date>.json,
so each token is pulled from the API at most once a day.
*/

const IST_MS = 330 * 60 * 1000;
const DAY_MS = 86_400_000;
const GAP_MS = 300; // pause between API calls
const RETRY_MS = 60_000; // don't retry the same token sooner than this
const MAX_TRIES = 3; // empty answers allowed before a token is marked dead for the day
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

interface TokenRef {
  exchange: string;
  token: string;
}

@Injectable()
export class PcrPoiService implements OnModuleInit {
  private readonly logger = new Logger(PcrPoiService.name);
  private readonly DIR = path.join(
    process.cwd(),
    'data',
    'pcrStrategy',
    'OIdataCollection',
  );

  private day = '';
  private fileLoaded = false;
  private draining = false;
  private readonly cache = new Map<string, number>(); // "NFO|42745" -> first-candle OI
  private readonly lastTry = new Map<string, number>();
  private readonly queued = new Set<string>();
  private queue: TokenRef[] = [];

  private readonly fails = new Map<string, number>(); // key -> empty answers so far
  private readonly dead = new Set<string>(); // keys with no OI data today

  constructor(private readonly market: MarketService) {}

  async onModuleInit() {
    this.rollDay();
    await this.loadFile().catch((e) =>
      this.logger.error(`POI file load failed: ${e?.message}`),
    );
  }

  /* ---------- public API ---------- */

  /** Cached POI for "EXCH|TOKEN", or undefined if we don't have it (yet). */
  get(key: string): number | undefined {
    if (this.day !== this.istDate()) return undefined; // cache is from a previous day
    return this.cache.get(key);
  }

  /** Queue API pulls for tokens not in cache. Returns immediately (fire and forget). */
  ensure(rows: TokenRef[]): void {
    this.rollDay();
    const now = Date.now();
    for (const r of rows) {
      const key = `${r.exchange}|${r.token}`;
      if (this.dead.has(key)) continue;
      if (this.cache.has(key) || this.queued.has(key)) continue;
      if (now - (this.lastTry.get(key) ?? 0) < RETRY_MS) continue;
      if (!this.isReady(r.exchange)) continue;
      this.queued.add(key);
      this.queue.push(r);
    }
    if (this.queue.length) void this.drain();
  }

  /** True when this token returned no OI MAX_TRIES times today. */
  isDead(key: string): boolean {
    return this.day === this.istDate() && this.dead.has(key);
  }
  /* ---------- internals ---------- */

  private async drain() {
    if (this.draining) return;
    this.draining = true;
    let dirty = false;
    try {
      await this.loadFile(); // file values first, so we don't call the API for them
      while (this.queue.length) {
        const r = this.queue.shift()!;
        const key = `${r.exchange}|${r.token}`;
        this.queued.delete(key);
        if (this.cache.has(key)) continue;

        this.lastTry.set(key, Date.now());
        // const oi = await this.fetchFirstCandleOi(r.exchange, r.token);
        // if (oi != null && oi > 0) {
        //   this.cache.set(key, oi);
        //   dirty = true;
        // }
        const oi = await this.fetchFirstCandleOi(r.exchange, r.token);
        if (oi != null && oi > 0) {
          this.cache.set(key, oi);
          this.fails.delete(key);
          dirty = true;
        } else if (oi === 0) {
          // API answered but there is no OI: count it. (null = API error, not counted)
          const n = (this.fails.get(key) ?? 0) + 1;
          this.fails.set(key, n);
          if (n >= MAX_TRIES) {
            this.dead.add(key);
            this.logger.warn(
              `POI ${key}: no OI after ${n} tries, marked dead for today`,
            );
          }
        }
        await sleep(GAP_MS);
      }
    } catch (e: any) {
      this.logger.error(`POI drain failed: ${e?.message}`);
    } finally {
      if (dirty) await this.persist().catch(() => undefined);
      this.draining = false;
    }
  }

  /** OI of the earliest 1-minute candle today, or null. */
  private async fetchFirstCandleOi(
    exchange: string,
    token: string,
  ): Promise<number | null> {
    try {
      const res: any = await this.market.getTimePriceSeries({
        exchange,
        token,
        starttime: String(this.dayStartEpoch()),
        endtime: String(Math.floor(Date.now() / 1000)),
        interval: '1',
      });

      // real API failure (not just "no data") -> don't count as a miss
      if (
        res?.stat === 'Not_Ok' &&
        !String(res?.emsg ?? '')
          .toLowerCase()
          .includes('no data')
      ) {
        return null;
      }

      const rows: any[] = Array.isArray(res)
        ? res
        : Array.isArray(res?.data)
          ? res.data
          : [];
      // API returns newest first; sort ascending and take the first candle with OI
      const first = rows
        .filter((c) => c?.stat === 'Ok' && Number(c.oi) > 0)
        .sort((a, b) => Number(a.ssboe) - Number(b.ssboe))[0];
      if (!first) return 0; // answered, but no OI
      this.logger.debug(
        `POI ${exchange}|${token} = ${first.oi} (candle ${first.time})`,
      );
      return Number(first.oi);
    } catch (e: any) {
      this.logger.warn(`POI fetch failed ${exchange}|${token}: ${e?.message}`);
      return null;
    }
  }

  private file() {
    return path.join(this.DIR, `${this.day}.json`);
  }

  private async loadFile() {
    if (this.fileLoaded) return;
    await fs.ensureDir(this.DIR);
    const f = this.file();
    if (await fs.pathExists(f)) {
      const obj = await fs.readJson(f).catch(() => ({}));
      for (const [k, v] of Object.entries(obj)) {
        if (Number(v) > 0) this.cache.set(k, Number(v));
      }
    }
    // keep only today's file
    for (const name of await fs.readdir(this.DIR)) {
      if (name.endsWith('.json') && name !== `${this.day}.json`) {
        await fs.remove(path.join(this.DIR, name));
      }
    }
    this.fileLoaded = true;
  }

  private async persist() {
    await fs.ensureDir(this.DIR);
    const f = this.file();
    const tmp = `${f}.tmp`;
    await fs.writeJson(tmp, Object.fromEntries(this.cache), { spaces: 2 });
    await fs.move(tmp, f, { overwrite: true });
  }

  /** new IST day: drop yesterday's cache */
  private rollDay() {
    const today = this.istDate();
    if (today === this.day) return;
    this.day = today;
    this.cache.clear();
    this.lastTry.clear();
    this.queued.clear();
    this.fails.clear();
    this.dead.clear();
    this.queue = [];
    this.fileLoaded = false;
  }

  private istDate() {
    return new Date(Date.now() + IST_MS).toISOString().slice(0, 10);
  }

  /** epoch seconds of today's 00:00 IST */
  private dayStartEpoch() {
    return (
      (Math.floor((Date.now() + IST_MS) / DAY_MS) * DAY_MS - IST_MS) / 1000
    );
  }

  /** only pull once the first candle of the day has closed (open + 1 min) */
  private isReady(exchange: string) {
    const ist = new Date(Date.now() + IST_MS);
    const dow = ist.getUTCDay();
    if (dow === 0 || dow === 6) return false;
    const mins = ist.getUTCHours() * 60 + ist.getUTCMinutes();
    const open = exchange === 'MCX' ? 540 : 555;
    return mins >= open + 1;
  }
}
