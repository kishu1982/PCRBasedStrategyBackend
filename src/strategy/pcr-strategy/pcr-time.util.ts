const IST_MS = 330 * 60 * 1000;

/** 'HH:MM:SS' -> seconds since midnight, or null if missing/invalid */
export const hmsToSec = (s?: string | null): number | null => {
  const m = /^(\d{2}):(\d{2}):(\d{2})$/.exec(String(s ?? '').trim());
  return m ? Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]) : null;
};

export const istSecondsNow = (): number => {
  const ist = new Date(Date.now() + IST_MS);
  return (
    ist.getUTCHours() * 3600 + ist.getUTCMinutes() * 60 + ist.getUTCSeconds()
  );
};

/** true when start <= now(IST) < stop. A missing bound means no limit on that side. */
export const isTradingWindowOpen = (
  start?: string | null,
  stop?: string | null,
): boolean => {
  const s = hmsToSec(start);
  const e = hmsToSec(stop);
  const now = istSecondsNow();
  if (s != null && now < s) return false;
  if (e != null && now >= e) return false;
  return true;
};
