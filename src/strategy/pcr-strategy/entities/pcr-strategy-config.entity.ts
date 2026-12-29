import {
  Column,
  CreateDateColumn,
  Entity,
  Index,
  ObjectIdColumn,
  UpdateDateColumn,
} from 'typeorm';
import { ObjectId } from 'mongodb';

@Entity('pcr_strategy_configs')
@Index(['contractName', 'pcrExpiry'], { unique: true })
export class PcrStrategyConfigEntity {
  @ObjectIdColumn() id: ObjectId;

  @Column() contractName: string; // NIFTY, SENSEX, GOLDM (PCR source)
  @Column() pcrExchange: string; // NFO | BFO | MCX
  @Column() pcrExpiry: string; // 09-NOV-2026

  @Column() tradeExchange: string; // NSE | NFO | BSE | BFO | MCX
  @Column() tradeInstrumentType: string; // FUTIDX | FUTSTK | OPTIDX | OPTSTK (+ FUTCOM | OPTFUT for MCX)
  @Column() tradeContractName: string; // NIFTY, SENSEX, GOLDM
  @Column() tradeExpiry: string; // 23-NOV-2026

  @Column() timeframeMinutes: number;
  @Column() lotsPerTrade: number;
  @Column() status: string; // ACTIVE | INACTIVE
  // @Column() pcrStartLevel: number; // default 1
  @Column() pcrBullishStartLevel: number; // default 1.2
  @Column() pcrBearishStartLevel: number; // default 0.8
  @Column() side: string; // BUY | SELL

  // optional extras
  @Column() pcrStep: number; // default 0.1
  @Column({ nullable: true })
  pcrBullishStep?: number;

  @Column({ nullable: true })
  pcrBearishStep?: number;
  @Column({ nullable: true })
  maxTradesPerSide?: number; // default 5, caps pcrLots on both bullish and bearish side
  @Column({ nullable: true })
  startTime?: string; // IST 'HH:MM:SS', new trades allowed from here

  @Column({ nullable: true })
  stopTime?: string; // IST 'HH:MM:SS', no new trades from here

  @Column() productType: string; // default 'M'
  @Column() underlyingExchange?: string; // e.g. NSE
  @Column() underlyingToken?: string; // e.g. 26000
  @Column({ nullable: true })
  priceLevel?: number; // 0 or empty = price filter off
  @Column() strikesAroundAtm: number; // 0 = all
  @Column({ nullable: true })
  useOiChange?: boolean; // true x= PCR from (oi - poi), false/undefined = PCR from total oi

  @Column({ nullable: true })
  exitOppositeEnabled?: boolean; // true = exit opposite-trend positions when price sustains across priceLevel

  @Column({ nullable: true })
  exitSustainMinutes?: number; // default 3

  @Column({ nullable: true })
  enablePartialBookingLogic?: boolean; // default false

  @Column({ nullable: true })
  farPercentage?: number; // default 0.16 (%)

  @Column({ nullable: true })
  lockMaxQuantityPercent?: number; // default 50 (%)

  @Column({ nullable: true })
  enableAutoSquareOff?: boolean; // default false

  @Column({ nullable: true })
  autoSquareOffTime?: string; // IST 'HH:MM:SS'

  @CreateDateColumn() createdAt: Date;
  @UpdateDateColumn() updatedAt: Date;
}
