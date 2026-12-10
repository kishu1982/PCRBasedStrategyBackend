import { PartialType } from '@nestjs/mapped-types';
import { IsIn, IsNumber, Min } from 'class-validator';
import { Transform, Type } from 'class-transformer';
import { CreatePcrStrategyConfigDto } from './create-pcr-strategy-config.dto';

export class UpdatePcrStrategyConfigDto extends PartialType(
  CreatePcrStrategyConfigDto,
) {}

export class UpdatePcrStatusDto {
  @Transform(({ value }) => String(value).trim().toUpperCase())
  @IsIn(['ACTIVE', 'INACTIVE'])
  status: string;
}

export class UpdatePcrPriceLevelDto {
  @Type(() => Number)
  @IsNumber()
  @Min(0) // 0 = no filter, same as your default
  priceLevel: number;
}
