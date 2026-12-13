import { Injectable, NotFoundException, ForbiddenException, BadRequestException, Logger, InternalServerErrorException } from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { IsNull, Not, Repository } from 'typeorm';
import { Product, Provider, Review, Photo, ProviderCategory, ProviderOffer, SponsoredListing } from '../entities';
import { CreateProductDto, UpdateProductDto } from './dto/product.dto';
import { StorageService } from '../storage/storage.service';
import { ContentSanitizerService } from '../common/content-sanitizer';
import { compressImage } from '../common/image-processor';
import { BoostTrialService } from './boost-trial.service';

@Injectable()
export class ProductsService {
  private readonly logger = new Logger(ProductsService.name);

  constructor(
    @InjectRepository(Product) private productRepo: Repository<Product>,
    @InjectRepository(Provider) private providerRepo: Repository<Provider>,
    @InjectRepository(Review) private reviewRepo: Repository<Review>,
    @InjectRepository(Photo) private photoRepo: Repository<Photo>,
    @InjectRepository(ProviderCategory) private providerCatRepo: Repository<ProviderCategory>,
    @InjectRepository(ProviderOffer) private offerRepo: Repository<ProviderOffer>,
    @InjectRepository(SponsoredListing) private sponsorRepo: Repository<SponsoredListing>,
    private readonly storageService: StorageService,
    private readonly contentSanitizer: ContentSanitizerService,
    private readonly boostTrial: BoostTrialService,
  ) {}

  /**
   * A catalogue change can earn the free first boost. Never let that fail the
   * save itself: the item is already stored, and the next save retries.
   */
  private async checkBoostTrial(providerId: string) {
    try {
      await this.boostTrial.maybeGrant(providerId);
    } catch (err) {
      this.logger.warn(
        `Boost trial check failed for ${providerId}: ${(err as Error).message}`,
      );
    }
  }

  /** Verify user owns the provider */
  private async assertOwnership(userId: string, providerId: string) {
    const provider = await this.providerRepo.findOneBy({ id: providerId });
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.userId !== userId) throw new ForbiddenException();
    return provider;
  }

  /**
   * Every product and service of the caller's business, hidden ones included,
   * for the owner's catalogue. The public business page returns only visible
   * items, so hidden ones vanished from the owner's list with no way back.
   */
  async findMine(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) return [];
    return this.productRepo.find({
      where: { providerId: provider.id },
      order: { displayOrder: 'ASC', name: 'ASC' },
    });
  }

  async uploadImage(userId: string, file: Express.Multer.File) {
    const compressed = await compressImage(file, 'full');
    return this.storageService.upload('products', compressed);
  }

  async create(userId: string, dto: CreateProductDto) {
    await this.assertOwnership(userId, dto.providerId);

    // Content moderation: check product name and description
    this.checkProductContent(dto.name, dto.description);

    // Enforce hero product limit (max 3 per provider)
    if (dto.isHero) {
      const heroCount = await this.productRepo.count({
        where: { providerId: dto.providerId, isHero: true },
      });
      if (heroCount >= 3) {
        throw new BadRequestException('Maximum 3 hero products allowed. Remove hero status from another product first.');
      }
    }

    // Backward compat: if photoUrls not provided, derive from photoUrl
    const photoUrls = dto.photoUrls?.length
      ? dto.photoUrls
      : dto.photoUrl
        ? [dto.photoUrl]
        : [];

    // Strip undefined keys so TypeORM doesn't send NULL for NOT-NULL columns
    const cleanDto = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined),
    );

    const product = this.productRepo.create({
      ...cleanDto,
      photoUrl: photoUrls[0] ?? null,
      photoUrls,
      productType: dto.productType ?? 'product',
      isActive: true,
    });

    let saved: Product;
    try {
      saved = await this.productRepo.save(product);
    } catch (err) {
      this.logger.error(`Failed to save product: ${err.message}`, err.stack);
      throw new InternalServerErrorException(`Failed to create product: ${err.message}`);
    }
    await this.checkBoostTrial(saved.providerId);
    return saved;
  }

  async update(userId: string, productId: string, dto: UpdateProductDto) {
    const product = await this.productRepo.findOneBy({ id: productId });
    if (!product) throw new NotFoundException('Product not found');
    await this.assertOwnership(userId, product.providerId);

    // Content moderation: check product name and description
    this.checkProductContent(dto.name, dto.description);

    // Enforce hero product limit (max 3 per provider) when promoting to hero
    if (dto.isHero === true && !product.isHero) {
      const heroCount = await this.productRepo.count({
        where: { providerId: product.providerId, isHero: true },
      });
      if (heroCount >= 3) {
        throw new BadRequestException('Maximum 3 hero products allowed. Remove hero status from another product first.');
      }
    }

    // Keep photoUrl in sync with photoUrls[0]
    if (dto.photoUrls !== undefined) {
      dto.photoUrl = dto.photoUrls[0] ?? null;
    } else if (dto.photoUrl !== undefined && !dto.photoUrls) {
      dto.photoUrls = dto.photoUrl ? [dto.photoUrl] : [];
    }

    // Strip undefined keys so TypeORM doesn't overwrite with NULL
    const cleanDto = Object.fromEntries(
      Object.entries(dto).filter(([, v]) => v !== undefined),
    );
    Object.assign(product, cleanDto);

    let saved: Product;
    try {
      saved = await this.productRepo.save(product);
    } catch (err) {
      this.logger.error(`Failed to update product ${productId}: ${err.message}`, err.stack);
      throw new InternalServerErrorException(`Failed to update product: ${err.message}`);
    }
    await this.checkBoostTrial(saved.providerId);
    return saved;
  }

  async remove(userId: string, productId: string) {
    const product = await this.productRepo.findOneBy({ id: productId });
    if (!product) throw new NotFoundException('Product not found');
    await this.assertOwnership(userId, product.providerId);
    await this.productRepo.remove(product);
    return { success: true };
  }

  async findByProvider(providerId: string, page = 1, limit = 20) {
    const [data, total] = await this.productRepo.findAndCount({
      where: { providerId, provider: { deletedAt: IsNull() } },
      order: { isHero: 'DESC', displayOrder: 'ASC', name: 'ASC' },
      take: limit,
      skip: (page - 1) * limit,
    });
    return { data, total, page, limit, totalPages: Math.ceil(total / limit) };
  }

  async findOne(id: string) {
    const product = await this.productRepo.findOne({
      where: { id },
      relations: ['provider', 'provider.user', 'category', 'subcategory'],
    });
    // A deleted business's products are gone with it.
    if (!product || product.provider?.deletedAt) throw new NotFoundException(`Product with ID '${id}' not found`);

    const provider = product.provider;

    // Get provider photos, categories, review STATS (aggregated in SQL), and recent reviews
    const [photos, providerCats, reviewStats, reviews, offers, activeSponsor] = await Promise.all([
      this.photoRepo.find({
        where: { providerId: provider.id },
        order: { displayOrder: 'ASC' },
      }),
      this.providerCatRepo.find({
        where: { providerId: provider.id },
        relations: ['category'],
      }),
      this.reviewRepo
        .createQueryBuilder('r')
        .select('COALESCE(AVG(r.star_rating)::numeric(2,1), 0)', 'avgRating')
        .addSelect('COALESCE(COUNT(r.id)::int, 0)', 'totalCount')
        .addSelect(`json_agg(json_build_object('star', r.star_rating)) FILTER (WHERE r.star_rating IS NOT NULL)`, 'ratingList')
        .where('r.provider_id = :pid', { pid: provider.id })
        .andWhere("r.status = 'active'")
        .getRawOne(),
      this.reviewRepo.find({
        where: { providerId: provider.id, status: 'active' },
        relations: ['reviewer', 'photos'],
        order: { postedAt: 'DESC' },
        take: 10,
      }),
      // The business's live, approved offers, so the item page can say a deal is on.
      this.offerRepo
        .createQueryBuilder('o')
        .where('o.provider_id = :pid', { pid: provider.id })
        .andWhere('o.is_active = true')
        .andWhere("o.approval_status = 'approved'")
        .andWhere('o.starts_at <= NOW()')
        .andWhere('o.ends_at > NOW()')
        .orderBy('o.ends_at', 'ASC')
        .getMany(),
      // Same rule as the business page: a live, approved boost with budget left.
      this.sponsorRepo
        .createQueryBuilder('s')
        .where('s.provider_id = :pid', { pid: provider.id })
        .andWhere('s.is_active = true')
        .andWhere('s.starts_at <= NOW()')
        .andWhere('s.ends_at > NOW()')
        .andWhere("(s.billing_mode = 'free' OR s.spent_amount < s.budget_amount)")
        .andWhere("s.approval_status = 'approved'")
        .getOne(),
    ]);

    // Related products: other active products from the same provider (hero first)
    const related = await this.productRepo.find({
      where: { providerId: provider.id, isActive: true, id: Not(product.id) },
      order: { isHero: 'DESC', displayOrder: 'ASC' },
      take: 8,
    });

    const ratingDist = [0, 0, 0, 0, 0];
    const ratingList = reviewStats?.ratingList || [];
    (Array.isArray(ratingList) ? ratingList : []).forEach((r: any) => {
      const idx = Math.max(0, Math.min(4, (r.star ?? 0) - 1));
      ratingDist[idx]++;
    });
    const reviewCount = parseInt(reviewStats?.totalCount || '0', 10);
    const rating = parseFloat(reviewStats?.avgRating || '0');

    return {
      product,
      provider: {
        id: provider.id,
        slug: provider.slug,
        userId: provider.userId,
        brandName: provider.brandName,
        description: provider.description,
        profilePhotoUrl: provider.profilePhotoUrl,
        city: provider.city,
        area: provider.area,
        contactNumber: provider.contactNumber,
        isWomenLed: provider.isWomenLed,
        communityVerified: provider.communityVerified,
        isSponsored: !!activeSponsor,
        photos: photos.map((p) => ({
          id: p.id,
          imageUrl: p.imageUrl,
          displayOrder: p.displayOrder,
        })),
        categories: providerCats.map((pc) => ({
          id: pc.category?.id,
          name: pc.category?.name,
          slug: pc.category?.slug,
        })),
      },
      related,
      activeOffers: offers.map((o) => ({
        id: o.id,
        providerId: o.providerId,
        title: o.title,
        description: o.description,
        discountType: o.discountType,
        discountValue: Number(o.discountValue),
        minOrderAmount: o.minOrderAmount != null ? Number(o.minOrderAmount) : null,
        maxDiscount: o.maxDiscount != null ? Number(o.maxDiscount) : null,
        startsAt: o.startsAt,
        endsAt: o.endsAt,
      })),
      stats: {
        rating: Number(rating.toFixed(2)),
        reviewCount,
        ratingDist,
      },
      reviews,
    };
  }

  private checkProductContent(name?: string, description?: string | null) {
    const fieldsToCheck = [
      { label: 'product name', value: name },
      { label: 'product description', value: description },
    ];
    for (const field of fieldsToCheck) {
      if (field.value && typeof field.value === 'string') {
        const check = this.contentSanitizer.check(field.value);
        if (check.flagged) {
          // Name the word, so the owner knows what to change instead of
          // deleting words one by one until the save goes through.
          const word = check.flaggedWords.find((w) => !w.startsWith('['));
          throw new BadRequestException(
            `Your ${field.label} contains inappropriate language${word ? ` ("${word}")` : ''}. Please change it and try again.`,
          );
        }
      }
    }
  }
}
