import {
  BadRequestException,
  ConflictException,
  Injectable,
  InternalServerErrorException,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { MongoRepository } from 'typeorm';
import { ObjectId } from 'mongodb';
import { PcrStrategyConfigEntity } from './entities/pcr-strategy-config.entity';
import { CreatePcrStrategyConfigDto } from './dto/create-pcr-strategy-config.dto';
import { UpdatePcrStrategyConfigDto } from './dto/update-pcr-strategy-config.dto';

const UPPER_FIELDS = [
  'contractName',
  'pcrExchange',
  'pcrExpiry',
  'tradeExchange',
  'tradeInstrumentType',
  'tradeContractName',
  'tradeExpiry',
  'side',
  'status',
  'productType',
  'underlyingExchange',
];

@Injectable()
export class PcrStrategyConfigService {
  constructor(
    @InjectRepository(PcrStrategyConfigEntity)
    private readonly repo: MongoRepository<PcrStrategyConfigEntity>,
  ) {}

  private normalize<T extends object>(dto: T): T {
    const out: any = { ...dto };
    for (const k of UPPER_FIELDS) {
      if (typeof out[k] === 'string') out[k] = out[k].trim().toUpperCase();
    }
    if (out.underlyingToken !== undefined)
      out.underlyingToken = String(out.underlyingToken).trim();
    return out;
  }

  private oid(id: string) {
    if (!ObjectId.isValid(id))
      throw new BadRequestException('Invalid Mongo ID');
    return new ObjectId(id);
  }

  private async assertNoDuplicate(
    contractName: string,
    pcrExpiry: string,
    excludeId?: string,
  ) {
    const found = await this.repo.findOne({
      where: { contractName, pcrExpiry },
    });
    if (found && String(found.id) !== excludeId) {
      throw new ConflictException(
        `Configuration for ${contractName} with expiry ${pcrExpiry} already exists`,
      );
    }
  }

  async create(dto: CreatePcrStrategyConfigDto) {
    const data = this.normalize(dto);
    this.assertBand(
      data.pcrBearishStartLevel ?? 0.8,
      data.pcrBullishStartLevel ?? 1.2,
    );
    // check if start time is less than stop time
    this.assertTimes(data.startTime ?? '09:16:00', data.stopTime ?? '15:15:00');

    await this.assertNoDuplicate(data.contractName, data.pcrExpiry);
    try {
      const entity = this.repo.create({
        // pcrStartLevel: 1,
        pcrBullishStartLevel: 1.1,
        pcrBearishStartLevel: 0.9,
        // pcrStep: 0.1,
        pcrBullishStep: 0.1,
        pcrBearishStep: 0.1,
        maxTradesPerSide: 5, // <-- max trade cap
        startTime: '09:16:00', // <-- new
        stopTime: '15:15:00', // <-- new
        productType: 'M',
        status: 'INACTIVE', // safe default
        useOiChange: false,
        priceLevel: 0, // level to trade above or below underlying price, 0 = no filter
        exitOppositeEnabled: false, // enable disable option to exit opposite trend positions when price sustains across priceLevel
        exitSustainMinutes: 3, // timmer to check oposite trend exit condition, default 3 minutes
        enablePartialBookingLogic: false,
        farPercentage: 0.16,
        lockMaxQuantityPercent: 50,
        enableAutoSquareOff: false,
        autoSquareOffTime: '15:28:30',
        ...data,
      });
      return await this.repo.save(entity);
    } catch (e: any) {
      if (e?.code === 11000) {
        throw new ConflictException(
          `Configuration for ${data.contractName} with expiry ${data.pcrExpiry} already exists`,
        );
      }
      throw new InternalServerErrorException(
        'Failed to save PCR configuration',
      );
    }
  }
  private assertBand(bear: number, bull: number) {
    if (!(bear < bull))
      throw new BadRequestException(
        'Bearish start level must be lower than bullish start level',
      );
  }

  //check if start time is less than stop time
  private assertTimes(start?: string | null, stop?: string | null) {
    // zero-padded HH:MM:SS strings compare correctly as text
    if (start && stop && !(start < stop))
      throw new BadRequestException(
        'Start time must be earlier than stop time',
      );
  }

  findAll() {
    return this.repo.find();
  }

  getActiveConfigs() {
    return this.repo.find({ where: { status: 'ACTIVE' } });
  }

  async findById(id: string) {
    const cfg = await this.repo.findOneBy({ _id: this.oid(id) } as any);
    if (!cfg) throw new NotFoundException('PCR configuration not found');
    return cfg;
  }

  async update(id: string, dto: UpdatePcrStrategyConfigDto) {
    const existing = await this.findById(id);
    const data = this.normalize(dto);
    this.assertBand(
      data.pcrBearishStartLevel ?? existing.pcrBearishStartLevel ?? 0.8,
      data.pcrBullishStartLevel ?? existing.pcrBullishStartLevel ?? 1.2,
    );
    this.assertTimes(
      data.startTime ?? existing.startTime,
      data.stopTime ?? existing.stopTime,
    );
    const name = data.contractName ?? existing.contractName;
    const expiry = data.pcrExpiry ?? existing.pcrExpiry;
    if (name !== existing.contractName || expiry !== existing.pcrExpiry) {
      await this.assertNoDuplicate(name, expiry, id);
    }

    // auto square-off check requires a time to be set, and vice versa
    if (
      (data.enableAutoSquareOff ?? existing.enableAutoSquareOff) &&
      !(data.autoSquareOffTime ?? existing.autoSquareOffTime)
    )
      throw new BadRequestException('autoSquareOffTime is required');

    Object.assign(existing, data);
    return this.repo.save(existing);
  }

  async setStatus(id: string, status: string) {
    const existing = await this.findById(id);
    existing.status = status;
    return this.repo.save(existing);
  }

  async setPriceLevel(id: string, priceLevel: number) {
    const existing = await this.findById(id);
    existing.priceLevel = priceLevel;
    return this.repo.save(existing);
  }

  async remove(id: string) {
    await this.findById(id);
    await this.repo.delete(this.oid(id));
    return { success: true, message: 'PCR configuration deleted', id };
  }
}
