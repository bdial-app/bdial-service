import { CATALOGUE_REWARD_NOTE } from '../common/boost-targeting';
import {
  Injectable,
  Logger,
  NotFoundException,
  ConflictException,
  BadRequestException,
  ForbiddenException,
} from '@nestjs/common';
import { AutomationsService } from '../automations/automations.service';
import { WomenLedService } from '../women-led/women-led.service';
import { InjectRepository } from '@nestjs/typeorm';
import { Repository, DataSource, ILike, In, IsNull } from 'typeorm';
import { detachDeletedBusiness } from './detach-deleted-business';
import { BADGE_KEYS, badgeRank } from '../badges/badge-catalog';
import { BadgesService } from '../badges/badges.service';
import { Provider, User, Verification, ProviderCategory, Review, Product, Photo, Message, ConversationParticipant, ProviderBadge, ProviderOffer, SponsoredListing, ProviderWarning, SystemSetting, Subscription, ProviderOnboardingDraft } from '../entities';
import { StorageService } from '../storage/storage.service';
import { BrandMarkService } from './brand-mark.service';
import { GeocodeService } from '../geocode/geocode.service';
import { OtpService } from '../otp/otp.service';
import { CreateProviderDto } from './dto/create-provider.dto';
import { UpdateProviderDto } from './dto/update-provider.dto';
import { ProviderPaginationDto } from './dto/provider-pagination.dto';
import { BecomeProviderDto } from './dto/become-provider.dto';
import { NearbyProvidersDto } from './dto/nearby-providers.dto';
import { CreateOfferDto } from './dto/create-offer.dto';
import { UpdateOfferDto } from './dto/update-offer.dto';
import { CreateSponsorshipDto, UpdateSponsorshipDto } from './dto/sponsorship.dto';
import { ContentSanitizerService } from '../common/content-sanitizer';
import { compressImage, compressImages } from '../common/image-processor';
import { WebsiteMetaService } from './website-meta.service';
import { capEnd, DAY_MS, type DealTier, loadDealRules, maxDaysFor } from './deal-rules';

@Injectable()
export class ProvidersService {
  private readonly logger = new Logger(ProvidersService.name);

  constructor(
    @InjectRepository(Provider) private providerRepo: Repository<Provider>,
    @InjectRepository(User) private userRepo: Repository<User>,
    @InjectRepository(Verification) private verRepo: Repository<Verification>,
    @InjectRepository(ProviderCategory) private providerCatRepo: Repository<ProviderCategory>,
    @InjectRepository(Review) private reviewRepo: Repository<Review>,
    @InjectRepository(Product) private productRepo: Repository<Product>,
    @InjectRepository(Photo) private photoRepo: Repository<Photo>,
    @InjectRepository(Message) private messageRepo: Repository<Message>,
    @InjectRepository(ConversationParticipant) private participantRepo: Repository<ConversationParticipant>,
    @InjectRepository(ProviderBadge) private badgeRepo: Repository<ProviderBadge>,
    private readonly badgesService: BadgesService,
    @InjectRepository(ProviderOffer) private offerRepo: Repository<ProviderOffer>,
    @InjectRepository(SponsoredListing) private sponsorRepo: Repository<SponsoredListing>,
    @InjectRepository(ProviderWarning) private warningRepo: Repository<ProviderWarning>,
    @InjectRepository(SystemSetting) private settingRepo: Repository<SystemSetting>,
    @InjectRepository(Subscription) private subscriptionRepo: Repository<Subscription>,
    @InjectRepository(ProviderOnboardingDraft) private draftRepo: Repository<ProviderOnboardingDraft>,
    private storage: StorageService,
    private brandMarks: BrandMarkService,
    private dataSource: DataSource,
    private geocodeService: GeocodeService,
    private contentSanitizer: ContentSanitizerService,
    private otpService: OtpService,
    private websiteMetaService: WebsiteMetaService,
    private readonly automations: AutomationsService,
    private readonly womenLed: WomenLedService,
  ) {}

  async sendProviderOtp(mobileNumber: string) {
    if (!mobileNumber || !/^\d{10}$/.test(mobileNumber.trim())) {
      throw new BadRequestException('Mobile number must be exactly 10 digits');
    }
    const mobile = mobileNumber.trim();

    // Check if this number is already used by an active provider (match multiple formats)
    const existing = await this.providerRepo
      .createQueryBuilder('p')
      .where('p.deletedAt IS NULL')
      .andWhere(
        '(p.contactNumber = :withPrefix OR p.contactNumber = :bare OR p.contactNumber = :withZero)',
        { withPrefix: `+91${mobile}`, bare: mobile, withZero: `91${mobile}` },
      )
      .getOne();
    if (existing) {
      throw new ConflictException('This phone number is already registered with another provider');
    }

    const result = await this.otpService.sendOtpWithKey(`provider_${mobile}`, mobile);
    return { message: 'OTP sent successfully', data: { mobileNumber: mobile, expiresIn: result.expiresIn, ...(result.otp ? { otp: result.otp } : {}) } };
  }

  async verifyProviderOtp(mobileNumber: string, otp: string) {
    if (!mobileNumber || !otp) {
      throw new BadRequestException('Mobile number and OTP are required');
    }
    const mobile = mobileNumber.trim();
    const code = otp.trim();

    if (!/^\d{10}$/.test(mobile)) throw new BadRequestException('Mobile number must be exactly 10 digits');
    if (!/^\d{6}$/.test(code)) throw new BadRequestException('OTP must be exactly 6 digits');

    await this.otpService.verifyOtpWithKey(`provider_${mobile}`, mobile, code);

    return { message: 'OTP verified successfully', verified: true };
  }

  async updateContactNumber(providerId: string, userId: string, contactNumber: string, otp: string) {
    const provider = await this.providerRepo.findOneBy({ id: providerId });
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.userId !== userId) throw new ForbiddenException('You can only update your own provider');

    // Validate inputs
    const phone = (contactNumber || '').replace(/\D/g, '').slice(-10);
    if (!/^\d{10}$/.test(phone)) throw new BadRequestException('Phone number must be exactly 10 digits');
    const code = (otp || '').trim();
    if (!/^\d{6}$/.test(code)) throw new BadRequestException('OTP must be exactly 6 digits');

    // Enforce 24-hour cooldown
    if (provider.lastContactNumberChangeAt) {
      const elapsed = Date.now() - new Date(provider.lastContactNumberChangeAt).getTime();
      const cooldownMs = 24 * 60 * 60 * 1000;
      if (elapsed < cooldownMs) {
        const hoursLeft = Math.ceil((cooldownMs - elapsed) / (60 * 60 * 1000));
        throw new BadRequestException(`Contact number can only be changed once every 24 hours. Try again in ${hoursLeft}h.`);
      }
    }

    // Verify OTP for the new number
    await this.otpService.verifyOtpWithKey(`provider_${phone}`, phone, code);

    // Check if this number is already used by another provider
    const existing = await this.providerRepo
      .createQueryBuilder('p')
      .where('p.deletedAt IS NULL')
      .andWhere('p.id != :id', { id: providerId })
      .andWhere(
        '(p.contactNumber = :withPrefix OR p.contactNumber = :bare OR p.contactNumber = :withZero)',
        { withPrefix: `+91${phone}`, bare: phone, withZero: `91${phone}` },
      )
      .getOne();
    if (existing) throw new ConflictException('This phone number is already registered with another provider');

    // Update
    await this.providerRepo.update(providerId, {
      contactNumber: phone,
      lastContactNumberChangeAt: new Date(),
    });
    // Customers who saved the business hear the new number (when switched on).
    void this.automations
      .onBusinessDetailsChanged(
        providerId,
        { contactNumber: provider.contactNumber },
        { contactNumber: phone },
      )
      .catch(() => {});

    return { message: 'Contact number updated successfully', contactNumber: phone };
  }

  async create(createProviderDto: CreateProviderDto) {
    const { userId } = createProviderDto;
    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException(`User with ID '${userId}' not found`);

    const existingProvider = await this.providerRepo.findOneBy({ userId });
    if (existingProvider && !existingProvider.deletedAt) throw new ConflictException(`Provider already exists for user with ID '${userId}'`);
    if (existingProvider) await this.assertCanListAgain(existingProvider);

    // Content moderation
    this.checkProviderContent(createProviderDto.brandName, createProviderDto.description);

    // Featured is an admin decision, and women-led waits for review — same
    // rules as becomeProvider.
    const {
      latitude,
      longitude,
      isFeatured: _featured,
      isWomenLed: askedWomenLed,
      womenLedName,
      womenLedRole,
      ...rest
    } = createProviderDto;
    const provider = this.providerRepo.create({
      ...rest,
      userId,
      // The badge waits for the team: a request is made below.
      isWomenLed: false,
      womenLedStatus: 'none',
      latitude: latitude ? parseFloat(latitude) : null,
      longitude: longitude ? parseFloat(longitude) : null,
    });
    const saved = await this.dataSource.transaction(async (manager) => {
      await detachDeletedBusiness(manager, userId);
      return manager.save(provider);
    });
    if (askedWomenLed === true) {
      await this.womenLed.requestFromOnboarding(saved.id, userId, {
        womanName: womenLedName,
        role: womenLedRole,
      });
    }
    return this.providerRepo.findOne({ where: { id: saved.id }, relations: ['user'] });
  }

  /**
   * Create the business from "List your business".
   *
   * Two ways in: the original all-in-one multipart upload (older app builds),
   * or — from the save-as-you-go flow — a small request whose photos were
   * already uploaded one by one (POST /provider-onboarding/media) and arrive
   * here as URLs. Either way it is safe to send twice: if this user already
   * has a business (say the first try succeeded but the reply never reached
   * the phone), that business is returned instead of an error.
   */
  async becomeProvider(
    becomeProviderDto: BecomeProviderDto,
    file?: Express.Multer.File,
    bannerImage?: Express.Multer.File,
    profileImage?: Express.Multer.File,
    productImages?: Express.Multer.File[],
  ) {
    const { userId, ijamatNumber, ijamatExpiry, ijamatDocUrl, aadhaarDocUrl, categoryIds, products: productsJson, ...providerData } = becomeProviderDto;

    // Content moderation: check brand name and description
    this.checkProviderContent(providerData.brandName, providerData.description);

    // Parse products JSON before any upload work: bad input fails fast.
    type IncomingProduct = {
      name: string;
      description?: string;
      price?: number;
      currency?: string;
      imageCount?: number;
      photoUrls?: string[];
      productType?: 'product' | 'service';
    };
    let parsedProducts: IncomingProduct[] = [];
    if (productsJson) {
      try {
        parsedProducts = JSON.parse(productsJson);
        if (!Array.isArray(parsedProducts)) parsedProducts = [];
      } catch {
        throw new BadRequestException('Invalid products JSON');
      }
    }

    const user = await this.userRepo.findOneBy({ id: userId });
    if (!user) throw new NotFoundException(`User with ID '${userId}' not found`);

    // Already listed (a retry, or a reply that never arrived): hand it back.
    const existing = await this.existingListing(userId);
    if (existing) return existing;

    // Their last business was deleted: a new one, once the cooldown is over.
    const removed = await this.providerRepo.findOneBy({ userId });
    if (removed) await this.assertCanListAgain(removed);

    // Check if this contact number is already used by another active provider
    if (providerData.contactNumber) {
      const bare = providerData.contactNumber.replace(/^\+?91/, '');
      const phoneInUse = await this.providerRepo
        .createQueryBuilder('p')
        .where('p.deletedAt IS NULL')
        .andWhere(
          '(p.contactNumber = :withPrefix OR p.contactNumber = :bare OR p.contactNumber = :withZero)',
          { withPrefix: `+91${bare}`, bare, withZero: `91${bare}` },
        )
        .getOne();
      if (phoneInUse) {
        throw new ConflictException('This phone number is already registered with another provider');
      }
    }

    // Files sent with the request (older app builds); compress before storage.
    const [aadhaarUpload, bannerUpload, profileUpload] = await Promise.all([
      // Documents: compressed but kept readable; if that fails, the original is kept.
      file ? compressImage(file, 'document').catch(() => file).then((c) => this.storage.upload('verifications', c)) : Promise.resolve(null),
      bannerImage ? compressImage(bannerImage, 'banner').then((c) => this.storage.upload('providers', c)) : Promise.resolve(null),
      profileImage ? compressImage(profileImage, 'avatar').then((c) => this.storage.upload('providers', c)) : Promise.resolve(null),
    ]);
    const productImageUploads = productImages?.length
      ? await compressImages(productImages, 'full').then((compressed) =>
          Promise.all(compressed.map((img) => this.storage.upload('products', img)))
        )
      : [];

    // Already-uploaded files (save-as-you-go flow): only URLs from our own storage.
    const own = (url: string | null | undefined) =>
      url && this.storage.keyFromPublicUrl(url) ? url : null;
    const bannerUrl = bannerUpload?.url || own((providerData as any).bannerImageUrl);
    const profileUrl = profileUpload?.url || own((providerData as any).profilePhotoUrl);
    const verificationDocUrl = aadhaarUpload?.url || own(aadhaarDocUrl);

    this.logger.log(
      `becomeProvider ${userId}: banner=${!!bannerUrl} profile=${!!profileUrl} doc=${!!verificationDocUrl} products=${parsedProducts.length}`,
    );

    let result: { provider: Provider; verification: Verification | null; products: Product[] };
    let declaredWomenLed = false;
    try {
      result = await this.dataSource.transaction(async (manager) => {
        const relisting = await detachDeletedBusiness(manager, userId);
        // isFeatured is dropped: Featured is an admin decision, never self-set.
        const { latitude, longitude, isFeatured: _featured, file: _file, bannerImage: _bi, profileImage: _pi, productImages: _pImgs, bannerImageUrl: _biu, profilePhotoUrl: _ppu, womenLedName: _wln, womenLedRole: _wlr, ...cleanData } = providerData as any;
        // Only a ticked box asks for the badge (no guessing from gender); the
        // team checks it before it shows (request made after the transaction).
        declaredWomenLed = providerData.isWomenLed === true;
        const provider = manager.create(Provider, {
          ...cleanData,
          userId,
          status: 'unverified',
          isWomenLed: false,
          womenLedStatus: 'none',
          latitude: latitude ? parseFloat(latitude) : null,
          longitude: longitude ? parseFloat(longitude) : null,
          bannerImageUrl: bannerUrl || null,
          profilePhotoUrl: profileUrl || null,
        });
        const savedProvider = await manager.save(provider);

        // Save category associations
        if (categoryIds?.length) {
          const cats = categoryIds.map((catId: string) =>
            manager.create(ProviderCategory, { providerId: savedProvider.id, categoryId: catId }),
          );
          await manager.save(cats);
        }

        // Products: a product's photos are either URLs it already has, or its
        // share (imageCount) of the uploaded productImages, in order.
        const productsToSave: Product[] = [];
        const galleryPhotos: Photo[] = [];
        let imgOffset = 0;
        for (let i = 0; i < parsedProducts.length; i++) {
          const p = parsedProducts[i];
          if (!p?.name || typeof p.name !== 'string') continue;
          let photos: Array<{ url: string; storageKey: string }>;
          if (Array.isArray(p.photoUrls) && p.photoUrls.length) {
            photos = p.photoUrls
              .slice(0, 5)
              .map((url) => ({ url, storageKey: this.storage.keyFromPublicUrl(url) }))
              .filter((ph): ph is { url: string; storageKey: string } => !!ph.storageKey);
          } else {
            const count = p.imageCount ?? 0;
            photos = productImageUploads.slice(imgOffset, imgOffset + count);
            imgOffset += count;
          }
          productsToSave.push(manager.create(Product, {
            providerId: savedProvider.id,
            name: p.name,
            description: p.description || null,
            price: p.price != null ? p.price : null,
            currency: p.currency || 'INR',
            photoUrl: photos[0]?.url || null,
            photoUrls: photos.map((ph) => ph.url),
            productType: p.productType || 'product',
            isActive: true,
            displayOrder: i,
          }));

          // Collect additional product photos as provider gallery photos
          for (let j = 1; j < photos.length; j++) {
            galleryPhotos.push(manager.create(Photo, {
              providerId: savedProvider.id,
              imageUrl: photos[j].url,
              storageKey: photos[j].storageKey,
              displayOrder: j,
            }));
          }
        }
        const savedProducts = productsToSave.length > 0 ? await manager.save(productsToSave) : [];
        if (galleryPhotos.length > 0) {
          await manager.save(galleryPhotos);
        }

        // One verification per user. A new business is checked afresh, so an
        // earlier approval doesn't carry over to it.
        const fresh = { aadhaarStatus: 'pending', ijamatStatus: 'not_submitted', adminNotes: null, reviewedAt: null, reviewedBy: null, reviewerName: null };
        const prior = await manager.findOneBy(Verification, { userId });
        let savedVerification: Verification | null = null;
        if (verificationDocUrl) {
          const verification = manager.create(Verification, {
            ...(prior ? { id: prior.id, ...fresh } : {}),
            userId,
            aadhaarDocUrl: verificationDocUrl,
            ijamatNumber,
            ijamatExpiry: ijamatExpiry ? new Date(ijamatExpiry) : null,
            ijamatDocUrl,
            status: 'in_review',
          });
          savedVerification = await manager.save(verification);
        } else if (relisting && prior) {
          await manager.update(Verification, prior.id, { ...fresh, status: 'pending' });
        }

        return { provider: savedProvider, verification: savedVerification, products: savedProducts };
      });
    } catch (err) {
      // Two submits at once (double tap, or a retry racing the first): the
      // second hits the one-business-per-user constraint. Return the first.
      if ((err as { code?: string })?.code === '23505') {
        const raced = await this.existingListing(userId);
        if (raced) return raced;
      }
      throw err;
    }

    // The draft has done its job.
    await this.draftRepo.delete({ userId }).catch(() => undefined);

    // Ticked "women-led": the team checks it like any request.
    if (declaredWomenLed) {
      await this.womenLed
        .requestFromOnboarding(result.provider.id, userId, {
          womanName: becomeProviderDto.womenLedName,
          role: becomeProviderDto.womenLedRole,
        })
        .catch((err: Error) =>
          this.logger.warn(
            `Women-led request not made for ${result.provider.id}: ${err.message}`,
          ),
        );
    }

    // Listed without a logo: a generated brand mark until they upload one.
    if (!result.provider.profilePhotoUrl) this.brandMarks.enqueue([result.provider.id]);

    // Trigger async website logo fetch after transaction
    this.scheduleWebsiteLogoFetch(result.provider.id, becomeProviderDto.websiteUrl);

    return result;
  }

  /** This user's business as become-provider returns it, or null. */
  private async existingListing(userId: string) {
    const provider = await this.providerRepo
      .createQueryBuilder('p')
      .where('p.userId = :userId', { userId })
      .andWhere('p.deletedAt IS NULL')
      .getOne();
    if (!provider) return null;
    const [verification, products] = await Promise.all([
      this.verRepo.findOne({ where: { userId }, order: { createdAt: 'DESC' } }),
      this.productRepo.find({ where: { providerId: provider.id }, order: { displayOrder: 'ASC' } }),
    ]);
    await this.draftRepo.delete({ userId }).catch(() => undefined);
    return { provider, verification: verification ?? null, products, alreadyListed: true as const };
  }

  // Trigger async website logo fetch after becomeProvider if websiteUrl provided
  private scheduleWebsiteLogoFetch(providerId: string, websiteUrl: string | undefined) {
    if (!websiteUrl) return;
    this.logger.log(`Fetching website logo for provider ${providerId}, url: ${websiteUrl}`);
    this.websiteMetaService.fetchWebsiteMeta(websiteUrl).then((meta) => {
      this.logger.log(`Website meta result for ${websiteUrl}: logoUrl=${meta.logoUrl}, title=${meta.title}`);
      if (meta.logoUrl) {
        this.providerRepo.update(providerId, { websiteLogoUrl: meta.logoUrl });
        this.logger.log(`Saved website logo for provider ${providerId}: ${meta.logoUrl}`);
      } else {
        this.logger.warn(`No logo found for ${websiteUrl}`);
      }
    }).catch((err) => {
      this.logger.error(`Failed to fetch website logo for ${websiteUrl}: ${err.message}`, err.stack);
    });
  }

  async submitVerification(userId: string, file: Express.Multer.File, docType?: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found. Please register as a provider first.');

    const existingVerification = await this.verRepo.findOneBy({ userId });
    if (existingVerification && existingVerification.status === 'approved') {
      throw new ConflictException('Verification already approved.');
    }

    const doc = await compressImage(file, 'document').catch(() => file);
    const uploadResult = await this.storage.upload('verifications', doc);
    const aadhaarDocUrl = uploadResult.url;

    if (existingVerification) {
      existingVerification.aadhaarDocUrl = aadhaarDocUrl;
      existingVerification.status = 'in_review';
      return this.verRepo.save(existingVerification);
    }

    const verification = this.verRepo.create({
      userId,
      aadhaarDocUrl,
      status: 'in_review',
    });
    return this.verRepo.save(verification);
  }

  async getMyProviderStatus(userId: string) {
    const user = await this.providerRepo.manager.getRepository('User').findOneBy({ id: userId }) as any;
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) {
      return { providerStatus: 'not_applied', verificationStatus: null, provider: null, verification: null, preferredMode: user?.preferredMode ?? 'customer' };
    }

    const verification = await this.verRepo.findOneBy({ userId });
    const verificationStatus = verification?.status ?? null;

    // Map to a provider-application status
    let providerStatus: string;
    if (provider.deletedAt) {
      providerStatus = 'deleted';
    } else if (provider.status === 'suspended') {
      // Auto-lift check: if suspended > 48h and not confirmed by admin, auto-unsuspend
      if (
        provider.suspendedAt &&
        !provider.suspensionConfirmed &&
        Date.now() - new Date(provider.suspendedAt).getTime() > 48 * 60 * 60 * 1000
      ) {
        await this.providerRepo.update(provider.id, {
          status: 'active',
          suspendedAt: null,
          suspensionConfirmed: false,
        });
        providerStatus = 'approved';
      } else {
        providerStatus = 'suspended';
      }
    } else if (provider.status === 'disabled') {
      providerStatus = 'disabled';
    } else if (provider.status === 'active' || verificationStatus === 'approved') {
      // Fully approved & verified
      providerStatus = 'approved';
    } else if (verificationStatus === 'in_review') {
      // Docs submitted, awaiting admin review
      providerStatus = 'in_review';
    } else if (verificationStatus === 'rejected') {
      providerStatus = 'rejected';
    } else {
      // Provider registered but not yet submitted docs (or verification pending)
      providerStatus = 'unverified';
    }

    return {
      providerStatus,
      verificationStatus,
      provider,
      verification,
      preferredMode: providerStatus === 'disabled' || providerStatus === 'deleted' ? 'customer' : (user?.preferredMode ?? 'customer'),
      // Deleted: how long until they can list a new business.
      ...(provider.deletedAt ? { listAgainInHours: await this.listAgainInHours(provider.deletedAt) } : {}),
    };
  }

  async findOne(id: string) {
    const provider = await this.providerRepo.findOne({
      where: { id, deletedAt: IsNull() },
      relations: ['user'],
    });
    if (!provider) throw new NotFoundException(`Provider with ID '${id}' not found`);
    return provider;
  }

  /**
   * Provider details aggregate for the provider-details page.
   * Returns provider info with categories, photos, products, reviews, and rating aggregates.
   */
  async findDetails(id: string) {
    const provider = await this.providerRepo.findOne({
      where: { id, deletedAt: IsNull() },
      relations: ['user', 'providerCategories', 'providerCategories.category'],
    });
    if (!provider) throw new NotFoundException(`Provider with ID '${id}' not found`);

    const [photos, products, reviews, badges, activeOffers, activeSponsor, reviewStats] = await Promise.all([
      this.photoRepo.find({
        where: { providerId: id },
        order: { displayOrder: 'ASC' },
      }),
      this.productRepo.find({
        where: { providerId: id, isActive: true },
        order: { displayOrder: 'ASC', name: 'ASC' },
      }),
      this.reviewRepo.find({
        where: { providerId: id, status: 'active' },
        relations: ['reviewer', 'photos'],
        order: { postedAt: 'DESC' },
        take: 50,
      }),
      this.badgeRepo.find({
        where: { providerId: id, isActive: true, type: In(BADGE_KEYS) },
      }),
      this.offerRepo
        .createQueryBuilder('o')
        .where('o.provider_id = :id', { id })
        .andWhere('o.is_active = true')
        .andWhere("o.approval_status = 'approved'")
        .andWhere('o.starts_at <= NOW()')
        .andWhere('o.ends_at > NOW()')
        .orderBy('o.ends_at', 'ASC')
        .getMany(),
      this.sponsorRepo
        .createQueryBuilder('s')
        .where('s.provider_id = :id', { id })
        .andWhere('s.is_active = true')
        .andWhere('s.starts_at <= NOW()')
        .andWhere('s.ends_at > NOW()')
        .andWhere("(s.billing_mode = 'free' OR s.spent_amount < s.budget_amount)")
        .andWhere("s.approval_status = 'approved'")
        .getOne(),
      this.reviewRepo
        .createQueryBuilder('r')
        .select('COUNT(r.id)::int', 'totalReviews')
        .addSelect('COALESCE(AVG(r.star_rating)::numeric(2,1), 0)', 'avgRating')
        .addSelect("COUNT(CASE WHEN r.star_rating = 1 THEN 1 END)::int", 'r1')
        .addSelect("COUNT(CASE WHEN r.star_rating = 2 THEN 1 END)::int", 'r2')
        .addSelect("COUNT(CASE WHEN r.star_rating = 3 THEN 1 END)::int", 'r3')
        .addSelect("COUNT(CASE WHEN r.star_rating = 4 THEN 1 END)::int", 'r4')
        .addSelect("COUNT(CASE WHEN r.star_rating = 5 THEN 1 END)::int", 'r5')
        .where('r.providerId = :pid AND r.status = :status', { pid: id, status: 'active' })
        .getRawOne(),
    ]);

    const reviewCount = parseInt(reviewStats?.totalReviews || '0', 10);
    const rating = parseFloat(reviewStats?.avgRating || '0');
    const ratingDist = [
      parseInt(reviewStats?.r1 || '0', 10),
      parseInt(reviewStats?.r2 || '0', 10),
      parseInt(reviewStats?.r3 || '0', 10),
      parseInt(reviewStats?.r4 || '0', 10),
      parseInt(reviewStats?.r5 || '0', 10),
    ];

    const prices = products
      .map((p) => (p.price !== null && p.price !== undefined ? Number(p.price) : null))
      .filter((v): v is number => v !== null && !isNaN(v));
    const priceRange =
      prices.length > 0
        ? { min: Math.min(...prices), max: Math.max(...prices), currency: products[0]?.currency ?? 'INR' }
        : null;

    const categories = (provider.providerCategories ?? []).map((pc) => ({
      id: pc.category?.id,
      name: pc.category?.name,
      slug: pc.category?.slug,
    }));

    return {
      provider,
      categories,
      photos,
      products,
      reviews,
      // Live badges only, highest first (src/badges/badge-catalog.ts).
      badges: badges
        .filter((b) => !b.expiresAt || b.expiresAt > new Date())
        .sort((a, b) => badgeRank(a.type) - badgeRank(b.type))
        .map((b) => ({ id: b.id, type: b.type, source: b.source, reason: b.reason, since: b.createdAt, expiresAt: b.expiresAt })),
      activeOffers,
      isSponsored: !!activeSponsor,
      sponsorEndsAt: activeSponsor?.endsAt ?? null,
      stats: {
        rating: Number(rating.toFixed(2)),
        reviewCount,
        ratingDist,
        photoCount: photos.length,
        productCount: products.length,
        priceRange,
      },
    };
  }

  async findAll(paginationDto: ProviderPaginationDto) {
    const { page = 1, limit = 10, status, city, search } = paginationDto;
    const skip = (page - 1) * limit;

    const qb = this.providerRepo.createQueryBuilder('provider')
      .leftJoinAndSelect('provider.user', 'user')
      .where('provider.deletedAt IS NULL');

    if (status) qb.andWhere('provider.status = :status', { status });
    if (city) qb.andWhere('provider.city ILIKE :city', { city: `%${city}%` });
    if (search) {
      qb.andWhere('(provider.brandName ILIKE :search OR provider.description ILIKE :search OR provider.address ILIKE :search)', { search: `%${search}%` });
    }

    qb.orderBy('provider.createdAt', 'DESC').skip(skip).take(limit);

    const [providers, total] = await qb.getManyAndCount();
    return { data: providers, meta: { total, page, limit, totalPages: Math.ceil(total / limit) } };
  }

  async update(id: string, updateProviderDto: UpdateProviderDto, requestingUserId?: string) {
    const existingProvider = await this.providerRepo.findOneBy({ id });
    if (!existingProvider) throw new NotFoundException(`Provider with ID '${id}' not found`);

    // Ownership check — only the provider owner can update their profile
    if (requestingUserId && existingProvider.userId !== requestingUserId) {
      throw new ForbiddenException('You can only update your own provider');
    }

    // An owner can't feature their own listing or hand it to another account:
    // Featured is an admin decision, and the listing stays with its owner.
    if (requestingUserId) {
      delete updateProviderDto.isFeatured;
      delete updateProviderDto.userId;
      // An owner's new number needs an OTP, so it can only change through
      // PATCH :id/contact-number. Sending the current one again is harmless.
      if (updateProviderDto.contactNumber !== undefined) {
        const digits = (v: string | null | undefined) =>
          (v ?? '').replace(/\D/g, '').slice(-10);
        if (
          digits(updateProviderDto.contactNumber) !==
          digits(existingProvider.contactNumber)
        ) {
          throw new BadRequestException(
            'Change your contact number from Business details, with the OTP sent to the new number.',
          );
        }
        delete updateProviderDto.contactNumber;
      }
    }
    // Women-Led changes only through its own requests (WomenLedService).
    delete updateProviderDto.isWomenLed;

    // Content moderation: check brand name and description
    this.checkProviderContent(updateProviderDto.brandName, updateProviderDto.description);

    if (updateProviderDto.userId && updateProviderDto.userId !== existingProvider.userId) {
      const user = await this.userRepo.findOneBy({ id: updateProviderDto.userId });
      if (!user) throw new NotFoundException(`User with ID '${updateProviderDto.userId}' not found`);
      const existing = await this.providerRepo.findOneBy({ userId: updateProviderDto.userId });
      if (existing) throw new ConflictException(`Provider already exists for user with ID '${updateProviderDto.userId}'`);
    }

    const { latitude, longitude, ...rest } = updateProviderDto;
    const updateData: any = { ...rest };
    if (latitude !== undefined) updateData.latitude = latitude ? parseFloat(latitude) : null;
    if (longitude !== undefined) updateData.longitude = longitude ? parseFloat(longitude) : null;
    await this.providerRepo.update(id, updateData);
    // Customers who saved the business hear about new hours or address.
    void this.automations
      .onBusinessDetailsChanged(
        id,
        existingProvider,
        updateData as Partial<Provider>,
      )
      .catch(() => {});

    // Async logo re-fetch when website URL changes
    if (updateProviderDto.websiteUrl && updateProviderDto.websiteUrl !== existingProvider.websiteUrl) {
      this.scheduleWebsiteLogoFetch(id, updateProviderDto.websiteUrl);
    }

    return this.providerRepo.findOne({ where: { id }, relations: ['user'] });
  }

  async updateCategories(providerId: string, userId: string, categoryIds: string[]) {
    const provider = await this.providerRepo.findOneBy({ id: providerId });
    if (!provider) throw new NotFoundException(`Provider with ID '${providerId}' not found`);
    if (provider.userId !== userId) throw new ForbiddenException('You can only update your own provider categories');
    if (categoryIds.length > 2) throw new BadRequestException('Maximum 2 categories allowed');

    // Remove existing categories
    await this.providerCatRepo.delete({ providerId });

    // Insert new ones
    if (categoryIds.length > 0) {
      const entities = categoryIds.map((categoryId) =>
        this.providerCatRepo.create({ providerId, categoryId }),
      );
      await this.providerCatRepo.save(entities);
    }

    // Return updated categories
    const updated = await this.providerCatRepo.find({
      where: { providerId },
      relations: ['category'],
    });
    return updated.map((pc) => ({
      id: pc.category?.id,
      name: pc.category?.name,
      slug: pc.category?.slug,
    }));
  }

  /**
   * Find providers near a lat/lng using the Haversine formula.
   * When lat/lng are omitted, falls back to city-based or global browsing.
   * Optionally enriches with Google Distance Matrix (road distance + travel time).
   * Flow 1-c: Location-based provider discovery.
   */
  async findNearby(dto: NearbyProvidersDto) {
    const { lat, lng, radius = 10, page = 1, limit = 10, search, city, sortBy = 'distance', categoryIds, minRating, verifiedOnly, womenLedOnly } = dto;
    const offset = (page - 1) * limit;
    const hasLocation = lat != null && lng != null;

    // Haversine × 1.4 circuity factor — approximate road distance (km)
    const haversine = hasLocation
      ? `1.4 * 6371 * acos(LEAST(1.0, cos(radians(:lat)) * cos(radians(provider.latitude)) * cos(radians(provider.longitude) - radians(:lng)) + sin(radians(:lat)) * sin(radians(provider.latitude))))`
      : null;

    const qb = this.providerRepo
      .createQueryBuilder('provider')
      .leftJoinAndSelect('provider.user', 'user')
      .leftJoin(
        (sub) => sub
          .select('rv.provider_id', 'provider_id')
          .addSelect('COALESCE(AVG(rv.star_rating)::numeric(2,1), 0)', 'avg_rating')
          .addSelect('COALESCE(COUNT(rv.id)::int, 0)', 'review_count')
          .from('reviews', 'rv')
          .where("rv.status = 'active'")
          .groupBy('rv.provider_id'),
        'rs',
        'rs.provider_id = provider.id',
      )
      .addSelect('rs.avg_rating', 'avg_rating')
      .addSelect('COALESCE(rs.review_count, 0)', 'review_count')
      .addSelect(
        `(SELECT string_agg(DISTINCT cat.name, ', ' ORDER BY cat.name) FROM categories cat JOIN provider_categories pcat ON pcat.category_id = cat.id WHERE pcat.provider_id = provider.id)`,
        'services',
      )
      .andWhere('provider.status IN (:...statuses)', { statuses: verifiedOnly ? ['active'] : ['active', 'unverified'] })
      .andWhere('provider.isAvailable = true');

    // ── Location-based mode: Haversine distance + radius filter ──
    if (hasLocation) {
      qb.addSelect(haversine!, 'distance')
        .where('provider.latitude IS NOT NULL')
        .andWhere('provider.longitude IS NOT NULL')
        .andWhere('provider.status IN (:...statuses)', { statuses: verifiedOnly ? ['active'] : ['active', 'unverified'] })
        .andWhere('provider.isAvailable = true')
        .andWhere(`${haversine} <= :radius`, { lat, lng, radius })
        .setParameters({ lat, lng, radius });
    } else {
      // City-only / global mode — no distance filtering
      qb.addSelect('NULL::float', 'distance');
    }

    if (city) qb.andWhere('provider.city ILIKE :city', { city: `%${city}%` });
    if (search) {
      const prefixWords = search.replace(/[^\w\s]/g, ' ').trim().split(/\s+/).filter(Boolean);
      const prefixTsQuery = prefixWords.length > 0 ? prefixWords.map((w) => `${w}:*`).join(' & ') : '';
      qb.andWhere(
        `(provider.brandName ILIKE :search OR provider.description ILIKE :search
          OR (:prefixTsQuery <> '' AND to_tsvector('english', COALESCE(provider.brandName, '') || ' ' || COALESCE(provider.description, '')) @@ to_tsquery('english', :prefixTsQuery))
          OR provider.id IN (
            SELECT pc.provider_id FROM provider_categories pc
            JOIN categories c ON c.id = pc.category_id
            WHERE c.name ILIKE :search OR :searchExact = ANY(c.keywords)
          )
          OR :searchExact = ANY(provider.keywords)
        )`,
        { search: `%${search}%`, searchExact: search.trim().toLowerCase(), prefixTsQuery },
      );
    }
    if (categoryIds?.length) {
      qb.andWhere(
        `provider.id IN (
          SELECT pc.provider_id FROM provider_categories pc
          WHERE pc.category_id IN (:...categoryIds)
             OR pc.category_id IN (SELECT cc.id FROM categories cc WHERE cc.parent_id IN (:...categoryIds))
        )`,
        { categoryIds },
      );
    }
    if (minRating != null && minRating > 0) {
      qb.andWhere('rs.avg_rating >= :minRating', { minRating });
    }
    if (womenLedOnly) {
      qb.andWhere("provider.womenLedStatus = 'approved'");
    }

    if (dto.sinceDays) {
      qb.andWhere('provider.createdAt >= NOW() - INTERVAL :sinceDays', { sinceDays: `${dto.sinceDays} days` });
    }

    // Category pages: a business with a live boost that targets this category
    // (or is untargeted — it's already filtered to the category) leads the
    // list with a Sponsored tag. Counted as a serve; charged only on tap.
    let sponsoredExpr = 'false';
    if (categoryIds?.length && (await this.areBoostsEnabled())) {
      qb.leftJoin(
        (sub) => sub
          .select('sl.provider_id', 'provider_id')
          .addSelect('sl.id', 'listing_id')
          .addSelect('sl.target_category_ids', 'target_category_ids')
          .addSelect('sl.target_cities', 'target_cities')
          .addSelect('sl.target_radius', 'target_radius')
          .from('sponsored_listings', 'sl')
          .where('sl.is_active = true')
          .andWhere("sl.approval_status = 'approved'")
          .andWhere('sl.starts_at <= NOW() AND sl.ends_at >= NOW()')
          .andWhere("(sl.billing_mode = 'free' OR sl.spent_amount < sl.budget_amount)")
          .distinctOn(['sl.provider_id'])
          .orderBy('sl.provider_id')
          .addOrderBy('sl.priority', 'DESC')
          .addOrderBy('sl.cost_per_click', 'DESC'),
        'sp',
        'sp.provider_id = provider.id',
      );
      sponsoredExpr = `(sp.listing_id IS NOT NULL
        AND (sp.target_category_ids IS NULL OR cardinality(sp.target_category_ids) = 0
             OR sp.target_category_ids && CAST(:sponsorCategoryIds AS uuid[])
             OR sp.target_category_ids && ARRAY(SELECT sc.id FROM categories sc WHERE sc.parent_id = ANY(CAST(:sponsorCategoryIds AS uuid[]))))
        AND (sp.target_cities IS NULL OR cardinality(sp.target_cities) = 0 ${city ? 'OR :sponsorCity ILIKE ANY(sp.target_cities)' : 'OR true'})
        AND (sp.target_radius IS NULL ${hasLocation ? `OR ${haversine} <= sp.target_radius` : 'OR true'}))`;
      qb.setParameter('sponsorCategoryIds', categoryIds);
      if (city) qb.setParameter('sponsorCity', city);
      qb.addSelect(`CASE WHEN ${sponsoredExpr} THEN sp.listing_id END`, 'sponsored_listing_id');
    }

    // Add a computed column to rank verified (active) above unverified —
    // and matching sponsors above both
    qb.addSelect(
      `CASE WHEN ${sponsoredExpr} THEN -1 WHEN provider.status = 'active' THEN 0 ELSE 1 END`,
      'status_rank',
    );
    // Within each of those, a live deal leads: paid deals, then free ones.
    qb.addSelect(
      `COALESCE((SELECT MIN(CASE WHEN po.tier = 'free' THEN 1 ELSE 0 END)
                   FROM provider_offers po
                  WHERE po.provider_id = provider.id AND po.is_active = true
                    AND po.approval_status = 'approved'
                    AND po.starts_at <= NOW() AND po.ends_at > NOW()), 2)`,
      'deal_rank',
    );

    // Sort - verified (active) providers always rank above unverified
    if (hasLocation) {
      if (sortBy === 'distance') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('distance', 'ASC');
      } else if (sortBy === 'newest') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('provider.createdAt', 'DESC');
      } else if (sortBy === 'rating') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('avg_rating', 'DESC', 'NULLS LAST')
          .addOrderBy('distance', 'ASC');
      } else if (sortBy === 'reviews') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('review_count', 'DESC', 'NULLS LAST')
          .addOrderBy('avg_rating', 'DESC', 'NULLS LAST')
          .addOrderBy('distance', 'ASC');
      } else {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('distance', 'ASC');
      }
    } else {
      // No location — cannot sort by distance; use featured → newest fallback
      if (sortBy === 'rating') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('avg_rating', 'DESC', 'NULLS LAST')
          .addOrderBy('provider.isFeatured', 'DESC');
      } else if (sortBy === 'newest') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('provider.createdAt', 'DESC');
      } else if (sortBy === 'reviews') {
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('review_count', 'DESC', 'NULLS LAST')
          .addOrderBy('avg_rating', 'DESC', 'NULLS LAST');
      } else {
        // distance / relevance — fall back to featured → newest
        qb.orderBy('status_rank', 'ASC')
          .addOrderBy('deal_rank', 'ASC')
          .addOrderBy('provider.isFeatured', 'DESC')
          .addOrderBy('provider.createdAt', 'DESC');
      }
    }

    // Get total before pagination
    const total = await qb.getCount();

    // Get paginated results with distance
    const { raw, entities } = await qb.offset(offset).limit(limit).getRawAndEntities();

    // Merge Haversine distance + review stats into entities
    let data = entities.map((provider, i) => ({
      ...provider,
      distance: raw[i]?.distance != null ? parseFloat(parseFloat(raw[i].distance).toFixed(2)) : null,
      rating: raw[i]?.avg_rating ? parseFloat(parseFloat(raw[i].avg_rating).toFixed(1)) : null,
      reviewCount: parseInt(raw[i]?.review_count ?? '0', 10),
      services: raw[i]?.services || null,
      isSponsored: !!raw[i]?.sponsored_listing_id,
      sponsoredListingId: (raw[i]?.sponsored_listing_id as string | undefined) ?? undefined,
      roadDistance: null as string | null,
      roadDistanceMeters: null as number | null,
      travelTime: null as string | null,
      travelTimeSeconds: null as number | null,
    }));

    const servedListingIds = data.map((p) => p.sponsoredListingId).filter(Boolean);
    if (servedListingIds.length > 0) {
      this.sponsorRepo
        .createQueryBuilder()
        .update(SponsoredListing)
        .set({ impressions: () => 'impressions + 1' })
        .where('id IN (:...ids)', { ids: servedListingIds })
        .execute()
        .catch(() => {});
    }

    // Enrich with Distance Matrix (road distance + travel time) — only when coordinates are available
    if (hasLocation) {
      try {
        const destinations = data
          .filter((p) => p.latitude && p.longitude)
          .map((p) => ({ lat: Number(p.latitude), lng: Number(p.longitude) }));

        if (destinations.length > 0) {
          const matrix = await this.geocodeService.getDistanceMatrix(
            { lat: lat!, lng: lng! },
            destinations,
          );
          let mi = 0;
          data = data.map((p) => {
            if (p.latitude && p.longitude && mi < matrix.length) {
              const m = matrix[mi++];
              return {
                ...p,
                roadDistance: m.distanceText,
                roadDistanceMeters: m.distanceValue,
                travelTime: m.durationText,
                travelTimeSeconds: m.durationValue,
              };
            }
            return p;
          });
        }
      } catch {
        // Distance Matrix unavailable — Haversine distance still present
      }
    }

    return {
      data: await this.badgesService.attach(data),
      meta: { total, page, limit, totalPages: Math.ceil(total / limit), radius },
    };
  }

  /**
   * Women-Led Hub — paginated list of approved women-led providers with aggregate stats.
   * Sponsored women-led businesses appear first, then the rest sorted by chosen criteria.
   */
  async getWomenLedHub(opts: {
    page?: number;
    limit?: number;
    city?: string;
    categoryIds?: string[];
    sortBy?: 'rating' | 'newest' | 'reviews';
    minRating?: number;
    lat?: number;
    lng?: number;
    search?: string;
  }) {
    const { page = 1, limit = 12, city, categoryIds, sortBy = 'rating', minRating, lat, lng, search } = opts;
    const offset = (page - 1) * limit;
    const hasGeo = lat != null && lng != null;
    const now = new Date();

    const qb = this.providerRepo
      .createQueryBuilder('p')
      .select([
        'p.id AS id',
        'p.brand_name AS name',
        'p.profile_photo_url AS image',
        'p.banner_image_url AS "bannerImage"',
        'p.description AS description',
        'p.city AS city',
        'p.area AS area',
        'p.status AS status',
        'p.is_featured AS "isFeatured"',
        'p.is_available AS "isAvailable"',
        'p.created_at AS "createdAt"',
      ])
      .leftJoin(
        (sub) => sub
          .select('rv.provider_id', 'provider_id')
          .addSelect('COALESCE(AVG(rv.star_rating)::numeric(2,1), 0)', 'avg_rating')
          .addSelect('COALESCE(COUNT(rv.id)::int, 0)', 'review_count')
          .from('reviews', 'rv')
          .where("rv.status = 'active'")
          .groupBy('rv.provider_id'),
        'rs',
        'rs.provider_id = p.id',
      )
      .addSelect('COALESCE(rs.avg_rating, 0)', 'rating')
      .addSelect('COALESCE(rs.review_count, 0)', 'reviewCount')
      .addSelect(
        `(SELECT string_agg(DISTINCT c.name, ', ' ORDER BY c.name) FROM provider_categories pc JOIN categories c ON c.id = pc.category_id WHERE pc.provider_id = p.id)`,
        'services',
      )
      .addSelect(
        `(SELECT ph.image_url FROM photos ph WHERE ph.provider_id = p.id ORDER BY ph.display_order ASC LIMIT 1)`,
        'listingPhoto',
      )
      // Sponsored flag: check if provider has an active sponsored listing right now
      .leftJoin(
        'sponsored_listings', 'sl',
        `sl.provider_id = p.id AND sl.is_active = true AND sl.approval_status = 'approved' AND sl.starts_at <= :now AND sl.ends_at >= :now AND (sl.billing_mode = 'free' OR sl.spent_amount < sl.budget_amount)`,
      )
      .addSelect('CASE WHEN sl.id IS NOT NULL THEN true ELSE false END', 'isSponsored')
      .setParameter('now', now)
      .where('p.status IN (:...statuses)', { statuses: ['active', 'unverified'] })
      .andWhere("p.women_led_status = 'approved'");

    if (city) qb.andWhere('p.city ILIKE :city', { city: `%${city}%` });
    if (categoryIds?.length) {
      qb.andWhere(
        `p.id IN (SELECT pc.provider_id FROM provider_categories pc WHERE pc.category_id IN (:...categoryIds))`,
        { categoryIds },
      );
    }
    if (minRating != null && minRating > 0) {
      qb.andWhere('rs.avg_rating >= :minRating', { minRating });
    }
    if (search) {
      qb.andWhere(
        `(p.brand_name ILIKE :search OR p.description ILIKE :search OR EXISTS (SELECT 1 FROM provider_categories pc3 JOIN categories c3 ON c3.id = pc3.category_id WHERE pc3.provider_id = p.id AND c3.name ILIKE :search))`,
        { search: `%${search}%` },
      );
    }

    if (hasGeo) {
      const haversine = `1.4 * 6371 * acos(LEAST(1.0, cos(radians(:lat)) * cos(radians(p.latitude)) * cos(radians(p.longitude) - radians(:lng)) + sin(radians(:lat)) * sin(radians(p.latitude))))`;
      qb.addSelect(haversine, 'distance')
        .setParameters({ lat, lng });
    }

    // Sponsored first, then by chosen sort
    qb.orderBy('CASE WHEN sl.id IS NOT NULL THEN 0 ELSE 1 END', 'ASC');
    if (sortBy === 'newest') {
      qb.addOrderBy('p.created_at', 'DESC');
    } else if (sortBy === 'reviews') {
      qb.addOrderBy('rs.review_count', 'DESC', 'NULLS LAST').addOrderBy('rs.avg_rating', 'DESC', 'NULLS LAST');
    } else {
      qb.addOrderBy('rs.avg_rating', 'DESC', 'NULLS LAST').addOrderBy('p.created_at', 'DESC');
    }

    const totalQb = qb.clone();
    qb.offset(offset).limit(limit);

    const [raw, total] = await Promise.all([
      qb.getRawMany(),
      totalQb.getCount(),
    ]);

    // Aggregate stats — scoped to same filters (city/category) for accuracy
    let statsWhere = `p.women_led_status = 'approved' AND p.status IN ('active', 'unverified')`;
    const statsParams: any[] = [];
    if (city) {
      statsParams.push(`%${city}%`);
      statsWhere += ` AND p.city ILIKE $${statsParams.length}`;
    }
    if (categoryIds?.length) {
      statsParams.push(categoryIds);
      statsWhere += ` AND p.id IN (SELECT pc2.provider_id FROM provider_categories pc2 WHERE pc2.category_id = ANY($${statsParams.length}))`;
    }

    const statsResult = await this.providerRepo.query(`
      SELECT
        COUNT(DISTINCT p.id)::int AS total,
        COUNT(DISTINCT pc.category_id)::int AS "categoriesCovered",
        COALESCE(AVG(rs.avg_rating)::numeric(2,1), 0) AS "avgRating"
      FROM providers p
      LEFT JOIN (
        SELECT rv.provider_id, AVG(rv.star_rating)::numeric(2,1) AS avg_rating
        FROM reviews rv WHERE rv.status = 'active' GROUP BY rv.provider_id
      ) rs ON rs.provider_id = p.id
      LEFT JOIN provider_categories pc ON pc.provider_id = p.id
      WHERE ${statsWhere}
    `, statsParams);

    const providers = raw.map((r: any) => ({
      id: r.id,
      name: r.name,
      // The logo is the business's own mark, so it leads on the card; the banner is the fallback.
      image: r.image || r.bannerImage || r.listingPhoto,
      description: r.description,
      city: r.city,
      area: r.area,
      location: [r.area, r.city].filter(Boolean).join(', '),
      rating: parseFloat(r.rating) || 0,
      reviewCount: parseInt(r.reviewCount, 10) || 0,
      services: r.services || null,
      verified: r.status === 'active',
      isFeatured: r.isFeatured,
      isAvailable: r.isAvailable,
      isWomenLed: true,
      isSponsored: r.isSponsored === true || r.isSponsored === 'true',
      distance: r.distance ? parseFloat(parseFloat(r.distance).toFixed(1)) : null,
    }));

    return {
      providers,
      stats: statsResult[0] || { total: 0, categoriesCovered: 0, avgRating: 0 },
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) },
    };
  }

  /**
   * Get featured providers near a location.
   * Flow 1-b: Returns providers marked as is_featured, ordered by distance.
   * Falls back to nearest active providers if none are featured.
   */
  async findFeatured(lat: number, lng: number, radius: number = 25) {
    const haversine = `
      1.4 * 6371 * acos(
        LEAST(1.0, cos(radians(:lat)) * cos(radians(provider.latitude))
        * cos(radians(provider.longitude) - radians(:lng))
        + sin(radians(:lat)) * sin(radians(provider.latitude)))
      )
    `;

    // First try: featured providers within radius
    let { raw, entities } = await this.providerRepo
      .createQueryBuilder('provider')
      .leftJoinAndSelect('provider.user', 'user')
      .addSelect(haversine, 'distance')
      .where('provider.latitude IS NOT NULL')
      .andWhere('provider.longitude IS NOT NULL')
      .andWhere('provider.status IN (:...statuses)', { statuses: ['active', 'unverified'] })
      .andWhere('provider.isFeatured = :featured', { featured: true })
      .andWhere(`${haversine} <= :radius`)
      .setParameters({ lat, lng, radius })
      .addSelect("CASE WHEN provider.status = 'active' THEN 0 ELSE 1 END", 'status_rank')
      .orderBy('status_rank', 'ASC')
      .addOrderBy('distance', 'ASC')
      .limit(10)
      .getRawAndEntities();

    // Fallback: if no featured providers, return nearest ones
    if (entities.length === 0) {
      ({ raw, entities } = await this.providerRepo
        .createQueryBuilder('provider')
        .leftJoinAndSelect('provider.user', 'user')
        .addSelect(haversine, 'distance')
        .where('provider.latitude IS NOT NULL')
        .andWhere('provider.longitude IS NOT NULL')
        .andWhere('provider.status IN (:...statuses)', { statuses: ['active', 'unverified'] })
        .andWhere(`${haversine} <= :radius`)
        .setParameters({ lat, lng, radius })
        .addSelect("CASE WHEN provider.status = 'active' THEN 0 ELSE 1 END", 'status_rank')
        .orderBy('status_rank', 'ASC')
        .addOrderBy('distance', 'ASC')
        .limit(10)
        .getRawAndEntities());
    }

    return entities.map((provider, i) => ({
      ...provider,
      distance: parseFloat(parseFloat(raw[i]?.distance ?? '0').toFixed(2)),
    }));
  }

  async getAnalytics(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    // Product count
    const totalProducts = await this.productRepo.count({ where: { providerId: provider.id } });

    // Reviews — SQL aggregation for stats, limited load for recent reviews
    const [reviewStats, recentReviews, totalEnquiries] = await Promise.all([
      this.reviewRepo
        .createQueryBuilder('r')
        .select('COUNT(r.id)::int', 'totalReviews')
        .addSelect('COALESCE(AVG(r.star_rating)::numeric(2,1), 0)', 'averageRating')
        .addSelect("COUNT(CASE WHEN r.star_rating = 1 THEN 1 END)::int", 'r1')
        .addSelect("COUNT(CASE WHEN r.star_rating = 2 THEN 1 END)::int", 'r2')
        .addSelect("COUNT(CASE WHEN r.star_rating = 3 THEN 1 END)::int", 'r3')
        .addSelect("COUNT(CASE WHEN r.star_rating = 4 THEN 1 END)::int", 'r4')
        .addSelect("COUNT(CASE WHEN r.star_rating = 5 THEN 1 END)::int", 'r5')
        .where('r.providerId = :pid', { pid: provider.id })
        .getRawOne(),
      this.reviewRepo.find({
        where: { providerId: provider.id },
        relations: ['reviewer'],
        order: { postedAt: 'DESC' },
        take: 5,
      }),
      this.participantRepo
        .createQueryBuilder('cp')
        .where('cp.userId = :userId AND cp.role = :role', { userId, role: 'provider' })
        .getCount(),
    ]);

    const totalReviews = parseInt(reviewStats?.totalReviews || '0', 10);
    const averageRating = parseFloat(reviewStats?.averageRating || '0');
    const ratingBreakdown = {
      1: parseInt(reviewStats?.r1 || '0', 10),
      2: parseInt(reviewStats?.r2 || '0', 10),
      3: parseInt(reviewStats?.r3 || '0', 10),
      4: parseInt(reviewStats?.r4 || '0', 10),
      5: parseInt(reviewStats?.r5 || '0', 10),
    };

    return {
      totalProducts,
      totalReviews,
      averageRating,
      totalEnquiries,
      ratingBreakdown,
      recentReviews: recentReviews.map((r) => ({
        id: r.id,
        starRating: r.starRating,
        reviewText: r.reviewText,
        postedAt: r.postedAt,
        reviewer: r.reviewer ? { id: r.reviewer.id, name: r.reviewer.name } : null,
      })),
    };
  }

  // ─── Offer / Deal CRUD ──────────────────────────────────────────────

  async createOffer(userId: string, dto: CreateOfferDto) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found. Please register as a provider first.');

    // Content moderation on offer text
    if (dto.title) {
      const titleCheck = this.contentSanitizer.check(dto.title);
      if (titleCheck.flagged) {
        throw new BadRequestException('Your deal title contains inappropriate language. Please revise.');
      }
    }
    if (dto.description) {
      const descCheck = this.contentSanitizer.check(dto.description);
      if (descCheck.flagged) {
        throw new BadRequestException('Your deal description contains inappropriate language. Please revise.');
      }
    }

    const startsAt = new Date(dto.startsAt);
    if (new Date(dto.endsAt) <= startsAt) {
      throw new BadRequestException('End date must be after start date');
    }
    if (startsAt.getTime() > Date.now() + 30 * DAY_MS) {
      throw new BadRequestException('A deal can be scheduled to start up to 30 days ahead.');
    }

    // ─── Deal limits (subscription-aware) ────────────────────────────
    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });
    const monetizationOn = (await this.dealSetting('deals_monetization_enabled', 'false')) === 'true';
    const rules = await loadDealRules((k, f) => this.dealSetting(k, f));

    // Without monetization the old lifetime cap still applies; with it, paid
    // deals are unlimited and only live slots are capped.
    if (!monetizationOn) {
      const maxTotalDeals = subscription?.plan ? subscription.plan.maxTotalDeals : 5;
      if (maxTotalDeals !== -1) {
        const totalOffers = await this.offerRepo.count({ where: { providerId: provider.id } });
        if (totalOffers >= maxTotalDeals) {
          throw new ForbiddenException(
            `You have reached the maximum of ${maxTotalDeals} deals. Please upgrade your plan to create more.`,
          );
        }
      }
    }

    const maxActiveDeals = subscription?.plan ? subscription.plan.maxActiveDeals : 3;
    if (maxActiveDeals !== -1) {
      const now = new Date();
      const activeCount = await this.offerRepo
        .createQueryBuilder('o')
        .where('o.providerId = :pid', { pid: provider.id })
        .andWhere('o.isActive = true')
        .andWhere('o.endsAt > :now', { now })
        .andWhere('o.startsAt <= :now', { now })
        .getCount();
      if (activeCount >= maxActiveDeals) {
        throw new BadRequestException(
          `You can have at most ${maxActiveDeals} active deals at a time. Deactivate or wait for one to expire.`,
        );
      }
    }

    // ─── Which kind of deal this is ──────────────────────────────────
    const freeQuota = parseInt(
      provider.womenLedStatus === 'approved'
        ? await this.dealSetting('women_led_free_deals_lifetime', '5')
        : await this.dealSetting('free_deal_quota_lifetime', '2'),
      10,
    );
    const freeLeft = freeQuota - provider.freeDealsCreated;

    return this.dataSource.transaction(async (m) => {
      // A deal bought but not yet published (older apps pay first, then create).
      const unusedPayment = async () => {
        const [row] = await m.query(
          `SELECT id FROM payments
            WHERE provider_id = $1 AND type = 'deal_creation' AND status = 'succeeded'
              AND COALESCE(metadata->>'purpose', 'create') = 'create'
              AND metadata->>'offerId' IS NULL
            ORDER BY created_at
            LIMIT 1
            FOR UPDATE SKIP LOCKED`,
          [provider.id],
        );
        return (row?.id as string | undefined) ?? null;
      };

      let tier: DealTier;
      let paymentId: string | null = null;
      if (!monetizationOn) {
        tier = 'free';
      } else if (subscription?.plan) {
        tier = 'plan';
      } else if (dto.tier === 'paid' || (!dto.tier && (paymentId = await unusedPayment()))) {
        paymentId = paymentId ?? (await unusedPayment());
        if (!paymentId) {
          throw new ForbiddenException('Complete the payment to publish a 15-day deal.');
        }
        tier = 'paid';
      } else if (freeLeft > 0) {
        tier = 'free';
      } else {
        throw new ForbiddenException(
          `Your ${freeQuota} free deals are used. Publish this one as a 15-day deal.`,
        );
      }

      // Nothing to sell when monetization is off, so deals get the long limit.
      const days = monetizationOn ? maxDaysFor(tier, rules) : rules.paidMaxDays;

      if (tier === 'free' && freeLeft > 0) {
        await m.increment(Provider, { id: provider.id }, 'freeDealsCreated', 1);
      }

      const offer = await m.save(
        m.create(ProviderOffer, {
          providerId: provider.id,
          title: dto.title,
          description: dto.description ?? null,
          discountType: dto.discountType,
          discountValue: dto.discountValue,
          minOrderAmount: dto.minOrderAmount ?? null,
          maxDiscount: dto.maxDiscount ?? null,
          startsAt,
          endsAt: capEnd(startsAt, new Date(dto.endsAt), days),
          usageLimit: dto.usageLimit ?? null,
          isActive: true,
          approvalStatus: 'approved' as const,
          tier,
          daysAllowed: days,
        }),
      );

      if (paymentId) {
        await m.query(
          `UPDATE payments SET metadata = COALESCE(metadata, '{}'::jsonb) || jsonb_build_object('offerId', $2::text)
            WHERE id = $1`,
          [paymentId, offer.id],
        );
      }
      return offer;
    });
  }

  private async dealSetting(key: string, fallback: string): Promise<string> {
    const row = await this.settingRepo.findOneBy({ key });
    return row?.value ?? fallback;
  }

  async getOfferLimits(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const totalOffers = await this.offerRepo.count({ where: { providerId: provider.id } });

    const now = new Date();
    const activeCount = await this.offerRepo
      .createQueryBuilder('o')
      .where('o.providerId = :pid', { pid: provider.id })
      .andWhere('o.isActive = true')
      .andWhere('o.endsAt > :now', { now })
      .andWhere('o.startsAt <= :now', { now })
      .getCount();

    // Check subscription for higher limits
    let maxTotalDeals = 5;
    let maxActiveDeals = 3;
    let planName: string | null = null;

    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });

    if (subscription?.plan) {
      maxTotalDeals = subscription.plan.maxTotalDeals;
      maxActiveDeals = subscription.plan.maxActiveDeals;
      planName = subscription.plan.name;
    }

    const monetizationOn = (await this.dealSetting('deals_monetization_enabled', 'false')) === 'true';
    const rules = await loadDealRules((k, f) => this.dealSetting(k, f));
    const freeQuota = parseInt(
      provider.womenLedStatus === 'approved'
        ? await this.dealSetting('women_led_free_deals_lifetime', '5')
        : await this.dealSetting('free_deal_quota_lifetime', '2'),
      10,
    );
    const freeRemaining = Math.max(0, freeQuota - provider.freeDealsCreated);
    // With monetization on, paid deals have no lifetime cap.
    if (monetizationOn && !subscription?.plan) maxTotalDeals = -1;

    return {
      totalDeals: totalOffers,
      maxTotalDeals,
      activeDeals: activeCount,
      maxActiveDeals,
      requiresPayment: monetizationOn
        ? !subscription?.plan && freeRemaining <= 0
        : maxTotalDeals !== -1 && totalOffers >= maxTotalDeals,
      currentPlan: planName,
      monetizationEnabled: monetizationOn,
      freeQuota,
      freeRemaining,
      freeMaxDays: monetizationOn ? rules.freeMaxDays : rules.paidMaxDays,
      paidMaxDays: rules.paidMaxDays,
      extensionDays: rules.extensionDays,
      extensionPrice: rules.extensionPrice,
    };
  }

  async getMyOffers(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const offers = await this.offerRepo.find({
      where: { providerId: provider.id },
      order: { createdAt: 'DESC' },
    });
    if (offers.length === 0) return offers;

    // How each deal did: people who saw it and people who tapped it.
    const stats: { entity_id: string; views: string; taps: string }[] = await this.dataSource.query(
      `SELECT entity_id,
              count(*) FILTER (WHERE event_type = 'impression') AS views,
              count(*) FILTER (WHERE event_type = 'click') AS taps
         FROM ad_events
        WHERE entity_type = 'provider_offer' AND entity_id = ANY($1::uuid[])
        GROUP BY entity_id`,
      [offers.map((o) => o.id)],
    );
    const byId = new Map(stats.map((r) => [r.entity_id, r]));
    return offers.map((o) => ({
      ...o,
      views: Number(byId.get(o.id)?.views ?? 0),
      taps: Number(byId.get(o.id)?.taps ?? 0),
    }));
  }

  async updateOffer(userId: string, offerId: string, dto: UpdateOfferDto) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const offer = await this.offerRepo.findOneBy({ id: offerId });
    if (!offer) throw new NotFoundException('Offer not found');
    if (offer.providerId !== provider.id) throw new BadRequestException('You do not own this offer');

    // Content moderation on offer text
    if (dto.title) {
      const titleCheck = this.contentSanitizer.check(dto.title);
      if (titleCheck.flagged) {
        throw new BadRequestException('Your deal title contains inappropriate language. Please revise.');
      }
    }
    if (dto.description) {
      const descCheck = this.contentSanitizer.check(dto.description);
      if (descCheck.flagged) {
        throw new BadRequestException('Your deal description contains inappropriate language. Please revise.');
      }
    }

    // Once a deal is live its start can't move — that would stretch its run.
    const now = new Date();
    let startsAt = offer.startsAt;
    if (dto.startsAt && offer.startsAt > now) {
      startsAt = new Date(dto.startsAt);
      if (startsAt.getTime() > now.getTime() + 30 * DAY_MS) {
        throw new BadRequestException('A deal can be scheduled to start up to 30 days ahead.');
      }
    }
    let endsAt = dto.endsAt ? new Date(dto.endsAt) : offer.endsAt;
    if (endsAt <= startsAt) {
      throw new BadRequestException('End date must be after start date');
    }
    // A longer run is bought with an extension, not an edit.
    if (offer.daysAllowed) endsAt = capEnd(startsAt, endsAt, offer.daysAllowed);

    Object.assign(offer, {
      ...(dto.title !== undefined && { title: dto.title }),
      ...(dto.description !== undefined && { description: dto.description }),
      ...(dto.discountType !== undefined && { discountType: dto.discountType }),
      ...(dto.discountValue !== undefined && { discountValue: dto.discountValue }),
      ...(dto.minOrderAmount !== undefined && { minOrderAmount: dto.minOrderAmount }),
      ...(dto.maxDiscount !== undefined && { maxDiscount: dto.maxDiscount }),
      startsAt,
      endsAt,
      ...(dto.usageLimit !== undefined && { usageLimit: dto.usageLimit }),
    });

    return this.offerRepo.save(offer);
  }

  async deleteOffer(userId: string, offerId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const offer = await this.offerRepo.findOneBy({ id: offerId });
    if (!offer) throw new NotFoundException('Offer not found');
    if (offer.providerId !== provider.id) throw new BadRequestException('You do not own this offer');

    await this.offerRepo.remove(offer);
    return { deleted: true };
  }

  // ─── Sponsorship CRUD ─────────────────────────────────────────────

  async createSponsorship(userId: string, dto: CreateSponsorshipDto) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    if (!(await this.areBoostsEnabled())) {
      throw new BadRequestException('Boosts are currently unavailable. Please check back soon.');
    }

    if (new Date(dto.endsAt) <= new Date(dto.startsAt)) {
      throw new BadRequestException('End date must be after start date');
    }

    // This endpoint bypasses checkout entirely, so a provider must not be able
    // to put themselves live for free. Honour the admin flag: when approval is
    // required the listing waits in the admin queue, inactive, until approved.
    const approvalSetting = await this.settingRepo.findOneBy({ key: 'sponsorship_requires_approval' });
    const requiresApproval = (approvalSetting?.value ?? 'true') === 'true';

    const listing = this.sponsorRepo.create({
      providerId: provider.id,
      type: dto.type,
      budgetAmount: dto.budgetAmount,
      costPerClick: dto.costPerClick ?? 5,
      targetCategoryIds: dto.targetCategoryIds ?? null,
      targetCities: dto.targetCities ?? null,
      targetRadius: dto.targetRadius ?? null,
      startsAt: new Date(dto.startsAt),
      endsAt: new Date(dto.endsAt),
      isActive: !requiresApproval,
      approvalStatus: requiresApproval ? 'pending_approval' : 'approved',
    });

    return this.sponsorRepo.save(listing);
  }

  async getMySponsorships(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const listings = await this.sponsorRepo.find({
      where: { providerId: provider.id },
      order: { createdAt: 'DESC' },
    });
    // Admin bookkeeping (private notes, which admin placed or stopped it) is
    // never shown to the provider.
    const adminOnly = ['internalNote', 'createdByAdminId', 'stoppedBy', 'stoppedReason'];
    return listings.map((listing) => ({
      ...Object.fromEntries(Object.entries(listing).filter(([key]) => !adminOnly.includes(key))),
      // The free boost earned with the catalogue: the app labels it and still
      // lets the owner buy a plan while it runs.
      isTrial: listing.internalNote === CATALOGUE_REWARD_NOTE,
    }));
  }

  async updateSponsorship(userId: string, id: string, dto: UpdateSponsorshipDto) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const listing = await this.sponsorRepo.findOneBy({ id });
    if (!listing) throw new NotFoundException('Sponsorship not found');
    if (listing.providerId !== provider.id) throw new BadRequestException('You do not own this sponsorship');

    // Providers can only toggle isActive (pause/resume) — not modify budget/dates
    // Budget and date changes require admin or a new purchase
    if (dto.budgetAmount !== undefined || dto.endsAt !== undefined) {
      throw new BadRequestException('Budget and date changes are not allowed. Please create a new sponsorship.');
    }

    if (dto.isActive !== undefined) {
      // Block resume if expired
      if (dto.isActive && new Date(listing.endsAt) <= new Date()) {
        throw new BadRequestException('Cannot resume an expired sponsorship');
      }
      // A boost the admin stopped, or one still awaiting approval, is the admin's to turn back on.
      if (dto.isActive && (listing.stoppedAt || listing.approvalStatus !== 'approved')) {
        throw new BadRequestException('This boost was paused by Tijarah. Please contact support to resume it.');
      }
      // Block resume if budget exhausted (complimentary placements have no budget)
      if (dto.isActive && listing.billingMode === 'paid' && Number(listing.spentAmount) >= Number(listing.budgetAmount)) {
        throw new BadRequestException('Cannot resume — budget is fully exhausted');
      }
      listing.isActive = dto.isActive;
    }

    return this.sponsorRepo.save(listing);
  }

  /** True when the platform-wide boost/sponsorship master switch is on. */
  private async areBoostsEnabled() {
    const row = await this.settingRepo.findOneBy({ key: 'sponsorships_enabled' });
    return row?.value === 'true';
  }

  async getSponsorshipPlans() {
    // Nothing is purchasable while the master switch is off — an empty list
    // keeps the response shape intact for older app builds.
    if (!(await this.areBoostsEnabled())) return [];

    // Read plan configuration from system settings (JSON), fallback to defaults
    const plansSetting = await this.settingRepo.findOneBy({ key: 'sponsorship_plans' });

    if (plansSetting) {
      try {
        const plans = JSON.parse(plansSetting.value);
        if (Array.isArray(plans) && plans.length > 0) return plans;
      } catch { /* fall through to defaults */ }
    }

    return [
      {
        id: 'basic',
        name: 'Basic Boost',
        type: 'inline' as const,
        price: 499,
        duration: 7,
        features: ['Appear in search results', 'Basic analytics', '~500 impressions'],
        recommended: false,
      },
      {
        id: 'standard',
        name: 'Standard Spotlight',
        type: 'carousel' as const,
        price: 1499,
        duration: 14,
        features: ['Featured in carousel', 'Priority in search', 'Detailed analytics', '~2000 impressions'],
        recommended: true,
      },
      {
        id: 'premium',
        name: 'Premium Top Result',
        type: 'top_result' as const,
        price: 2999,
        duration: 30,
        features: ['Always top of search', 'Carousel + inline placement', 'Full analytics dashboard', '~5000 impressions', 'Priority support'],
        recommended: false,
      },
    ];
  }

  // ─── Provider Warnings ────────────────────────────────────────────

  async getMyWarnings(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    return this.warningRepo.find({
      where: { providerId: provider.id },
      order: { createdAt: 'DESC' },
    });
  }

  async getMyWarningsUnreadCount(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) return { unreadCount: 0 };
    const unreadCount = await this.warningRepo.count({
      where: { providerId: provider.id, isRead: false },
    });
    return { unreadCount };
  }

  async markWarningRead(userId: string, warningId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    const warning = await this.warningRepo.findOneBy({ id: warningId });
    if (!warning || warning.providerId !== provider.id) {
      throw new NotFoundException('Warning not found');
    }
    if (!warning.isRead) {
      warning.isRead = true;
      warning.readAt = new Date();
      await this.warningRepo.save(warning);
    }
    return warning;
  }

  // ─── Provider Disable / Enable / Delete ────────────────────────────

  /** Get the configured cooldown hours from system settings */
  private async getDisableCooldownHours(): Promise<number> {
    const setting = await this.settingRepo.findOneBy({ key: 'provider_disable_cooldown_hours' });
    return setting ? parseInt(setting.value, 10) || 48 : 48;
  }

  /** Check if cooldown enforcement is enabled */
  private async isCooldownEnabled(): Promise<boolean> {
    const setting = await this.settingRepo.findOneBy({ key: 'provider_disable_cooldown_enabled' });
    return setting ? setting.value === 'true' : true;
  }

  /**
   * Hours until someone whose business was deleted can list a new one (0: now).
   * The same cooldown, and the same settings, as re-enabling a disabled business.
   */
  private async listAgainInHours(deletedAt: Date): Promise<number> {
    if (!(await this.isCooldownEnabled())) return 0;
    const remaining = (await this.getDisableCooldownHours()) * 60 * 60 * 1000 - (Date.now() - new Date(deletedAt).getTime());
    return remaining > 0 ? Math.ceil(remaining / (60 * 60 * 1000)) : 0;
  }

  private async assertCanListAgain(removed: Provider): Promise<void> {
    if (!removed.deletedAt) return;
    const hours = await this.listAgainInHours(removed.deletedAt);
    if (hours > 0) {
      throw new BadRequestException(
        `Your last business was removed recently. You can list a new one in ${hours} more hour${hours === 1 ? '' : 's'}.`,
      );
    }
  }

  /** Get cooldown status for the authenticated user's provider */
  async getCooldownStatus(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) return { canReEnable: true, disableRemainingHours: null, disabledAt: null, cooldownHours: 48 };

    const cooldownHours = await this.getDisableCooldownHours();
    const cooldownEnabled = await this.isCooldownEnabled();

    if (!provider.disabledAt || !cooldownEnabled) {
      return { canReEnable: true, disableRemainingHours: null, disabledAt: provider.disabledAt?.toISOString() || null, cooldownHours };
    }

    const elapsed = Date.now() - provider.disabledAt.getTime();
    const cooldownMs = cooldownHours * 60 * 60 * 1000;
    const remaining = cooldownMs - elapsed;

    if (remaining <= 0) {
      return { canReEnable: true, disableRemainingHours: 0, disabledAt: provider.disabledAt.toISOString(), cooldownHours };
    }

    return {
      canReEnable: false,
      disableRemainingHours: Math.ceil(remaining / (60 * 60 * 1000)),
      disabledAt: provider.disabledAt.toISOString(),
      cooldownHours,
    };
  }

  /** Disable the provider — hides from all listings but preserves data */
  async disableMyProvider(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.deletedAt) throw new BadRequestException('Provider has been deleted');

    provider.status = 'disabled';
    provider.disabledAt = new Date();
    await this.providerRepo.save(provider);

    // Switch user back to customer mode
    await this.userRepo.update(userId, { preferredMode: 'customer' } as any);

    const cooldownHours = await this.getDisableCooldownHours();
    return { message: 'Provider disabled successfully', status: 'disabled', cooldownHours };
  }

  /** Re-enable a disabled provider — restores to active/unverified */
  async enableMyProvider(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.deletedAt) throw new BadRequestException('Provider has been deleted');
    if (provider.status !== 'disabled') throw new BadRequestException('Provider is not disabled');

    // Enforce cooldown
    const cooldownEnabled = await this.isCooldownEnabled();
    if (cooldownEnabled && provider.disabledAt) {
      const cooldownHours = await this.getDisableCooldownHours();
      const elapsed = Date.now() - provider.disabledAt.getTime();
      const cooldownMs = cooldownHours * 60 * 60 * 1000;
      if (elapsed < cooldownMs) {
        const remainingHours = Math.ceil((cooldownMs - elapsed) / (60 * 60 * 1000));
        throw new BadRequestException(
          `Provider cannot be re-enabled yet. Please wait ${remainingHours} more hour${remainingHours === 1 ? '' : 's'}. Cooldown period: ${cooldownHours} hours.`,
        );
      }
    }

    // Check if they had a verified status before — restore accordingly
    const verification = await this.verRepo.findOneBy({ userId });
    provider.status = verification?.status === 'approved' ? 'active' : 'unverified';
    provider.isAvailable = true;
    provider.disabledAt = null;
    await this.providerRepo.save(provider);

    return { message: 'Provider enabled successfully', status: provider.status };
  }

  /** Soft-delete the provider — marks as deleted and hides from all listings */
  async deleteMyProvider(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    if (provider.deletedAt) throw new BadRequestException('Provider has already been deleted');

    provider.status = 'disabled';
    provider.deletedAt = new Date();
    await this.providerRepo.save(provider);

    // Switch user back to customer mode
    await this.userRepo.update(userId, { preferredMode: 'customer' } as any);

    return { message: 'Provider deleted successfully' };
  }

  private checkProviderContent(brandName?: string, description?: string | null) {
    const fieldsToCheck = [
      { label: 'brand name', value: brandName },
      { label: 'description', value: description },
    ];
    for (const field of fieldsToCheck) {
      if (field.value && typeof field.value === 'string') {
        const check = this.contentSanitizer.check(field.value);
        if (check.flagged) {
          throw new BadRequestException(
            `Your ${field.label} contains inappropriate language. Please revise and try again.`,
          );
        }
      }
    }
  }

  private async requiresApproval(settingKey: string): Promise<boolean> {
    const setting = await this.settingRepo.findOneBy({ key: settingKey });
    return setting?.value === 'true';
  }
}
