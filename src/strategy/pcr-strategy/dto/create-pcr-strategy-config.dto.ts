import { Transform, Type } from 'class-transformer';
import {
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  Matches,
  Min,
  IsPositive,
  IsBoolean,
  Max,
} from 'class-validator';

const upper = ({ value }: { value: any }) =>
  typeof value === 'string' ? value.trim().toUpperCase() : value;
const EXPIRY = /^\d{2}-[A-Za-z]{3}-\d{4}$/;
const EXPIRY_MSG = 'must look like 09-NOV-2026';
const HMS = /^([01]\d|2[0-3]):[0-5]\d:[0-5]\d$/;

export class CreatePcrStrategyConfigDto {
  @Transform(upper) @IsString() @IsNotEmpty() contractName: string;
  @Transform(upper) @IsIn(['NFO', 'BFO', 'MCX']) pcrExchange: string;
  @Transform(upper)
  @Matches(EXPIRY, { message: `pcrExpiry ${EXPIRY_MSG}` })
  pcrExpiry: string;

  @Transform(upper)
  @IsIn(['NSE', 'NFO', 'BSE', 'BFO', 'MCX'])
  tradeExchange: string;
  @Transform(upper)
  @IsIn(['FUTIDX', 'FUTSTK', 'OPTIDX', 'OPTSTK', 'FUTCOM', 'OPTFUT'])
  tradeInstrumentType: string;
  @Transform(upper) @IsString() @IsNotEmpty() tradeContractName: string;
  @Transform(upper)
  @Matches(EXPIRY, { message: `tradeExpiry ${EXPIRY_MSG}` })
  tradeExpiry: string;

  @IsInt() @Min(1) timeframeMinutes: number;
  @IsInt() @Min(1) lotsPerTrade: number;

  @IsOptional() @Transform(upper) @IsIn(['ACTIVE', 'INACTIVE']) status?: string;
  // @IsOptional() @IsNumber() @Min(0) pcrStartLevel?: number;
  @IsOptional() @Type(() => Number) @IsNumber() pcrBullishStartLevel?: number;
  @IsOptional() @Type(() => Number) @IsNumber() pcrBearishStartLevel?: number;
  @Transform(upper) @IsIn(['BUY', 'SELL']) side: string;

  @IsOptional() @IsNumber() @Min(0.01) pcrStep?: number;
  @IsOptional()
  @IsNumber()
  @IsPositive()
  pcrBullishStep?: number;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  pcrBearishStep?: number;
  @IsOptional() @Transform(upper) @IsIn(['C', 'M', 'H']) productType?: string;
  @IsOptional()
  @Transform(upper)
  @IsIn(['NSE', 'BSE', 'NFO', 'BFO', 'MCX'])
  underlyingExchange?: string;
  @IsOptional() @IsString() underlyingToken?: string;

  @IsOptional()
  @IsNumber()
  @Min(0)
  priceLevel?: number;

  @IsOptional()
  @Transform(({ value }) =>
    value === undefined || value === null || value === ''
      ? undefined
      : String(value).toLowerCase() === 'all'
        ? 0
        : Number(value),
  )
  @IsInt()
  @Min(0)
  strikesAroundAtm?: number;

  @IsOptional()
  @Type(() => Number)
  @IsInt()
  @Min(1)
  maxTradesPerSide?: number;

  @IsOptional()
  @Matches(HMS, { message: 'startTime must look like 09:16:30 (HH:MM:SS)' })
  startTime?: string;

  @IsOptional()
  @Matches(HMS, { message: 'stopTime must look like 15:15:00 (HH:MM:SS)' })
  stopTime?: string;

  @IsOptional() @IsBoolean() useOiChange?: boolean;

  @IsOptional() @IsBoolean() exitOppositeEnabled?: boolean;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  exitSustainMinutes?: number;

  // partial booking logic, if enabled, will lock a percentage of maxTradesPerSide when price sustains across priceLevel for exitSustainMinutes
  @IsOptional() @IsBoolean() enablePartialBookingLogic?: boolean;

  // percent: 0.16 means 0.16%
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @IsPositive()
  farPercentage?: number;

  // percent of maxTradesPerSide to keep
  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(1)
  @Max(100)
  lockMaxQuantityPercent?: number;

  @IsOptional() @IsBoolean() enableAutoSquareOff?: boolean;

  @IsOptional()
  @Matches(HMS, {
    message: 'autoSquareOffTime must look like 15:28:30 (HH:MM:SS)',
  })
  autoSquareOffTime?: string;
}
