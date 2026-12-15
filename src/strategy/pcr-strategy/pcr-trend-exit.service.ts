import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PcrStrategyConfigService } from './pcr-strategy-config.service';
import { PcrCalculationService } from './pcr-calculation.service';
import { PcrExecutionService } from './pcr-execution.service';

/*
Every 5s: for configs with exitOppositeEnabled + priceLevel > 0, times how long the underlying LTP
stays on one side of the level. Once it has stayed there for exitSustainMinutes:
  above level -> exit bearish positions,  below level -> exit bullish positions

Behaviour to know about
Timer resets: it restarts when price crosses the level, when you edit priceLevel, when the config goes inactive, when the snapshot is stale (over 30s old), or when LTP is exactly on the level. A server restart also resets it. I chose this on purpose so it never exits on unverified data.
Retries: once the timer has elapsed, it re-checks every 30s while the condition holds. A failed exit is retried, and a position that somehow reappears on the wrong side is closed again. If there is nothing to exit, nothing is cancelled or placed.
Synthetic underlying: if PCR_USE_SYNTHETIC_UNDERLYING=true, the price compared is the synthetic future, the same as in your price gate.
Session and execution flags:
Exits only run inside the exchange session.
They respect PCR_EXECUTION_ENABLED; when it is off you get a DRY_RUN log line and a lastExecution entry marked trendExit: true.

*/

interface SideState {
  zone: 'ABOVE' | 'BELOW';
  level: number;
  since: number; // ms timestamp when price first went to this side
  lastTry: number; // last time an exit was attempted (retry throttle)
}

@Injectable()
export class PcrTrendExitService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PcrTrendExitService.name);
  private timer: NodeJS.Timeout | null = null;
  private scanning = false;
  private readonly state = new Map<string, SideState>();

  private readonly SCAN_MS = 5_000;
  private readonly RETRY_MS = 30_000; // while the condition holds, re-check/retry at most this often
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

  private async scan() {
    if (this.scanning) return;
    this.scanning = true;
    try {
      const configs = await this.configService.getActiveConfigs();
      const activeIds = new Set(configs.map((c) => String(c.id)));
      for (const id of this.state.keys())
        if (!activeIds.has(id)) this.state.delete(id); // deactivated/deleted: forget the timer

      const now = Date.now();
      for (const c of configs) {
        const id = String(c.id);
        const level = Number(c.priceLevel ?? 0);
        const sustainMs = Number(c.exitSustainMinutes ?? 3) * 60_000;

        // feature off or not configured: no timer
        if (
          c.exitOppositeEnabled !== true ||
          !(level > 0) ||
          !(sustainMs > 0)
        ) {
          this.state.delete(id);
          continue;
        }

        // only trust a fresh snapshot with a live underlying price, otherwise restart the timer
        const snap = await this.calc.readSnapshot(c);
        const ltp = snap?.underlying?.ltp;
        const fresh =
          !!snap &&
          now - new Date(snap.updatedAt).getTime() <= this.MAX_SNAPSHOT_AGE_MS;
        if (!fresh || ltp == null) {
          this.state.delete(id);
          continue;
        }

        const zone: 'ABOVE' | 'BELOW' | null =
          ltp > level ? 'ABOVE' : ltp < level ? 'BELOW' : null;
        if (!zone) {
          this.state.delete(id); // exactly on the level is not "sustained" on either side
          continue;
        }

        let s = this.state.get(id);
        if (!s || s.zone !== zone || s.level !== level) {
          // crossed the level (or level was edited): start a new timer
          this.state.set(id, { zone, level, since: now, lastTry: 0 });
          continue;
        }

        if (now - s.since < sustainMs) continue; // not sustained long enough yet
        if (now - s.lastTry < this.RETRY_MS) continue;

        const trend = zone === 'ABOVE' ? 'BEARISH' : 'BULLISH';
        const res = await this.execution.closeBySide(id, trend);
        if (res.status !== 'SKIPPED') s.lastTry = now; // skipped = try again next scan

        if (res.status !== 'NOOP' && res.status !== 'SKIPPED')
          this.logger.warn(
            `PCR ${c.contractName}: underlying ${ltp} ${zone} ${level} for ${Math.round((now - s.since) / 1000)}s -> exit ${trend}: ${res.status}`,
          );
      }
    } finally {
      this.scanning = false;
    }
  }
}
