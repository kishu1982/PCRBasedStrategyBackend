import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PcrStrategyConfigService } from './pcr-strategy-config.service';
import { PcrCalculationService } from './pcr-calculation.service';
import { PcrExecutionService } from './pcr-execution.service';
import { trendExitStatus } from './pcr-trend-status';

/*
Every 5s: for ACTIVE configs with exitOppositeEnabled + priceLevel > 0, times how long the underlying
stays on one side of the level. After exitSustainMinutes:
  above level -> exit bearish positions,  below level -> exit bullish positions
The timer restarts on a level cross, level edit, stale data, LTP exactly on the level or server restart.
While the condition holds after that, it re-checks every 30s.
*/

interface SideState {
  zone: 'ABOVE' | 'BELOW';
  level: number;
  since: number; // when price first went to this side
  lastTry: number; // last exit attempt (retry throttle)
  lastResult?: string;
  lastReason?: string;
}

@Injectable()
export class PcrTrendExitService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PcrTrendExitService.name);
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;
  private readonly state = new Map<string, SideState>();
  private readonly lastMsg = new Map<string, string>();

  private readonly SCAN_MS = 5_000;
  private readonly RETRY_MS = 30_000;
  private readonly MAX_SNAPSHOT_AGE_MS = 30_000;

  constructor(
    private readonly configService: PcrStrategyConfigService,
    private readonly calc: PcrCalculationService,
    private readonly execution: PcrExecutionService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      void this.scan().catch((e) =>
        this.logger.error(`PCR trend-exit scan failed: ${e?.message}`),
      );
    }, this.SCAN_MS);
  }
  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  /** logs only when the event changes, so a 5s loop doesn't flood the log */
  private say(id: string, key: string, msg: string) {
    if (this.lastMsg.get(id) === key) return;
    this.lastMsg.set(id, key);
    this.logger.warn(msg);
  }

  private async scan() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const configs = await this.configService.getActiveConfigs();
      const activeIds = new Set(configs.map((c) => String(c.id)));

      // forget deactivated or deleted configs
      for (const id of this.state.keys())
        if (!activeIds.has(id)) this.state.delete(id);
      for (const id of trendExitStatus.keys())
        if (!activeIds.has(id)) trendExitStatus.delete(id);

      const now = Date.now();
      for (const c of configs) {
        const id = String(c.id);
        try {
          const level = Number(c.priceLevel ?? 0);
          const sustainMs = Number(c.exitSustainMinutes ?? 3) * 60_000;
          const tag = `PCR trend-exit ${c.contractName}`;

          if (
            c.exitOppositeEnabled !== true ||
            !(level > 0) ||
            !(sustainMs > 0)
          ) {
            this.state.delete(id);
            trendExitStatus.delete(id);
            continue;
          }

          const snap = await this.calc.readSnapshot(c);
          const ltp = snap?.underlying?.ltp;
          const age = snap ? now - new Date(snap.updatedAt).getTime() : null;
          if (
            age == null ||
            !(age <= this.MAX_SNAPSHOT_AGE_MS) ||
            ltp == null
          ) {
            this.state.delete(id);
            trendExitStatus.set(id, { state: 'NO_DATA', level, ltp });
            this.say(
              id,
              'nodata',
              `${tag}: timer reset, no fresh data (ageMs=${age}, ltp=${ltp})`,
            );
            continue;
          }

          const zone = ltp > level ? 'ABOVE' : ltp < level ? 'BELOW' : null;
          if (!zone) {
            this.state.delete(id);
            trendExitStatus.set(id, { state: 'ON_LEVEL', level, ltp });
            this.say(
              id,
              'onlevel',
              `${tag}: timer reset, ltp ${ltp} is on level`,
            );
            continue;
          }

          // check if there are any positions to exit on this side
          const trend = zone === 'ABOVE' ? 'BEARISH' : 'BULLISH';
          const hasTarget =
            snap!.positionsOk === false || // positions unknown: keep the timer
            snap!.openPositions.some((p) => {
              const bullish = p.optType
                ? (p.optType === 'CE') === p.netQty > 0
                : p.netQty > 0;
              return bullish === (trend === 'BULLISH');
            });
          if (!hasTarget) {
            this.state.delete(id);
            trendExitStatus.set(id, {
              state: 'NO_POSITION',
              zone,
              trendToExit: trend,
              level,
              ltp,
            });
            this.say(
              id,
              `nopos-${zone}`,
              `${tag}: no ${trend} position, timer idle`,
            );
            continue;
          }

          // start or continue the timer
          let s = this.state.get(id);
          if (!s || s.zone !== zone) {
            s = { zone, level, since: now, lastTry: 0 };
            this.state.set(id, s);
            this.say(
              id,
              `start-${zone}-${now}`,
              `${tag}: timer started, ltp ${ltp} ${zone} ${level}`,
            );
          }

          const due = now - s.since >= sustainMs;

          if (due && now - s.lastTry >= this.RETRY_MS) {
            // visible in the JSON if the call below hangs
            trendExitStatus.set(id, {
              state: 'DUE',
              zone,
              trendToExit: trend,
              level,
              ltp,
              since: new Date(s.since).toISOString(),
              exitAt: new Date(s.since + sustainMs).toISOString(),
              lastResult: 'TRYING',
            });

            let result: string;
            let reason: string;
            try {
              const res = await this.execution.closeBySide(id, trend);
              if (res.status !== 'SKIPPED') s.lastTry = now;
              result = res.status;
              reason =
                res.reason ??
                res.orders
                  .map(
                    (o: any) =>
                      `${o.side} ${o.quantity} ${o.tradingSymbol}: ${o.error ?? o.orderNo ?? 'planned'}`,
                  )
                  .join('; ');
            } catch (e: any) {
              s.lastTry = now;
              result = 'FAILED';
              reason = e?.message ?? String(e);
            }

            s.lastResult = result;
            s.lastReason = reason;
            this.say(
              id,
              `exit-${trend}-${result}-${reason}`,
              `${tag}: ltp ${ltp} ${zone} ${level} -> exit ${trend}: ${result} ${reason}`,
            );
          }

          trendExitStatus.set(id, {
            state: due ? 'DUE' : 'COUNTING',
            zone,
            trendToExit: trend,
            level,
            ltp,
            since: new Date(s.since).toISOString(),
            exitAt: new Date(s.since + sustainMs).toISOString(),
            lastResult: s.lastResult,
            lastReason: s.lastReason,
          });
        } catch (e: any) {
          this.logger.error(
            `PCR trend-exit ${c.contractName} failed: ${e?.message}`,
          );
        }
      }
    } finally {
      this.scanning = false;
    }
  }
}
