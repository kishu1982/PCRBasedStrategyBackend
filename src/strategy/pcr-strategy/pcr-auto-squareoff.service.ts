import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
} from '@nestjs/common';
import { PcrStrategyConfigService } from './pcr-strategy-config.service';
import { PcrExecutionService } from './pcr-execution.service';
import { isSquareOffDue, istNow } from './pcr-squareoff.util';

const RETRY_MS = 10_000; // time given to LMT close orders before re-pricing

@Injectable()
export class PcrAutoSquareOffService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(PcrAutoSquareOffService.name);
  private timer: NodeJS.Timeout | null = null;
  private running = false;
  private readonly done = new Map<string, string>(); // id -> date|time
  private readonly nextTry = new Map<string, number>();

  constructor(
    private readonly configService: PcrStrategyConfigService,
    private readonly exec: PcrExecutionService,
  ) {}

  onModuleInit() {
    this.timer = setInterval(() => {
      this.tick().catch((e) =>
        this.logger.error(`Auto square-off tick failed: ${e?.message}`),
      );
    }, 1000);
  }

  onModuleDestroy() {
    if (this.timer) clearInterval(this.timer);
  }

  private async tick() {
    if (this.running) return;
    this.running = true;
    try {
      for (const c of await this.configService.getActiveConfigs()) {
        if (!isSquareOffDue(c)) continue;

        const id = String(c.id);
        const key = `${istNow().date}|${c.autoSquareOffTime}`;
        if (this.done.get(id) === key) continue;
        if (Date.now() < (this.nextTry.get(id) ?? 0)) continue;

        try {
          const res = await this.exec.closeBySide(id, 'ALL');
          if (res.status === 'NOOP' || res.status === 'DRY_RUN') {
            this.done.set(id, key); // flat (or dry run): finished for today
            this.logger.log(
              `PCR ${c.contractName}: auto square-off done (${res.status})`,
            );
          } else if (res.status !== 'SKIPPED') {
            // EXECUTED = orders placed, not necessarily filled: verify again
            this.nextTry.set(id, Date.now() + RETRY_MS);
          }
        } catch (e: any) {
          this.nextTry.set(id, Date.now() + RETRY_MS);
          this.logger.error(
            `PCR ${c.contractName}: auto square-off failed: ${e?.message}`,
          );
        }
      }
    } finally {
      this.running = false;
    }
  }
}
