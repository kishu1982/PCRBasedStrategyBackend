export interface TrendExitStatus {
  state: 'NO_DATA' | 'ON_LEVEL' | 'NO_POSITION' | 'COUNTING' | 'DUE';
  zone?: 'ABOVE' | 'BELOW';
  trendToExit?: 'BULLISH' | 'BEARISH';
  level: number;
  ltp?: number | null;
  since?: string;
  exitAt?: string;
  lastResult?: string;
  lastReason?: string;
}

export const trendExitStatus = new Map<string, TrendExitStatus>();

export function getTrendExitStatus(id: string) {
  const s = trendExitStatus.get(id);
  if (!s) return null;
  const remainingSeconds = s.exitAt
    ? Math.max(0, Math.ceil((Date.parse(s.exitAt) - Date.now()) / 1000))
    : null;
  return { ...s, remainingSeconds };
}
