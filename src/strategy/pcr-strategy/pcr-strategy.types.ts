//Shared types (PcrInstrument, PcrPosition, PcrSnapshot)

import type { getTrendExitStatus } from './pcr-trend-status';

export interface PcrInstrument {
  exchange: string;
  token: string;
  symbol: string;
  tradingSymbol: string;
  expiry: string;
  instrument: string;
  optType: 'CE' | 'PE' | null;
  strikePrice: number | null;
  lotSize: number | null;
}

export interface PcrPosition {
  exchange: string;
  token: string;
  tradingSymbol: string;
  optType: 'CE' | 'PE' | null;
  lotSize: number;
  netQty: number;
  netLots: number;
  avgPrice: number;
  ltp: number;
  pnl: number;
}

export interface PcrSnapshot {
  configId: string;
  contractName: string;
  pcrExchange: string;
  pcrExpiry: string;
  strategyActive: boolean;
  side: string;
  timeframeMinutes: number;
  underlying: {
    exchange: string;
    token: string;
    ltp: number | null;
    spotLtp?: number | null;
    source?: 'SPOT' | 'SYNTHETIC';
  } | null;
  totalCallOi: number;
  totalPutOi: number;
  pcr: number | null;
  useOiChange: boolean;
  // pcrStartLevel: number;
  pcrBullishStartLevel: number;
  pcrBearishStartLevel: number;
  // pcrStep: number;
  pcrBullishStep: number;
  pcrBearishStep: number;
  maxTradesPerSide: number; // <-- new
  startTime: string | null; // <-- new
  stopTime: string | null; // <-- new
  tradingWindowOpen: boolean; // <-- new
  priceLevel: number; // 0 = off
  priceOk: boolean; // true when the price gate allows new trades
  partialBooking: {
    enabled: boolean;
    farPercentage: number;
    lockMaxQuantityPercent: number;
    locked: boolean;
    trend: 'BULLISH' | 'BEARISH' | null;
    lockedMaxTrades: number | null;
    lockedAt: string | null;
  };
  lots: {
    direction: 'ABOVE' | 'BELOW' | 'NEUTRAL' | 'NA';
    pcrLots: number;
    rawPcrLots: number; // <-- new
    capped: boolean; // <-- new
    lotsPerTrade: number;
    targetLots: number;
  };
  optionType: 'CE' | 'PE' | null;
  contractToTrade: PcrInstrument | null;
  contractReason: string | null;
  openPositions: PcrPosition[];
  totalOpenLots: number;
  positionsOk: boolean;
  feed: {
    totalStrikes: number;
    received: number;
    coverage: number;
    excluded?: number;
  };
  pcrStrikes: {
    strikesAroundAtm: number; // 0 = all strikes
    atmStrike: number | null;
    callCount: number;
    putCount: number;
    strikes: PcrStrikeUsed[];
  };
  trendExit: ReturnType<typeof getTrendExitStatus>;
  lastExecution: any;
  updatedAt: string;
}

// export interface PcrStrikeUsed {
//   strike: number;
//   ce: { tradingSymbol: string; token: string; oi: number | null } | null;
//   pe: { tradingSymbol: string; token: string; oi: number | null } | null;
// }

export interface PcrStrikeUsed {
  strike: number;
  pcr: number | null; // put OI / call OI at this strike
  ce: {
    tradingSymbol: string;
    token: string;
    oi: number | null; // value used for PCR (net OI, or oi - poi in change mode)
    totalOi: number | null; // raw oi from feed
    poi: number | null; // previous-day closing OI from feed
    ltp: number | null; // <-- new
  } | null;
  pe: {
    tradingSymbol: string;
    token: string;
    oi: number | null; // value used for PCR (net OI, or oi - poi in change mode)
    totalOi: number | null; // raw oi from feed
    poi: number | null; // previous-day closing OI from feed
    ltp: number | null; // <-- new
  } | null;
}
