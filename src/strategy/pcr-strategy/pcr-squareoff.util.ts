//This is kept apart from the service to avoid a circular import with PcrExecutionService.

import { PcrStrategyConfigEntity } from './entities/pcr-strategy-config.entity';

const IST_MS = 330 * 60 * 1000;

export function istNow() {
  const iso = new Date(Date.now() + IST_MS).toISOString();
  return { date: iso.slice(0, 10), time: iso.slice(11, 19) }; // HH:MM:SS IST
}

export function isSquareOffDue(c: PcrStrategyConfigEntity): boolean {
  return (
    c.enableAutoSquareOff === true &&
    !!c.autoSquareOffTime &&
    istNow().time >= c.autoSquareOffTime
  );
}
