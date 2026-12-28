import {
  BadRequestException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository } from 'typeorm';
import { compressImage } from '../common/image-processor';
import { PopupAd } from '../entities/popup-ad.entity';
import { StorageService } from '../storage/storage.service';
import { CreatePopupAdDto, UpdatePopupAdDto } from './dto/popup-ad.dto';

/** What the app needs to show an ad; counts and advertiser stay private. */
export type RunningPopupAd = Pick<
  PopupAd,
  'id' | 'imageUrl' | 'linkUrl' | 'createdAt'
>;

const TODAY_IST = `(now() AT TIME ZONE 'Asia/Kolkata')::date`;

@Injectable()
export class PopupAdsService {
  constructor(
    @InjectRepository(PopupAd) private readonly ads: Repository<PopupAd>,
    private readonly storage: StorageService,
  ) {}

  /** Ads running today, in the fixed order phones rotate through. */
  getRunning(): Promise<RunningPopupAd[]> {
    return this.ads
      .createQueryBuilder('ad')
      .select(['ad.id', 'ad.imageUrl', 'ad.linkUrl', 'ad.createdAt'])
      .where('ad.isActive = true')
      .andWhere(`(ad.startsOn IS NULL OR ad.startsOn <= ${TODAY_IST})`)
      .andWhere(`(ad.endsOn IS NULL OR ad.endsOn >= ${TODAY_IST})`)
      .orderBy('ad.createdAt', 'ASC')
      .addOrderBy('ad.id', 'ASC')
      .getMany();
  }

  async count(id: string, what: 'views' | 'taps'): Promise<void> {
    await this.ads.increment({ id }, what, 1);
  }

  list(): Promise<PopupAd[]> {
    return this.ads.find({ order: { createdAt: 'DESC' } });
  }

  async create(
    dto: CreatePopupAdDto,
    image?: Express.Multer.File,
  ): Promise<PopupAd> {
    if (!image) throw new BadRequestException('Add the pamphlet image');
    this.checkDates(dto.startsOn, dto.endsOn);
    const imageUrl = await this.store(image);
    return this.ads.save(this.ads.create({ ...dto, imageUrl }));
  }

  async update(
    id: string,
    dto: UpdatePopupAdDto,
    image?: Express.Multer.File,
  ): Promise<PopupAd> {
    const ad = await this.get(id);
    this.checkDates(
      dto.startsOn === undefined ? ad.startsOn : dto.startsOn,
      dto.endsOn === undefined ? ad.endsOn : dto.endsOn,
    );
    // Fields left out of the request are undefined, which update() skips.
    const changes: Partial<PopupAd> = { ...dto };
    const oldImage = ad.imageUrl;
    if (image) changes.imageUrl = await this.store(image);
    // Not save(): that would write back the counts read above.
    if (Object.values(changes).some((v) => v !== undefined)) {
      await this.ads.update(id, changes);
    }
    if (image) await this.removeImage(oldImage);
    return this.get(id);
  }

  async remove(id: string): Promise<{ success: true }> {
    const ad = await this.get(id);
    await this.ads.delete(id);
    await this.removeImage(ad.imageUrl);
    return { success: true };
  }

  private async get(id: string): Promise<PopupAd> {
    const ad = await this.ads.findOneBy({ id });
    if (!ad) throw new NotFoundException('Pop-up ad not found');
    return ad;
  }

  private checkDates(startsOn?: string | null, endsOn?: string | null) {
    if (startsOn && endsOn && endsOn < startsOn) {
      throw new BadRequestException('The end date is before the start date');
    }
  }

  private async store(image: Express.Multer.File): Promise<string> {
    if (!/^image\/(jpe?g|png|webp)$/.test(image.mimetype)) {
      throw new BadRequestException('Please use a JPG, PNG or WebP image');
    }
    const { url } = await this.storage.upload(
      'popup-ads',
      await compressImage(image, 'banner'),
    );
    return url;
  }

  /** An ad's own pamphlet goes with it; a failed clean-up never blocks. */
  private async removeImage(url: string): Promise<void> {
    const key = this.storage.extractKeyFromUrl(url);
    if (key) await this.storage.delete(key).catch(() => undefined);
  }
}
