import { AutomationsService } from '../automations/automations.service';
import {
  Injectable,
  Inject,
  NotFoundException,
  BadRequestException,
  ConflictException,
  Logger,
} from '@nestjs/common';
import { InjectRepository } from '@nestjs/typeorm';
import { DataSource, In, Repository } from 'typeorm';
import { ConfigService } from '@nestjs/config';
import { createHmac, timingSafeEqual } from 'crypto';
import Razorpay from 'razorpay';
import { RAZORPAY_CLIENT } from './razorpay.provider';
import { Payment, PaymentStatus } from '../entities/payment.entity';
import { Provider } from '../entities/provider.entity';
import { SponsoredListing } from '../entities/sponsored-listing.entity';
import {
  ProviderLead,
  type LeadUnlockMethod,
} from '../entities/provider-lead.entity';
import { Subscription } from '../entities/subscription.entity';
import { SubscriptionPlan } from '../entities/subscription-plan.entity';
import { Voucher } from '../entities/voucher.entity';
import { VoucherRedemption } from '../entities/voucher-redemption.entity';
import { SystemSetting } from '../entities/system-setting.entity';
import { ProviderOffer } from '../entities/provider-offer.entity';
import { DAY_MS, daysBetween, loadDealRules } from '../providers/deal-rules';
import { NotificationDispatchService } from '../notifications/notification-dispatch.service';
import {
  CATALOGUE_REWARD_NOTE,
  defaultBoostTargeting,
} from '../common/boost-targeting';

/** No boost runs longer than this, whatever the plan setting says. */
const MAX_BOOST_DAYS = 120;
import { AppleVerifyService } from './apple-verify.service';
import {
  AdminPaymentListQueryDto,
  AdminRevenueQueryDto,
  AdminSubscriptionListQueryDto,
  RevenueGranularity,
} from './dto/admin-payment-query.dto';
import {
  CreateSponsorshipCheckoutDto,
  CreateLeadUnlockCheckoutDto,
  CreateSubscriptionCheckoutDto,
  CreateDealCreationCheckoutDto,
} from './dto/payment.dto';

@Injectable()
export class PaymentService {
  private readonly logger = new Logger(PaymentService.name);

  constructor(
    @Inject(RAZORPAY_CLIENT) private readonly razorpay: Razorpay,
    @InjectRepository(Payment)
    private readonly paymentRepo: Repository<Payment>,
    @InjectRepository(Provider)
    private readonly providerRepo: Repository<Provider>,
    @InjectRepository(SponsoredListing)
    private readonly sponsoredListingRepo: Repository<SponsoredListing>,
    @InjectRepository(ProviderLead)
    private readonly leadRepo: Repository<ProviderLead>,
    @InjectRepository(Subscription)
    private readonly subscriptionRepo: Repository<Subscription>,
    @InjectRepository(SubscriptionPlan)
    private readonly planRepo: Repository<SubscriptionPlan>,
    @InjectRepository(Voucher)
    private readonly voucherRepo: Repository<Voucher>,
    @InjectRepository(VoucherRedemption)
    private readonly redemptionRepo: Repository<VoucherRedemption>,
    @InjectRepository(SystemSetting)
    private readonly settingsRepo: Repository<SystemSetting>,
    @InjectRepository(ProviderOffer)
    private readonly offerRepo: Repository<ProviderOffer>,
    private readonly config: ConfigService,
    private readonly notificationDispatch: NotificationDispatchService,
    private readonly appleVerify: AppleVerifyService,
    private readonly dataSource: DataSource,
    private readonly automations: AutomationsService,
  ) {}

  // ──────────────────────────────────────────
  // Razorpay Customer Management
  // ──────────────────────────────────────────

  async getOrCreateRazorpayCustomer(provider: Provider): Promise<string> {
    if (provider.gatewayCustomerId) {
      return provider.gatewayCustomerId;
    }

    const user = await this.providerRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'u')
      .where('p.id = :id', { id: provider.id })
      .getOne();

    const customer = await (this.razorpay.customers as any).create({
      name: provider.brandName,
      email: user?.user?.email ?? undefined,
      contact: provider.contactNumber ?? undefined,
      notes: { providerId: provider.id, userId: provider.userId },
    });

    await this.providerRepo.update(provider.id, {
      gatewayCustomerId: customer.id,
    });
    provider.gatewayCustomerId = customer.id;

    return customer.id;
  }

  // ──────────────────────────────────────────
  // Sponsorship Checkout (Razorpay Order)
  // ──────────────────────────────────────────

  async createSponsorshipCheckout(
    userId: string,
    dto: CreateSponsorshipCheckoutDto,
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    // Boosts are one feature behind one master switch. While it is off nothing
    // serves anywhere, so refuse the sale rather than take money for a window
    // we already know will be dark.
    const boostsEnabled = await this.settingsRepo.findOneBy({
      key: 'sponsorships_enabled',
    });
    if (boostsEnabled?.value !== 'true') {
      throw new BadRequestException(
        'Boosts are currently unavailable. Please check back soon.',
      );
    }

    // ── Prevent duplicate/overlapping boosts (anti double-charge) ──
    // A provider can't start a new boost of a placement type they already have
    // running. Enforced server-side so the API can't be used to bypass the UI.
    const now = new Date();
    const existing = await this.sponsoredListingRepo.find({
      where: { providerId: provider.id, type: dto.type, isActive: true },
    });
    // A free trial earned with the catalogue doesn't block buying: an owner who
    // likes what the trial does should be able to pay while it's still running.
    const stillRunning = existing.find(
      (l) =>
        l.internalNote !== CATALOGUE_REWARD_NOTE &&
        new Date(l.endsAt) > now &&
        (l.billingMode === 'free' ||
          Number(l.spentAmount) < Number(l.budgetAmount)),
    );
    if (stillRunning) {
      throw new BadRequestException(
        `You already have an active ${dto.type.replace('_', ' ')} boost running until ${new Date(stillRunning.endsAt).toISOString().slice(0, 10)}. Wait for it to finish before starting a new one.`,
      );
    }

    // ── Date validation ──
    const startsAt = new Date(dto.startsAt);
    const endsAt = new Date(dto.endsAt);
    if (isNaN(startsAt.getTime()) || isNaN(endsAt.getTime())) {
      throw new BadRequestException('Invalid date format');
    }
    if (endsAt <= startsAt) {
      throw new BadRequestException('End date must be after start date');
    }
    const durationDays =
      (endsAt.getTime() - startsAt.getTime()) / (1000 * 60 * 60 * 24);

    // ── Plan price and length (prevent amount bypass) ──
    // Read the plan for this placement type; fall back to ₹499 / 31 days.
    let minPrice = 499;
    let maxDays = 31;
    const plansSetting = await this.settingsRepo.findOneBy({
      key: 'sponsorship_plans',
    });
    if (plansSetting) {
      try {
        const plans = JSON.parse(plansSetting.value);
        const matching = plans.find((p: any) => p.type === dto.type);
        if (matching?.price) minPrice = matching.price;
        // A plan may run as long as it's sold for (Premium is 90 days). The
        // day of slack covers the app's clock and a daylight-saving shift.
        const planDays = Number(matching?.duration);
        if (Number.isFinite(planDays) && planDays > 0) {
          maxDays = Math.min(planDays + 1, MAX_BOOST_DAYS);
        }
      } catch {
        /* use default */
      }
    }
    if (durationDays > maxDays) {
      throw new BadRequestException(
        `This boost can run for at most ${Math.floor(maxDays)} days`,
      );
    }
    if (dto.budgetAmount < minPrice) {
      throw new BadRequestException(
        `Minimum budget for ${dto.type} sponsorship is ₹${minPrice}`,
      );
    }

    let amount = dto.budgetAmount;
    let discountAmount = 0;
    let voucherId: string | null = null;

    if (dto.voucherCode) {
      const result = await this.applyVoucher(
        dto.voucherCode,
        'sponsorship',
        amount,
        provider.id,
      );
      amount = result.finalAmount;
      discountAmount = result.discountAmount;
      voucherId = result.voucherId;
    }

    // Read CPC/CPI from system settings (fallback to defaults)
    const [cpcSetting, cpiSetting] = await Promise.all([
      this.settingsRepo.findOneBy({ key: 'sponsorship_cost_per_click' }),
      this.settingsRepo.findOneBy({ key: 'sponsorship_cost_per_impression' }),
    ]);
    const costPerClick = cpcSetting ? parseFloat(cpcSetting.value) : 5.0;
    const costPerImpression = cpiSetting ? parseFloat(cpiSetting.value) : 0.1;

    // Owners don't pick an area, so show the boost near the business unless the
    // request names cities. Fixed into the spec now, so the listing gets exactly
    // what was sold even if the business moves before the payment lands.
    const targeting = dto.targetCities?.length
      ? { targetRadius: null, targetCities: dto.targetCities }
      : await defaultBoostTargeting(provider, this.settingsRepo);

    // The listing itself is NOT created yet. An abandoned checkout must leave
    // nothing behind in sponsored_listings, so the full spec rides along in the
    // payment's metadata and the row is created in fulfillSponsorshipPayment
    // once the gateway confirms the money.
    const payment = this.paymentRepo.create({
      providerId: provider.id,
      amount,
      currency: 'INR',
      status: 'pending',
      type: 'sponsorship',
      paymentGateway: 'razorpay',
      metadata: {
        sponsorship: {
          type: dto.type,
          budgetAmount: dto.budgetAmount,
          costPerClick,
          costPerImpression,
          targetCategoryIds: dto.targetCategoryIds ?? null,
          targetCities: targeting.targetCities,
          targetRadius: targeting.targetRadius,
          startsAt: startsAt.toISOString(),
          endsAt: endsAt.toISOString(),
        },
      },
      voucherId,
      discountAmount,
    });
    await this.paymentRepo.save(payment);

    // Voucher covered the price — Razorpay can't take an order under ₹1, so fulfil now.
    if (voucherId && amount < 1) {
      await this.completeVoucherOnlyPayment(payment);
      return { gateway: 'voucher', status: 'succeeded', paymentId: payment.id };
    }

    // iOS → Apple IAP: return the boost plan's Apple product id for StoreKit
    // instead of a Razorpay order. Fulfilment happens in verifyAppleConsumable.
    if (dto.gateway === 'apple') {
      const appleProductId = await this.resolveAppleProductId('sponsorship', {
        sponsorshipType: dto.type,
      });
      if (!appleProductId)
        throw new BadRequestException(
          'Apple product not configured for this boost plan',
        );
      await this.paymentRepo.update(payment.id, {
        metadata: { ...payment.metadata, appleProductId } as any,
        status: 'processing',
      });
      return {
        gateway: 'apple',
        appleProductId,
        paymentId: payment.id,
        price: amount,
        description: `Sponsored Listing — ${dto.type}`,
      } as any;
    }

    // Create Razorpay Order
    const amountInPaise = Math.round(amount * 100);
    const order = await this.razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: payment.id,
      notes: {
        paymentId: payment.id,
        type: 'sponsorship',
        sponsorshipType: dto.type,
      },
    });

    await this.paymentRepo.update(payment.id, {
      gatewayOrderId: order.id,
      status: 'processing',
    });

    return {
      orderId: order.id,
      amount: amountInPaise,
      currency: 'INR',
      paymentId: payment.id,
      keyId: this.config.get<string>('RAZORPAY_KEY_ID'),
      description: `Sponsored Listing — ${dto.type}`,
      prefill: await this.getPrefillData(provider),
    };
  }

  // ──────────────────────────────────────────
  // Lead Unlock Checkout
  // ──────────────────────────────────────────

  async createLeadUnlockCheckout(
    userId: string,
    dto: CreateLeadUnlockCheckoutDto,
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const lead = await this.leadRepo.findOneBy({
      id: dto.leadId,
      providerId: provider.id,
    });
    if (!lead) throw new NotFoundException('Lead not found');
    if (lead.isUnlocked) throw new BadRequestException('Lead already unlocked');

    // Anonymous leads (no userId) are free — no contact info to sell
    if (!lead.userId) {
      await this.markUnlocked(lead, 'anonymous');
      return { unlocked: true, method: 'free', remainingCredits: -1 };
    }

    // Check if monetization is disabled — free unlock for all
    const monetizationEnabled =
      (await this.getSetting('leads_monetization_enabled', 'false')) === 'true';
    if (!monetizationEnabled) {
      await this.markUnlocked(lead, 'free');
      return { unlocked: true, method: 'free', remainingCredits: -1 };
    }

    // Check subscription credits first
    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });

    // Pro plan (unlimited leads = -1) → always free
    if (subscription?.plan && subscription.plan.monthlyLeadUnlocks === -1) {
      await this.markUnlocked(lead, 'plan');
      return {
        unlocked: true,
        method: 'subscription_credit',
        remainingCredits: -1,
      };
    }

    // Subscription monthly credits
    if (subscription && subscription.plan) {
      const remaining =
        subscription.plan.monthlyLeadUnlocks - subscription.leadUnlocksUsed;
      if (remaining > 0) {
        await this.markUnlocked(lead, 'plan');
        subscription.leadUnlocksUsed += 1;
        await this.subscriptionRepo.save(subscription);
        return {
          unlocked: true,
          method: 'subscription_credit',
          remainingCredits: remaining - 1,
        };
      }
    }

    // Check free monthly quota (resets monthly)
    const isWomenLedApproved = provider.womenLedStatus === 'approved';
    const freeQuotaKey = isWomenLedApproved
      ? 'women_led_free_leads_per_month'
      : 'free_lead_quota_monthly';
    const freeQuotaDefault = isWomenLedApproved ? '8' : '5';
    const freeQuotaStr = await this.getSetting(freeQuotaKey, freeQuotaDefault);
    const freeQuota = parseInt(freeQuotaStr, 10);
    const now = new Date();

    // Reset monthly counter if needed
    if (provider.freeLeadsResetAt) {
      const resetDate = new Date(provider.freeLeadsResetAt);
      if (
        now.getMonth() !== resetDate.getMonth() ||
        now.getFullYear() !== resetDate.getFullYear()
      ) {
        provider.freeLeadsUsedThisMonth = 0;
        provider.freeLeadsResetAt = now;
        await this.providerRepo.save(provider);
      }
    } else {
      provider.freeLeadsResetAt = now;
      await this.providerRepo.save(provider);
    }

    if (provider.freeLeadsUsedThisMonth < freeQuota) {
      await this.markUnlocked(lead, 'quota');
      provider.freeLeadsUsedThisMonth += 1;
      await this.providerRepo.save(provider);
      return {
        unlocked: true,
        method: 'free_quota',
        remainingCredits: freeQuota - provider.freeLeadsUsedThisMonth,
      };
    }

    // Determine tier-based price
    const tier = lead.tier || 'cold';
    const isGrowthSubscriber = subscription?.plan?.slug === 'growth';
    const priceKey = isGrowthSubscriber
      ? `lead_price_${tier}_discounted`
      : `lead_price_${tier}`;
    const defaultPrices: Record<string, string> = {
      hot: '99',
      warm: '69',
      soft: '49',
      cold: '29',
      hot_discounted: '49',
      warm_discounted: '35',
      soft_discounted: '25',
      cold_discounted: '15',
    };
    const priceStr = await this.getSetting(
      priceKey,
      defaultPrices[isGrowthSubscriber ? `${tier}_discounted` : tier] || '49',
    );
    let amount = parseFloat(priceStr);
    let discountAmount = 0;
    let voucherId: string | null = null;

    if (dto.voucherCode) {
      const result = await this.applyVoucher(
        dto.voucherCode,
        'lead_unlock',
        amount,
        provider.id,
      );
      amount = result.finalAmount;
      discountAmount = result.discountAmount;
      voucherId = result.voucherId;
    }

    const payment = this.paymentRepo.create({
      providerId: provider.id,
      amount,
      currency: 'INR',
      status: 'pending',
      type: 'lead_unlock',
      paymentGateway: 'razorpay',
      metadata: { leadId: dto.leadId, tier, discounted: isGrowthSubscriber },
      voucherId,
      discountAmount,
    });
    await this.paymentRepo.save(payment);

    // Voucher covered the price — Razorpay can't take an order under ₹1, so fulfil now.
    if (voucherId && amount < 1) {
      await this.completeVoucherOnlyPayment(payment);
      return { unlocked: true, method: 'voucher', paymentId: payment.id };
    }

    const tierLabel = tier.charAt(0).toUpperCase() + tier.slice(1);

    // iOS → Apple IAP: stamp the expected product id and return it for StoreKit
    // instead of creating a Razorpay order. Fulfilment happens in verifyAppleConsumable.
    if (dto.gateway === 'apple') {
      const appleProductId = await this.resolveAppleProductId('lead_unlock', {
        tier,
      });
      if (!appleProductId)
        throw new BadRequestException(
          'Apple product not configured for this lead tier',
        );
      await this.paymentRepo.update(payment.id, {
        metadata: { ...payment.metadata, appleProductId } as any,
        status: 'processing',
      });
      return {
        unlocked: false,
        method: 'payment_required',
        gateway: 'apple',
        appleProductId,
        paymentId: payment.id,
        price: amount,
        tier,
        description: `${tierLabel} Lead Unlock`,
      };
    }

    const amountInPaise = Math.round(amount * 100);

    const order = await this.razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: payment.id,
      notes: {
        paymentId: payment.id,
        type: 'lead_unlock',
        leadId: dto.leadId,
      },
    });

    await this.paymentRepo.update(payment.id, {
      gatewayOrderId: order.id,
      status: 'processing',
    });

    return {
      unlocked: false,
      method: 'payment_required',
      orderId: order.id,
      amount: amountInPaise,
      currency: 'INR',
      paymentId: payment.id,
      keyId: this.config.get<string>('RAZORPAY_KEY_ID'),
      description: `${tierLabel} Lead Unlock`,
      price: amount,
      tier,
      prefill: await this.getPrefillData(provider),
    };
  }

  // ──────────────────────────────────────────
  // Subscription Checkout (Razorpay Subscription)
  // ──────────────────────────────────────────

  async createSubscriptionCheckout(
    userId: string,
    dto: CreateSubscriptionCheckoutDto,
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    // Check for existing active subscription
    const existing = await this.subscriptionRepo.findOneBy({
      providerId: provider.id,
      status: 'active',
    });
    if (existing)
      throw new BadRequestException(
        'Provider already has an active subscription. Cancel first to change plans.',
      );

    const plan = await this.planRepo.findOneBy({
      id: dto.planId,
      isActive: true,
    });
    if (!plan) throw new NotFoundException('Subscription plan not found');

    const razorpayPlanId =
      dto.billingInterval === 'yearly'
        ? plan.razorpayPlanIdYearly
        : plan.razorpayPlanIdMonthly;
    if (!razorpayPlanId)
      throw new BadRequestException(
        'Plan not configured for this billing interval',
      );

    const customerId = await this.getOrCreateRazorpayCustomer(provider);

    const subscriptionParams: Record<string, any> = {
      plan_id: razorpayPlanId,
      customer_id: customerId,
      total_count: dto.billingInterval === 'yearly' ? 10 : 120,
      notes: {
        type: 'subscription',
        planId: plan.id,
        providerId: provider.id,
        billingInterval: dto.billingInterval,
      },
    };

    // Apply voucher as offer (discount on first payment)
    if (dto.voucherCode) {
      const price =
        dto.billingInterval === 'yearly'
          ? Number(plan.priceYearly)
          : Number(plan.priceMonthly);
      const result = await this.applyVoucher(
        dto.voucherCode,
        'subscription',
        price,
        provider.id,
      );
      if (result.discountAmount > 0) {
        subscriptionParams.notes.voucherCode = dto.voucherCode;
        subscriptionParams.notes.discountAmount = result.discountAmount;
      }
    }

    const rzpSubscription = await (this.razorpay.subscriptions as any).create(
      subscriptionParams,
    );

    return {
      subscriptionId: rzpSubscription.id,
      keyId: this.config.get<string>('RAZORPAY_KEY_ID'),
      amount: rzpSubscription.amount ?? null,
      planName: plan.name,
      billingInterval: dto.billingInterval,
      prefill: await this.getPrefillData(provider),
      metadata: {
        planId: plan.id,
        providerId: provider.id,
        billingInterval: dto.billingInterval,
      },
    };
  }

  // ──────────────────────────────────────────
  // Subscription Management
  // ──────────────────────────────────────────

  async getCurrentSubscription(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id },
      relations: ['plan'],
    });

    return subscription ?? null;
  }

  async cancelSubscription(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const subscription = await this.subscriptionRepo.findOneBy({
      providerId: provider.id,
      status: 'active',
    });
    if (!subscription)
      throw new NotFoundException('No active subscription found');

    if (subscription.paymentGateway === 'razorpay') {
      await (this.razorpay.subscriptions as any).cancel(
        subscription.gatewaySubscriptionId,
        { cancel_at_cycle_end: 1 },
      );
    }

    subscription.cancelAtPeriodEnd = true;
    await this.subscriptionRepo.save(subscription);

    return { cancelled: true, endsAt: subscription.currentPeriodEnd };
  }

  async resumeSubscription(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const subscription = await this.subscriptionRepo.findOneBy({
      providerId: provider.id,
      status: 'active',
    });
    if (!subscription)
      throw new NotFoundException('No active subscription found');
    if (!subscription.cancelAtPeriodEnd)
      throw new BadRequestException(
        'Subscription is not scheduled for cancellation',
      );

    if (subscription.paymentGateway === 'razorpay') {
      this.logger.log(
        `Resume requested for Razorpay subscription ${subscription.gatewaySubscriptionId}; updating local state`,
      );
    }

    subscription.cancelAtPeriodEnd = false;
    await this.subscriptionRepo.save(subscription);

    return { resumed: true };
  }

  async getSubscriptionPlans() {
    return this.planRepo.find({
      where: { isActive: true },
      order: { sortOrder: 'ASC' },
    });
  }

  // ──────────────────────────────────────────
  // Payment History
  // ──────────────────────────────────────────

  async getPaymentHistory(userId: string, page = 1, limit = 20) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const [payments, total] = await this.paymentRepo.findAndCount({
      where: { providerId: provider.id },
      order: { createdAt: 'DESC' },
      take: limit,
      skip: (page - 1) * limit,
    });

    return { payments, total, page, limit };
  }

  // ──────────────────────────────────────────
  // Payment Verification (Razorpay callback from client)
  // ──────────────────────────────────────────

  async verifyRazorpayPayment(body: {
    razorpay_order_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
  }) {
    const { razorpay_order_id, razorpay_payment_id, razorpay_signature } = body;

    // Verify signature (timing-safe comparison)
    const keySecret = this.config.get<string>('RAZORPAY_KEY_SECRET');
    const generatedSignature = createHmac('sha256', keySecret!)
      .update(`${razorpay_order_id}|${razorpay_payment_id}`)
      .digest('hex');

    if (
      generatedSignature.length !== razorpay_signature.length ||
      !timingSafeEqual(
        Buffer.from(generatedSignature),
        Buffer.from(razorpay_signature),
      )
    ) {
      throw new BadRequestException('Invalid payment signature');
    }

    // Find and fulfill payment (atomic check to prevent double-fulfillment race with webhook)
    const payment = await this.paymentRepo.findOneBy({
      gatewayOrderId: razorpay_order_id,
    });
    if (!payment) throw new NotFoundException('Payment not found');

    if (payment.status === 'succeeded') {
      return { status: 'succeeded', paymentId: payment.id };
    }

    // Atomic conditional update — only one of verify/webhook will succeed
    const result = await this.paymentRepo
      .createQueryBuilder()
      .update()
      .set({
        status: 'succeeded' as PaymentStatus,
        gatewayPaymentId: razorpay_payment_id,
      })
      .where('id = :id', { id: payment.id })
      .andWhere('status != :s', { s: 'succeeded' })
      .execute();

    // If 0 rows affected, another process already fulfilled it
    if (result.affected === 0) {
      return { status: 'succeeded', paymentId: payment.id };
    }

    payment.status = 'succeeded';
    payment.gatewayPaymentId = razorpay_payment_id;
    await this.fulfillPayment(payment);

    return { status: 'succeeded', paymentId: payment.id };
  }

  async verifyRazorpaySubscription(body: {
    razorpay_subscription_id: string;
    razorpay_payment_id: string;
    razorpay_signature: string;
    planId: string;
    providerId: string;
    billingInterval: 'monthly' | 'yearly';
  }) {
    const {
      razorpay_subscription_id,
      razorpay_payment_id,
      razorpay_signature,
    } = body;

    // Verify subscription signature
    const keySecret = this.config.get<string>('RAZORPAY_KEY_SECRET');
    const generatedSignature = createHmac('sha256', keySecret!)
      .update(`${razorpay_payment_id}|${razorpay_subscription_id}`)
      .digest('hex');

    if (generatedSignature !== razorpay_signature) {
      throw new BadRequestException('Invalid subscription signature');
    }

    // Check idempotency
    const existing = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: razorpay_subscription_id,
    });
    if (existing) {
      return { status: 'active', subscriptionId: existing.id };
    }

    const { planId, providerId, billingInterval } = body;

    const rzpSub = await (this.razorpay.subscriptions as any).fetch(
      razorpay_subscription_id,
    );
    const now = new Date();

    const subscription = this.subscriptionRepo.create({
      providerId,
      planId,
      paymentGateway: 'razorpay',
      gatewaySubscriptionId: razorpay_subscription_id,
      gatewayCustomerId: rzpSub.customer_id ?? null,
      status: 'active',
      billingInterval: billingInterval ?? 'monthly',
      currentPeriodStart: rzpSub.current_start
        ? new Date(rzpSub.current_start * 1000)
        : now,
      currentPeriodEnd: rzpSub.current_end
        ? new Date(rzpSub.current_end * 1000)
        : this.addInterval(now, billingInterval),
      leadUnlocksUsed: 0,
      leadUnlocksResetAt: now,
    });
    await this.subscriptionRepo.save(subscription);

    const plan = await this.planRepo.findOneBy({ id: planId });
    const amount =
      billingInterval === 'yearly'
        ? Number(plan?.priceYearly ?? 0)
        : Number(plan?.priceMonthly ?? 0);

    const payment = this.paymentRepo.create({
      providerId,
      amount,
      currency: 'INR',
      status: 'succeeded',
      type: 'subscription',
      paymentGateway: 'razorpay',
      gatewayPaymentId: razorpay_payment_id,
      gatewayOrderId: razorpay_subscription_id,
      metadata: { planId, subscriptionId: subscription.id },
    });
    await this.paymentRepo.save(payment);

    this.logger.log(
      `Subscription created: ${subscription.id} for provider: ${providerId}`,
    );

    const provider = await this.providerRepo.findOneBy({ id: providerId });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'subscription_activated', {
          planName: plan?.name || 'Premium',
        })
        .catch(() => {});
    }

    return { status: 'active', subscriptionId: subscription.id };
  }

  // ──────────────────────────────────────────
  // Apple IAP Verification
  // ──────────────────────────────────────────

  async verifyAppleReceipt(
    userId: string,
    body: {
      transactionId: string;
      originalTransactionId: string;
      productId: string;
    },
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    // ── Cryptographically verify the transaction with Apple ──
    // Never trust the client-supplied productId/originalTransactionId. We fetch
    // the transaction from the App Store Server API by its id and use Apple's
    // verified values as the source of truth.
    const verified = await this.appleVerify.verifyTransaction(
      body.transactionId,
    );
    const productId = verified.productId;
    const transactionId = verified.transactionId ?? body.transactionId;
    const originalTransactionId = verified.originalTransactionId;
    if (!productId || !originalTransactionId) {
      throw new BadRequestException(
        'Apple transaction missing required fields',
      );
    }

    // Find the subscription plan matching the VERIFIED Apple product ID
    const plan = await this.planRepo
      .createQueryBuilder('p')
      .where(
        'p.apple_product_id_monthly = :pid OR p.apple_product_id_yearly = :pid',
        { pid: productId },
      )
      .getOne();

    if (!plan) throw new BadRequestException('Unknown Apple product ID');

    const billingInterval =
      plan.appleProductIdYearly === productId ? 'yearly' : 'monthly';

    // Check idempotency
    const existing = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: originalTransactionId,
    });
    if (existing) {
      existing.status = 'active';
      await this.subscriptionRepo.save(existing);
      return { status: 'active', subscriptionId: existing.id };
    }

    // Delete any existing subscription for this provider (one subscription at a time)
    await this.subscriptionRepo.delete({ providerId: provider.id });

    const now = new Date();
    const subscription = this.subscriptionRepo.create({
      providerId: provider.id,
      planId: plan.id,
      paymentGateway: 'apple',
      gatewaySubscriptionId: originalTransactionId,
      gatewayCustomerId: null,
      status: 'active',
      billingInterval,
      currentPeriodStart: now,
      currentPeriodEnd: this.addInterval(now, billingInterval),
      leadUnlocksUsed: 0,
      leadUnlocksResetAt: now,
    });
    await this.subscriptionRepo.save(subscription);

    const amount =
      billingInterval === 'yearly'
        ? Number(plan.priceYearly)
        : Number(plan.priceMonthly);
    const payment = this.paymentRepo.create({
      providerId: provider.id,
      amount,
      currency: 'INR',
      status: 'succeeded',
      type: 'subscription',
      paymentGateway: 'apple',
      gatewayPaymentId: transactionId,
      gatewayOrderId: originalTransactionId,
      metadata: { planId: plan.id, subscriptionId: subscription.id, productId },
    });
    await this.paymentRepo.save(payment);

    this.logger.log(
      `Apple IAP subscription created: ${subscription.id} for provider: ${provider.id}`,
    );

    this.notificationDispatch
      .sendTemplated(provider.userId, 'subscription_activated', {
        planName: plan.name,
      })
      .catch(() => {});

    return { status: 'active', subscriptionId: subscription.id };
  }

  /**
   * Resolve the Apple consumable product id that the iOS client must purchase for
   * a one-time item. Product ids are admin-configured system settings (so they
   * can change without a redeploy and must match App Store Connect):
   *   • lead unlock  → `lead_apple_product_<tier>`  (hot/warm/soft/cold)
   *   • deal create  → `deal_apple_product`
   *   • sponsorship  → `appleProductId` on the matching plan in `sponsorship_plans`
   */
  private async resolveAppleProductId(
    type: 'sponsorship' | 'lead_unlock' | 'deal_creation',
    ctx: { tier?: string; sponsorshipType?: string } = {},
  ): Promise<string | null> {
    if (type === 'lead_unlock') {
      const tier = ctx.tier || 'cold';
      return (await this.getSetting(`lead_apple_product_${tier}`, '')) || null;
    }
    if (type === 'deal_creation') {
      return (await this.getSetting('deal_apple_product', '')) || null;
    }
    // sponsorship — match the plan by type in the sponsorship_plans JSON setting
    const plansSetting = await this.settingsRepo.findOneBy({
      key: 'sponsorship_plans',
    });
    if (plansSetting) {
      try {
        const plans = JSON.parse(plansSetting.value);
        const match = plans.find((p: any) => p.type === ctx.sponsorshipType);
        if (match?.appleProductId) return match.appleProductId as string;
      } catch {
        /* fall through to null */
      }
    }
    return null;
  }

  /**
   * Verify an Apple consumable purchase (boost / lead unlock / deal creation) and
   * fulfil the pending payment created by the checkout call. The checkout step
   * stamped the expected `appleProductId` into the payment metadata; here we
   * confirm the Apple-verified product id matches it before fulfilling, so a
   * cheap product can't unlock an expensive action.
   */
  async verifyAppleConsumable(
    userId: string,
    body: { paymentId: string; transactionId: string },
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const payment = await this.paymentRepo.findOneBy({
      id: body.paymentId,
      providerId: provider.id,
    });
    if (!payment) throw new NotFoundException('Payment not found');
    if (payment.status === 'succeeded') {
      return { status: 'succeeded', paymentId: payment.id };
    }

    const expectedProductId = payment.metadata?.appleProductId;
    if (!expectedProductId) {
      throw new BadRequestException(
        'This payment is not an Apple IAP purchase',
      );
    }

    // Cryptographically verify the transaction with Apple (source of truth).
    const verified = await this.appleVerify.verifyTransaction(
      body.transactionId,
    );
    if (verified.productId !== expectedProductId) {
      throw new BadRequestException(
        'Purchased product does not match the requested item',
      );
    }

    // Prevent replaying one Apple transaction across multiple payments.
    const verifiedTxnId = verified.transactionId ?? body.transactionId;
    const dup = await this.paymentRepo.findOneBy({
      gatewayPaymentId: verifiedTxnId,
    });
    if (dup && dup.id !== payment.id) {
      throw new BadRequestException(
        'This Apple transaction has already been used',
      );
    }

    // Atomic mark-succeeded to avoid double fulfilment.
    const result = await this.paymentRepo
      .createQueryBuilder()
      .update()
      .set({
        status: 'succeeded' as PaymentStatus,
        paymentGateway: 'apple',
        gatewayPaymentId: verifiedTxnId,
        gatewayOrderId: verified.originalTransactionId ?? verifiedTxnId,
      })
      .where('id = :id', { id: payment.id })
      .andWhere('status != :s', { s: 'succeeded' })
      .execute();
    if (result.affected === 0) {
      return { status: 'succeeded', paymentId: payment.id };
    }

    payment.status = 'succeeded';
    await this.fulfillPayment(payment);

    this.logger.log(
      `Apple consumable fulfilled: ${payment.id} (${payment.type})`,
    );
    return { status: 'succeeded', paymentId: payment.id };
  }

  // ──────────────────────────────────────────
  // Razorpay Webhook Handling
  // ──────────────────────────────────────────

  async handleRazorpayWebhook(signature: string, rawBody: Buffer) {
    const webhookSecret = this.config.get<string>('RAZORPAY_WEBHOOK_SECRET');
    if (!webhookSecret)
      throw new BadRequestException('Webhook secret not configured');

    const expectedSignature = createHmac('sha256', webhookSecret)
      .update(rawBody)
      .digest('hex');

    if (
      expectedSignature.length !== signature.length ||
      !timingSafeEqual(Buffer.from(expectedSignature), Buffer.from(signature))
    ) {
      this.logger.error('Razorpay webhook signature verification failed');
      throw new BadRequestException('Invalid webhook signature');
    }

    const event = JSON.parse(rawBody.toString());
    this.logger.log(
      `Razorpay webhook received: ${event.event} [${event.payload?.payment?.entity?.id ?? ''}]`,
    );

    switch (event.event) {
      case 'payment.captured':
        await this.handlePaymentCaptured(event.payload.payment.entity);
        break;
      case 'payment.failed':
        await this.handlePaymentFailed(event.payload.payment.entity);
        break;
      case 'subscription.activated':
        await this.handleSubscriptionActivated(
          event.payload.subscription.entity,
        );
        break;
      case 'subscription.charged':
        await this.handleSubscriptionCharged(event.payload.subscription.entity);
        break;
      case 'subscription.cancelled':
        await this.handleSubscriptionCancelled(
          event.payload.subscription.entity,
        );
        break;
      case 'subscription.halted':
        await this.handleSubscriptionHalted(event.payload.subscription.entity);
        break;
      default:
        this.logger.log(`Unhandled Razorpay event: ${event.event}`);
    }

    return { received: true };
  }

  // ──────────────────────────────────────────
  // Apple Server Notification v2 Handling
  // ──────────────────────────────────────────

  async handleAppleWebhook(body: any) {
    // Apple Server Notifications v2 sends a signedPayload (JWS).
    // Full JWS certificate chain verification requires apple-root-ca.
    // For now: validate structure, decode the JWT payload without verification,
    // and restrict to known notification types to reject garbage/forged payloads.
    const VALID_NOTIFICATION_TYPES = [
      'DID_RENEW',
      'EXPIRED',
      'DID_FAIL_TO_RENEW',
      'DID_CHANGE_RENEWAL_STATUS',
      'REFUND',
      'REVOKE',
      'SUBSCRIBED',
      'OFFER_REDEEMED',
      'GRACE_PERIOD_EXPIRED',
    ];

    const notificationType = body.notificationType;
    const subtype = body.subtype;
    const data = body.data;

    if (
      !notificationType ||
      !VALID_NOTIFICATION_TYPES.includes(notificationType)
    ) {
      this.logger.warn(
        `Apple webhook rejected: invalid notificationType "${notificationType}"`,
      );
      return { received: true };
    }

    if (!data) {
      this.logger.warn('Apple webhook rejected: missing data field');
      return { received: true };
    }

    this.logger.log(
      `Apple webhook received: ${notificationType} ${subtype ?? ''}`,
    );

    const originalTransactionId =
      data?.signedTransactionInfo?.originalTransactionId ??
      data?.originalTransactionId;

    if (!originalTransactionId) {
      this.logger.warn('Apple webhook: no originalTransactionId found');
      return { received: true };
    }

    const subscription = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: originalTransactionId,
      paymentGateway: 'apple',
    });

    if (!subscription) {
      this.logger.warn(
        `Apple webhook: subscription not found for ${originalTransactionId}`,
      );
      return { received: true };
    }

    switch (notificationType) {
      case 'DID_RENEW':
        subscription.status = 'active';
        subscription.currentPeriodStart = new Date();
        subscription.currentPeriodEnd = this.addInterval(
          new Date(),
          subscription.billingInterval,
        );
        subscription.leadUnlocksUsed = 0;
        subscription.leadUnlocksResetAt = new Date();
        await this.subscriptionRepo.save(subscription);
        this.logger.log(`Apple subscription renewed: ${subscription.id}`);
        break;

      case 'EXPIRED':
        subscription.status = 'canceled';
        await this.subscriptionRepo.save(subscription);
        this.logger.log(`Apple subscription expired: ${subscription.id}`);
        break;

      case 'DID_CHANGE_RENEWAL_STATUS':
        if (subtype === 'AUTO_RENEW_DISABLED') {
          subscription.cancelAtPeriodEnd = true;
        } else if (subtype === 'AUTO_RENEW_ENABLED') {
          subscription.cancelAtPeriodEnd = false;
        }
        await this.subscriptionRepo.save(subscription);
        break;

      case 'REVOKE':
      case 'REFUND':
        subscription.status = 'canceled';
        await this.subscriptionRepo.save(subscription);
        this.logger.log(
          `Apple subscription revoked/refunded: ${subscription.id}`,
        );
        break;

      case 'GRACE_PERIOD_EXPIRED':
        subscription.status = 'past_due';
        await this.subscriptionRepo.save(subscription);
        break;

      default:
        this.logger.log(`Unhandled Apple notification: ${notificationType}`);
    }

    return { received: true };
  }

  // ──────────────────────────────────────────
  // Razorpay Webhook Handlers
  // ──────────────────────────────────────────

  private async handlePaymentCaptured(rzpPayment: any) {
    const orderId = rzpPayment.order_id;
    if (!orderId) return;

    const payment = await this.paymentRepo.findOneBy({
      gatewayOrderId: orderId,
    });
    if (!payment || payment.status === 'succeeded') return;

    // Atomic conditional update — prevents double-fulfillment race with frontend verify
    const result = await this.paymentRepo
      .createQueryBuilder()
      .update()
      .set({
        status: 'succeeded' as PaymentStatus,
        gatewayPaymentId: rzpPayment.id,
      })
      .where('id = :id', { id: payment.id })
      .andWhere('status != :s', { s: 'succeeded' })
      .execute();

    if (result.affected === 0) return;

    payment.status = 'succeeded';
    payment.gatewayPaymentId = rzpPayment.id;
    await this.fulfillPayment(payment);
  }

  private async handlePaymentFailed(rzpPayment: any) {
    const orderId = rzpPayment.order_id;
    if (!orderId) return;

    const payment = await this.paymentRepo.findOneBy({
      gatewayOrderId: orderId,
    });
    if (!payment || payment.status === 'succeeded') return;

    payment.status = 'failed';
    payment.gatewayPaymentId = rzpPayment.id;
    await this.paymentRepo.save(payment);

    this.logger.warn(`Payment failed: ${payment.id}`);

    const provider = await this.providerRepo.findOneBy({
      id: payment.providerId,
    });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'payment_failed', {
          amount: `₹${payment.amount}`,
        })
        .catch(() => {});

      // WhatsApp too, for plan payments (when switched on in admin).
      if (payment.type === 'subscription') {
        const [plan] = await this.dataSource
          .query<{ name: string }[]>(
            `SELECT sp.name FROM subscriptions s JOIN subscription_plans sp ON sp.id = s.plan_id
              WHERE s.provider_id = $1 ORDER BY s.updated_at DESC LIMIT 1`,
            [provider.id],
          )
          .catch(() => [] as { name: string }[]);
        void this.automations.schedule('payment_failed', {
          dedupeKey: `payment_failed:${payment.id}`,
          providerId: provider.id,
          context: {
            amount: Math.round(Number(payment.amount)).toLocaleString('en-IN'),
            planName: plan?.name ?? 'Tijarah',
          },
        });
      }
    }
  }

  private async handleSubscriptionActivated(rzpSub: any) {
    const existing = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: rzpSub.id,
    });
    if (existing) return;

    const notes = rzpSub.notes || {};
    const providerId = notes.providerId;
    const planId = notes.planId;
    const billingInterval = notes.billingInterval || 'monthly';

    if (!providerId || !planId) {
      this.logger.warn(
        'Subscription activated webhook missing providerId/planId in notes',
      );
      return;
    }

    const now = new Date();
    const subscription = this.subscriptionRepo.create({
      providerId,
      planId,
      paymentGateway: 'razorpay',
      gatewaySubscriptionId: rzpSub.id,
      gatewayCustomerId: rzpSub.customer_id ?? null,
      status: 'active',
      billingInterval,
      currentPeriodStart: rzpSub.current_start
        ? new Date(rzpSub.current_start * 1000)
        : now,
      currentPeriodEnd: rzpSub.current_end
        ? new Date(rzpSub.current_end * 1000)
        : this.addInterval(now, billingInterval),
      leadUnlocksUsed: 0,
      leadUnlocksResetAt: now,
    });

    try {
      await this.subscriptionRepo.save(subscription);
      this.logger.log(`Subscription created via webhook: ${subscription.id}`);

      const provider = await this.providerRepo.findOneBy({ id: providerId });
      const plan = await this.planRepo.findOneBy({ id: planId });
      if (provider) {
        this.notificationDispatch
          .sendTemplated(provider.userId, 'subscription_activated', {
            planName: plan?.name || 'Premium',
          })
          .catch(() => {});
      }
    } catch (err) {
      this.logger.warn(
        `Subscription save failed (likely duplicate): ${(err as Error).message}`,
      );
    }
  }

  private async handleSubscriptionCharged(rzpSub: any) {
    const subscription = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: rzpSub.id,
    });
    if (!subscription) return;

    subscription.status = 'active';
    subscription.currentPeriodStart = rzpSub.current_start
      ? new Date(rzpSub.current_start * 1000)
      : new Date();
    subscription.currentPeriodEnd = rzpSub.current_end
      ? new Date(rzpSub.current_end * 1000)
      : this.addInterval(new Date(), subscription.billingInterval);
    subscription.leadUnlocksUsed = 0;
    subscription.leadUnlocksResetAt = new Date();
    await this.subscriptionRepo.save(subscription);

    this.logger.log(`Subscription renewed: ${subscription.id}`);

    const provider = await this.providerRepo.findOneBy({
      id: subscription.providerId,
    });
    if (provider) {
      const plan = await this.planRepo.findOneBy({ id: subscription.planId });
      this.notificationDispatch
        .sendTemplated(provider.userId, 'subscription_renewal_success', {
          planName: plan?.name || 'Premium',
        })
        .catch(() => {});
    }
  }

  private async handleSubscriptionCancelled(rzpSub: any) {
    const subscription = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: rzpSub.id,
    });
    if (!subscription) return;

    subscription.status = 'canceled';
    await this.subscriptionRepo.save(subscription);
    this.logger.log(`Subscription canceled: ${subscription.id}`);

    const provider = await this.providerRepo.findOneBy({
      id: subscription.providerId,
    });
    if (provider) {
      const plan = await this.planRepo.findOneBy({ id: subscription.planId });
      this.notificationDispatch
        .sendTemplated(provider.userId, 'subscription_cancelled', {
          planName: plan?.name || 'Premium',
        })
        .catch(() => {});
    }
  }

  private async handleSubscriptionHalted(rzpSub: any) {
    const subscription = await this.subscriptionRepo.findOneBy({
      gatewaySubscriptionId: rzpSub.id,
    });
    if (!subscription) return;

    subscription.status = 'past_due';
    await this.subscriptionRepo.save(subscription);
    this.logger.warn(
      `Subscription halted (payment failed): ${subscription.id}`,
    );

    const provider = await this.providerRepo.findOneBy({
      id: subscription.providerId,
    });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'payment_failed', {
          amount: '',
        })
        .catch(() => {});
    }
  }

  // ──────────────────────────────────────────
  // Payment Fulfillment
  // ──────────────────────────────────────────

  private async fulfillPayment(payment: Payment) {
    switch (payment.type) {
      case 'sponsorship':
        await this.fulfillSponsorshipPayment(payment);
        break;
      case 'lead_unlock':
        await this.fulfillLeadUnlockPayment(payment);
        break;
      case 'deal_creation':
        await this.fulfillDealCreationPayment(payment);
        break;
    }
  }

  private async fulfillSponsorshipPayment(payment: Payment) {
    // Re-read metadata: verify and webhook can both land, and the first one to
    // fulfil records the created listing id here.
    const fresh = await this.paymentRepo.findOneBy({ id: payment.id });
    const metadata = fresh?.metadata ?? payment.metadata ?? {};

    let listingId: string | null = metadata.sponsoredListingId ?? null;

    if (listingId) {
      // Legacy in-flight checkout (listing pre-created) or a second fulfil call.
      await this.sponsoredListingRepo.update(listingId, {
        isActive: true,
        approvalStatus: 'approved',
      });
    } else {
      const spec = metadata.sponsorship;
      if (!spec) {
        this.logger.error(
          `Sponsorship payment ${payment.id} has no listing spec — cannot fulfil`,
        );
        return;
      }
      const listing = this.sponsoredListingRepo.create({
        providerId: payment.providerId,
        type: spec.type,
        budgetAmount: spec.budgetAmount,
        costPerClick: spec.costPerClick,
        costPerImpression: spec.costPerImpression,
        targetCategoryIds: spec.targetCategoryIds ?? null,
        targetCities: spec.targetCities ?? null,
        // Checkouts started before default targeting existed have none, and
        // stay untargeted: that's what those owners were sold.
        targetRadius: spec.targetRadius ?? null,
        startsAt: new Date(spec.startsAt),
        endsAt: new Date(spec.endsAt),
        isActive: true,
        approvalStatus: 'approved',
        source: 'provider_paid',
        billingMode: 'paid',
        paymentId: payment.id,
      });
      const saved = await this.sponsoredListingRepo.save(listing);
      listingId = saved.id;
      await this.paymentRepo.update(payment.id, {
        metadata: { ...metadata, sponsoredListingId: listingId } as any,
      });
    }

    if (payment.voucherId) {
      await this.recordVoucherRedemption(payment);
    }

    this.logger.log(`Sponsorship payment fulfilled: ${payment.id}`);

    const provider = await this.providerRepo.findOneBy({
      id: payment.providerId,
    });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'payment_success', {
          amount: `₹${payment.amount}`,
          description: 'Sponsorship',
        })
        .catch(() => {});
    }
  }

  /** Unlock one lead, recording how and when (for the admin's Leads screen). */
  private async markUnlocked(lead: ProviderLead, method: LeadUnlockMethod) {
    lead.isUnlocked = true;
    lead.unlockedAt = new Date();
    lead.unlockMethod = method;
    await this.leadRepo.save(lead);
  }

  private async fulfillLeadUnlockPayment(payment: Payment) {
    // One lead, or several bought together (bulk checkout).
    const leadIds: string[] = Array.isArray(payment.metadata?.leadIds)
      ? payment.metadata.leadIds
      : payment.metadata?.leadId
        ? [payment.metadata.leadId]
        : [];
    if (!leadIds.length) return;
    const leadId = leadIds.join(',');

    await this.leadRepo.update(
      { id: In(leadIds), providerId: payment.providerId },
      {
        isUnlocked: true,
        unlockedAt: new Date(),
        unlockMethod: 'paid',
        unlockPaymentId: payment.id,
      },
    );

    if (payment.voucherId) {
      await this.recordVoucherRedemption(payment);
    }

    this.logger.log(
      `Lead unlock payment fulfilled: ${payment.id}, lead: ${leadId}`,
    );

    const provider = await this.providerRepo.findOneBy({
      id: payment.providerId,
    });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'lead_unlocked', {
          customerName:
            leadIds.length > 1 ? `${leadIds.length} customers` : 'a customer',
        })
        .catch(() => {});
    }
  }

  private async fulfillDealCreationPayment(payment: Payment) {
    if (payment.voucherId) {
      await this.recordVoucherRedemption(payment);
    }

    // A new deal is published by the app and claims this payment then.
    // Extensions and upgrades change an existing deal here, once.
    const fresh = await this.paymentRepo.findOneBy({ id: payment.id });
    const meta = fresh?.metadata ?? payment.metadata ?? {};
    if (
      (meta.purpose === 'extend' || meta.purpose === 'upgrade') &&
      meta.offerId &&
      !meta.appliedAt
    ) {
      const offer = await this.offerRepo.findOneBy({ id: meta.offerId });
      if (offer) {
        const rules = await loadDealRules((k, f) => this.getSetting(k, f));
        const now = new Date();
        if (meta.purpose === 'extend') {
          // From today if it already ended, else from its current end.
          const from = offer.endsAt > now ? offer.endsAt : now;
          offer.endsAt = new Date(
            from.getTime() + rules.extensionDays * DAY_MS,
          );
          offer.extensions += 1;
        } else {
          offer.tier = 'paid';
          const from = offer.startsAt > now ? offer.startsAt : now;
          const target = new Date(from.getTime() + rules.paidMaxDays * DAY_MS);
          if (target > offer.endsAt) offer.endsAt = target;
        }
        offer.isActive = true;
        offer.daysAllowed = daysBetween(offer.startsAt, offer.endsAt);
        await this.offerRepo.save(offer);
        await this.paymentRepo.update(payment.id, {
          metadata: { ...meta, appliedAt: now.toISOString() } as any,
        });
      }
    }

    this.logger.log(
      `Deal ${meta.purpose ?? 'creation'} payment fulfilled: ${payment.id}`,
    );

    const provider = await this.providerRepo.findOneBy({
      id: payment.providerId,
    });
    if (provider) {
      this.notificationDispatch
        .sendTemplated(provider.userId, 'payment_success', {
          amount: `₹${payment.amount}`,
          description:
            meta.purpose === 'extend'
              ? 'Deal extended 15 days'
              : meta.purpose === 'upgrade'
                ? 'Deal upgraded to 15 days'
                : 'Deal Creation',
        })
        .catch(() => {});
    }
  }

  // ──────────────────────────────────────────
  // Voucher Logic
  // ──────────────────────────────────────────

  async validateVoucher(
    code: string,
    purchaseType: string,
    amount: number,
    providerId?: string,
  ) {
    // Admin kill-switch — when vouchers are disabled, reject all codes (defense
    // in depth; the UI also hides the voucher inputs).
    const vouchersEnabled =
      (await this.getSetting('vouchers_enabled', 'true')) === 'true';
    if (!vouchersEnabled)
      return { valid: false, message: 'Vouchers are currently unavailable' };

    // Razorpay subscriptions always charge the plan price — a one-off discount
    // can't be passed through, so accepting a code would promise a saving that never happens.
    if (purchaseType === 'subscription') {
      return {
        valid: false,
        message: "Vouchers can't be used on subscriptions yet",
      };
    }

    const voucher = await this.voucherRepo.findOneBy({
      code: code.toUpperCase(),
      isActive: true,
    });
    if (!voucher) return { valid: false, message: 'Invalid voucher code' };

    const now = new Date();
    if (now < voucher.validFrom || now > voucher.validUntil) {
      return {
        valid: false,
        message: 'Voucher has expired or is not yet active',
      };
    }

    if (voucher.maxUses !== null && voucher.usedCount >= voucher.maxUses) {
      return { valid: false, message: 'Voucher has reached its usage limit' };
    }

    if (voucher.applicableTo && !voucher.applicableTo.includes(purchaseType)) {
      return {
        valid: false,
        message: 'Voucher is not applicable to this purchase type',
      };
    }

    if (
      voucher.minPurchaseAmount !== null &&
      amount < Number(voucher.minPurchaseAmount)
    ) {
      return {
        valid: false,
        message: `Minimum purchase amount is ₹${voucher.minPurchaseAmount}`,
      };
    }

    if (providerId && voucher.maxUsesPerProvider !== null) {
      const providerUses = await this.redemptionRepo.count({
        where: { voucherId: voucher.id, providerId },
      });
      if (providerUses >= voucher.maxUsesPerProvider) {
        return {
          valid: false,
          message:
            'You have already used this voucher the maximum number of times',
        };
      }
    }

    const discount = this.calculateDiscount(voucher, amount);
    const finalAmount = Math.max(amount - discount, 0);

    return {
      valid: true,
      voucherId: voucher.id,
      discountType: voucher.discountType,
      discountValue: Number(voucher.discountValue),
      discount,
      finalAmount,
      message: `Discount of ₹${discount} applied`,
    };
  }

  private async applyVoucher(
    code: string,
    purchaseType: string,
    amount: number,
    providerId: string,
  ) {
    const result = await this.validateVoucher(
      code,
      purchaseType,
      amount,
      providerId,
    );
    if (!result.valid) {
      throw new BadRequestException(result.message);
    }

    // Usage is counted in recordVoucherRedemption once the payment succeeds —
    // counting here burned a use on every abandoned or failed checkout.
    return {
      voucherId: result.voucherId!,
      discountAmount: result.discount!,
      finalAmount: result.finalAmount!,
    };
  }

  private calculateDiscount(voucher: Voucher, amount: number): number {
    let discount: number;

    if (voucher.discountType === 'percentage') {
      discount = (amount * Number(voucher.discountValue)) / 100;
      if (voucher.maxDiscountAmount !== null) {
        discount = Math.min(discount, Number(voucher.maxDiscountAmount));
      }
    } else {
      discount = Number(voucher.discountValue);
    }

    return Math.min(discount, amount);
  }

  /** The voucher covered the whole price: mark paid without a gateway and fulfil. */
  private async completeVoucherOnlyPayment(payment: Payment) {
    await this.paymentRepo.update(payment.id, {
      status: 'succeeded',
      paymentGateway: 'voucher',
    });
    payment.status = 'succeeded';
    payment.paymentGateway = 'voucher';
    await this.fulfillPayment(payment);
  }

  private async recordVoucherRedemption(payment: Payment) {
    if (!payment.voucherId) return;

    const redemption = this.redemptionRepo.create({
      voucherId: payment.voucherId,
      providerId: payment.providerId,
      paymentId: payment.id,
      discountAmount: payment.discountAmount,
    });
    await this.redemptionRepo.save(redemption);

    // Fulfilment runs once per payment (guarded by the atomic status update),
    // so this counts each paid use exactly once.
    await this.voucherRepo.increment({ id: payment.voucherId }, 'usedCount', 1);

    const voucher = await this.voucherRepo.findOneBy({ id: payment.voucherId });
    const provider = await this.providerRepo.findOneBy({
      id: payment.providerId,
    });
    if (voucher && provider) {
      const discount = payment.discountAmount
        ? `₹${payment.discountAmount}`
        : 'a discount';
      this.notificationDispatch
        .sendTemplated(
          provider.userId,
          'voucher_redeemed',
          { voucherCode: voucher.code, discount },
          undefined,
          'provider',
        )
        .catch(() => {});
    }
  }

  // ──────────────────────────────────────────
  // Deal Creation Checkout
  // ──────────────────────────────────────────

  async createDealCreationCheckout(
    userId: string,
    dto: CreateDealCreationCheckoutDto,
  ) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const monetizationEnabled =
      (await this.getSetting('deals_monetization_enabled', 'false')) === 'true';
    if (!monetizationEnabled) {
      return { requiresPayment: false, method: 'free' };
    }

    const purpose = dto.purpose ?? 'create';
    if (purpose !== 'create') {
      // Extending or upgrading an existing deal is always a purchase.
      if (!dto.offerId) throw new BadRequestException('Which deal?');
      const offer = await this.offerRepo.findOneBy({ id: dto.offerId });
      if (!offer || offer.providerId !== provider.id)
        throw new NotFoundException('Deal not found');
      if (purpose === 'extend' && offer.tier === 'free') {
        throw new BadRequestException(
          "Free deals can't be extended. Make it a 15-day deal instead.",
        );
      }
      if (purpose === 'upgrade' && offer.tier !== 'free') {
        throw new BadRequestException('This is already a 15-day deal.');
      }
      return this.createDealPayment(provider, dto, purpose);
    }

    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });

    if (subscription?.plan && subscription.plan.maxTotalDeals === -1) {
      return { requiresPayment: false, method: 'subscription_unlimited' };
    }

    const now = new Date();
    const activeCount = await this.offerRepo
      .createQueryBuilder('o')
      .where('o.providerId = :pid', { pid: provider.id })
      .andWhere('o.isActive = true')
      .andWhere('o.endsAt > :now', { now })
      .andWhere('o.startsAt <= :now', { now })
      .getCount();

    if (subscription?.plan) {
      const maxActive = subscription.plan.maxActiveDeals;
      if (maxActive === -1 || activeCount < maxActive) {
        return { requiresPayment: false, method: 'subscription_credit' };
      }
    }

    const isWomenLedApprovedDeal = provider.womenLedStatus === 'approved';
    const dealQuotaKey = isWomenLedApprovedDeal
      ? 'women_led_free_deals_lifetime'
      : 'free_deal_quota_lifetime';
    const dealQuotaDefault = isWomenLedApprovedDeal ? '5' : '2';
    const freeQuotaStr = await this.getSetting(dealQuotaKey, dealQuotaDefault);
    const freeQuota = parseInt(freeQuotaStr, 10);

    // Choosing a 15-day deal is a purchase even while free (5-day) deals remain.
    if (dto.tier !== 'paid' && provider.freeDealsCreated < freeQuota) {
      return {
        requiresPayment: false,
        method: 'free_quota',
        freeRemaining: freeQuota - provider.freeDealsCreated,
      };
    }

    return this.createDealPayment(provider, dto, 'create');
  }

  /** A deal purchase: a new 15-day deal, an upgrade from free, or an extension. */
  private async createDealPayment(
    provider: Provider,
    dto: CreateDealCreationCheckoutDto,
    purpose: 'create' | 'extend' | 'upgrade',
  ) {
    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });
    const isGrowthSubscriber = subscription?.plan?.slug === 'growth';
    const priceKey = isGrowthSubscriber
      ? 'deal_creation_price_discounted'
      : 'deal_creation_price';
    const defaultPrice = isGrowthSubscriber ? '79' : '149';
    // Extending adds 15 days at its own (lower) price; creating and upgrading cost a deal.
    let amount =
      purpose === 'extend'
        ? parseFloat(await this.getSetting('deal_extension_price', '74'))
        : parseFloat(await this.getSetting(priceKey, defaultPrice));
    const description =
      purpose === 'extend'
        ? 'Deal Extension'
        : purpose === 'upgrade'
          ? 'Deal Upgrade'
          : 'Deal Creation';
    let discountAmount = 0;
    let voucherId: string | null = null;

    if (dto.voucherCode) {
      const result = await this.applyVoucher(
        dto.voucherCode,
        'deal_creation',
        amount,
        provider.id,
      );
      amount = result.finalAmount;
      discountAmount = result.discountAmount;
      voucherId = result.voucherId;
    }

    const payment = this.paymentRepo.create({
      providerId: provider.id,
      amount,
      currency: 'INR',
      status: 'pending',
      type: 'deal_creation' as any,
      paymentGateway: 'razorpay',
      metadata: {
        dealData: dto.dealData,
        purpose,
        ...(dto.offerId ? { offerId: dto.offerId } : {}),
      },
      voucherId,
      discountAmount,
    });
    await this.paymentRepo.save(payment);

    // Voucher covered the price — Razorpay can't take an order under ₹1, so fulfil now.
    if (voucherId && amount < 1) {
      await this.completeVoucherOnlyPayment(payment);
      return {
        requiresPayment: false,
        method: 'voucher',
        paymentId: payment.id,
      };
    }

    // iOS → Apple IAP: return the deal-creation Apple product id for StoreKit
    // instead of a Razorpay order. Fulfilment happens in verifyAppleConsumable.
    if (dto.gateway === 'apple') {
      const appleProductId =
        purpose === 'extend'
          ? (await this.getSetting('deal_extension_apple_product', '')) || null
          : await this.resolveAppleProductId('deal_creation');
      if (!appleProductId)
        throw new BadRequestException(
          purpose === 'extend'
            ? 'Extending a deal on iPhone is coming soon.'
            : 'Apple product not configured for deal creation',
        );
      await this.paymentRepo.update(payment.id, {
        metadata: { ...payment.metadata, appleProductId } as any,
        status: 'processing',
      });
      return {
        requiresPayment: true,
        method: 'payment_required',
        gateway: 'apple',
        appleProductId,
        paymentId: payment.id,
        price: amount,
        description,
      } as any;
    }

    const amountInPaise = Math.round(amount * 100);
    const order = await this.razorpay.orders.create({
      amount: amountInPaise,
      currency: 'INR',
      receipt: payment.id,
      notes: {
        paymentId: payment.id,
        type: 'deal_creation',
      },
    });

    await this.paymentRepo.update(payment.id, {
      gatewayOrderId: order.id,
      status: 'processing',
    });

    return {
      requiresPayment: true,
      method: 'payment_required',
      orderId: order.id,
      amount: amountInPaise,
      currency: 'INR',
      paymentId: payment.id,
      keyId: this.config.get<string>('RAZORPAY_KEY_ID'),
      description,
      price: amount,
      discounted: isGrowthSubscriber,
      prefill: await this.getPrefillData(provider),
    };
  }

  // ──────────────────────────────────────────
  // Bulk lead unlock — several contacts in one payment (Razorpay only)
  // ──────────────────────────────────────────

  /** Volume discount on the paid part, from the lead_bulk_discounts setting. */
  private async bulkDiscountPct(paidCount: number): Promise<number> {
    let tiers: { min: number; pct: number }[] = [
      { min: 5, pct: 10 },
      { min: 10, pct: 15 },
      { min: 20, pct: 20 },
    ];
    try {
      const parsed = JSON.parse(
        await this.getSetting('lead_bulk_discounts', ''),
      );
      if (Array.isArray(parsed)) tiers = parsed;
    } catch {
      /* keep the defaults */
    }
    return tiers
      .filter((t) => paidCount >= Number(t.min))
      .reduce((best, t) => Math.max(best, Number(t.pct) || 0), 0);
  }

  /**
   * How a set of leads is unlocked: plan credits and free monthly unlocks
   * first (on the most valuable leads), the rest paid in one go with a
   * volume discount.
   */
  private async bulkPlan(userId: string, leadIds: string[]) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');
    const leads = await this.leadRepo.find({
      where: { id: In(leadIds), providerId: provider.id, isUnlocked: false },
    });
    if (!leads.length)
      throw new BadRequestException('Those contacts are already yours.');

    const monetized =
      (await this.getSetting('leads_monetization_enabled', 'false')) === 'true';
    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });
    const unlimited = subscription?.plan?.monthlyLeadUnlocks === -1;
    let planLeft =
      subscription?.plan && !unlimited
        ? Math.max(
            0,
            subscription.plan.monthlyLeadUnlocks - subscription.leadUnlocksUsed,
          )
        : 0;

    const womenLed = provider.womenLedStatus === 'approved';
    const quota = parseInt(
      await this.getSetting(
        womenLed ? 'women_led_free_leads_per_month' : 'free_lead_quota_monthly',
        womenLed ? '8' : '5',
      ),
      10,
    );
    const now = new Date();
    const reset = provider.freeLeadsResetAt
      ? new Date(provider.freeLeadsResetAt)
      : null;
    const sameMonth =
      !!reset &&
      reset.getMonth() === now.getMonth() &&
      reset.getFullYear() === now.getFullYear();
    let quotaLeft = Math.max(
      0,
      quota - (sameMonth ? provider.freeLeadsUsedThisMonth : 0),
    );

    const growth = subscription?.plan?.slug === 'growth';
    const order: Record<string, number> = { hot: 0, warm: 1, soft: 2, cold: 3 };
    const sorted = [...leads].sort(
      (a, b) => order[a.tier || 'cold'] - order[b.tier || 'cold'],
    );

    const free: ProviderLead[] = [];
    const freeMethod = new Map<string, LeadUnlockMethod>();
    const paid: { lead: ProviderLead; price: number }[] = [];
    let planUsed = 0;
    let quotaUsed = 0;
    const freeBy = (lead: ProviderLead, method: LeadUnlockMethod) => {
      free.push(lead);
      freeMethod.set(lead.id, method);
    };
    for (const lead of sorted) {
      if (!lead.userId) freeBy(lead, 'anonymous');
      else if (!monetized) freeBy(lead, 'free');
      else if (unlimited) freeBy(lead, 'plan');
      else if (planLeft > 0) {
        planLeft--;
        planUsed++;
        freeBy(lead, 'plan');
      } else if (quotaLeft > 0) {
        quotaLeft--;
        quotaUsed++;
        freeBy(lead, 'quota');
      } else {
        const tier = lead.tier || 'cold';
        const key = growth
          ? `lead_price_${tier}_discounted`
          : `lead_price_${tier}`;
        const fallback: Record<string, string> = {
          hot: '99',
          warm: '69',
          soft: '49',
          cold: '29',
        };
        const fallbackGrowth: Record<string, string> = {
          hot: '49',
          warm: '35',
          soft: '25',
          cold: '15',
        };
        paid.push({
          lead,
          price: parseFloat(
            await this.getSetting(
              key,
              (growth ? fallbackGrowth : fallback)[tier] ?? '49',
            ),
          ),
        });
      }
    }
    const subtotal = paid.reduce((sum, p) => sum + p.price, 0);
    const discountPct = await this.bulkDiscountPct(paid.length);
    const total = Math.round(subtotal * (1 - discountPct / 100));
    return {
      provider,
      subscription,
      free,
      freeMethod,
      paid,
      planUsed,
      quotaUsed,
      sameMonth,
      subtotal,
      discountPct,
      total,
    };
  }

  async quoteBulkLeads(userId: string, leadIds: string[]) {
    const p = await this.bulkPlan(userId, leadIds);
    return {
      count: p.free.length + p.paid.length,
      freeCount: p.free.length,
      paidCount: p.paid.length,
      subtotal: p.subtotal,
      discountPct: p.discountPct,
      total: p.total,
      /** The next paid count that earns a bigger discount, if any. */
      nextDiscount: await this.nextBulkDiscount(p.paid.length),
    };
  }

  private async nextBulkDiscount(paidCount: number) {
    const now = await this.bulkDiscountPct(paidCount);
    for (let n = paidCount + 1; n <= paidCount + 20; n++) {
      const pct = await this.bulkDiscountPct(n);
      if (pct > now) return { more: n - paidCount, pct };
    }
    return null;
  }

  async createBulkLeadCheckout(userId: string, leadIds: string[]) {
    const p = await this.bulkPlan(userId, leadIds);

    // Free ones are unlocked now, as a single free unlock would be.
    if (p.free.length) {
      const now = new Date();
      const byMethod = new Map<LeadUnlockMethod, string[]>();
      for (const l of p.free) {
        const m = p.freeMethod.get(l.id)!;
        byMethod.set(m, [...(byMethod.get(m) ?? []), l.id]);
      }
      for (const [unlockMethod, ids] of byMethod)
        await this.leadRepo.update(
          { id: In(ids) },
          { isUnlocked: true, unlockedAt: now, unlockMethod },
        );
      if (p.planUsed && p.subscription) {
        p.subscription.leadUnlocksUsed += p.planUsed;
        await this.subscriptionRepo.save(p.subscription);
      }
      if (p.quotaUsed) {
        p.provider.freeLeadsUsedThisMonth =
          (p.sameMonth ? p.provider.freeLeadsUsedThisMonth : 0) + p.quotaUsed;
        p.provider.freeLeadsResetAt = p.sameMonth
          ? p.provider.freeLeadsResetAt
          : new Date();
        await this.providerRepo.save(p.provider);
      }
    }
    const unlocked = p.free.map((l) => l.id);
    if (!p.paid.length) return { requiresPayment: false, unlocked };

    const payment = this.paymentRepo.create({
      providerId: p.provider.id,
      amount: p.total,
      currency: 'INR',
      status: 'pending',
      type: 'lead_unlock',
      paymentGateway: 'razorpay',
      metadata: {
        leadIds: p.paid.map((x) => x.lead.id),
        bulk: true,
        subtotal: p.subtotal,
        discountPct: p.discountPct,
      },
      discountAmount: p.subtotal - p.total,
    });
    await this.paymentRepo.save(payment);

    const order = await this.razorpay.orders.create({
      amount: Math.round(p.total * 100),
      currency: 'INR',
      receipt: payment.id,
      notes: { paymentId: payment.id, type: 'lead_unlock' },
    });
    await this.paymentRepo.update(payment.id, {
      gatewayOrderId: order.id,
      status: 'processing',
    });
    return {
      requiresPayment: true,
      unlocked,
      paidLeadIds: p.paid.map((x) => x.lead.id),
      orderId: order.id,
      amount: Math.round(p.total * 100),
      currency: 'INR',
      paymentId: payment.id,
      keyId: this.config.get<string>('RAZORPAY_KEY_ID'),
      description: `${p.paid.length} lead contacts`,
      total: p.total,
      prefill: await this.getPrefillData(p.provider),
    };
  }

  // ──────────────────────────────────────────
  // Get Lead Unlock Pricing Info
  // ──────────────────────────────────────────

  async getLeadUnlockInfo(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const monetizationEnabled =
      (await this.getSetting('leads_monetization_enabled', 'false')) === 'true';

    const now = new Date();
    if (provider.freeLeadsResetAt) {
      const resetDate = new Date(provider.freeLeadsResetAt);
      if (
        now.getMonth() !== resetDate.getMonth() ||
        now.getFullYear() !== resetDate.getFullYear()
      ) {
        provider.freeLeadsUsedThisMonth = 0;
        provider.freeLeadsResetAt = now;
        await this.providerRepo.save(provider);
      }
    }

    const freeQuota = parseInt(
      await this.getSetting('free_lead_quota_monthly', '5'),
      10,
    );

    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });

    const isProSubscriber = subscription?.plan?.monthlyLeadUnlocks === -1;
    const isGrowthSubscriber = subscription?.plan?.slug === 'growth';
    const subscriptionCreditsRemaining = subscription?.plan
      ? subscription.plan.monthlyLeadUnlocks - subscription.leadUnlocksUsed
      : 0;

    return {
      monetizationEnabled,
      freeQuota,
      freeUsedThisMonth: provider.freeLeadsUsedThisMonth,
      freeRemaining: Math.max(0, freeQuota - provider.freeLeadsUsedThisMonth),
      subscriptionCreditsRemaining: isProSubscriber
        ? -1
        : Math.max(0, subscriptionCreditsRemaining),
      isProSubscriber,
      isGrowthSubscriber,
      currentPlan: subscription?.plan?.slug || 'free',
    };
  }

  // ──────────────────────────────────────────
  // Get Deal Creation Info
  // ──────────────────────────────────────────

  async getDealCreationInfo(userId: string) {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) throw new NotFoundException('Provider not found');

    const monetizationEnabled =
      (await this.getSetting('deals_monetization_enabled', 'false')) === 'true';
    const freeQuota = parseInt(
      provider.womenLedStatus === 'approved'
        ? await this.getSetting('women_led_free_deals_lifetime', '5')
        : await this.getSetting('free_deal_quota_lifetime', '2'),
      10,
    );
    const rules = await loadDealRules((k, f) => this.getSetting(k, f));
    const extensionAppleProduct = await this.getSetting(
      'deal_extension_apple_product',
      '',
    );

    const subscription = await this.subscriptionRepo.findOne({
      where: { providerId: provider.id, status: 'active' },
      relations: ['plan'],
    });

    const isProSubscriber = subscription?.plan?.maxTotalDeals === -1;
    const isGrowthSubscriber = subscription?.plan?.slug === 'growth';

    const now = new Date();
    const activeCount = await this.offerRepo
      .createQueryBuilder('o')
      .where('o.providerId = :pid', { pid: provider.id })
      .andWhere('o.isActive = true')
      .andWhere('o.endsAt > :now', { now })
      .andWhere('o.startsAt <= :now', { now })
      .getCount();

    const maxActiveDeals = subscription?.plan?.maxActiveDeals ?? 3;

    return {
      monetizationEnabled,
      freeQuotaLifetime: freeQuota,
      freeDealsCreated: provider.freeDealsCreated,
      freeRemaining: Math.max(0, freeQuota - provider.freeDealsCreated),
      activeDeals: activeCount,
      maxActiveDeals: isProSubscriber ? -1 : maxActiveDeals,
      isProSubscriber,
      isGrowthSubscriber,
      currentPlan: subscription?.plan?.slug || 'free',
      freeMaxDays: rules.freeMaxDays,
      paidMaxDays: rules.paidMaxDays,
      extensionDays: rules.extensionDays,
      extensionPrice: rules.extensionPrice,
      /** iOS needs an Apple product to sell an extension. */
      extensionOnApple: !!extensionAppleProduct,
    };
  }

  // ──────────────────────────────────────────
  // Helpers
  // ──────────────────────────────────────────

  private getAppUrl(): string {
    return this.config.get<string>('APP_URL') ?? 'http://localhost:3000';
  }

  private async getSetting(key: string, defaultValue: string): Promise<string> {
    const setting = await this.settingsRepo.findOneBy({ key });
    return setting?.value ?? defaultValue;
  }

  private async getPrefillData(provider: Provider) {
    const user = await this.providerRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.user', 'u')
      .where('p.id = :id', { id: provider.id })
      .getOne();

    return {
      name: provider.brandName,
      email: user?.user?.email ?? undefined,
      contact: provider.contactNumber ?? undefined,
    };
  }

  private addInterval(date: Date, interval: 'monthly' | 'yearly'): Date {
    const result = new Date(date);
    if (interval === 'yearly') {
      result.setFullYear(result.getFullYear() + 1);
    } else {
      result.setMonth(result.getMonth() + 1);
    }
    return result;
  }

  // ──────────────────────────────────────────
  // Admin Methods
  // ──────────────────────────────────────────

  async getAdminPayments(query: AdminPaymentListQueryDto) {
    const {
      status,
      type,
      search,
      dateFrom,
      dateTo,
      gateway,
      amountMin,
      amountMax,
      hasVoucher,
      city,
      providerId,
      sort,
    } = query;
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 20));

    const qb = this.paymentRepo
      .createQueryBuilder('p')
      .leftJoinAndSelect('p.provider', 'provider');

    if (status) qb.andWhere('p.status = :status', { status });
    if (type) qb.andWhere('p.type = :type', { type });
    if (gateway) qb.andWhere('p.payment_gateway = :gateway', { gateway });
    if (providerId) qb.andWhere('p.provider_id = :providerId', { providerId });
    // Exact match on the normalised city, so "Pune" doesn't also catch "Pune Cantonment".
    if (city)
      qb.andWhere('lower(trim(provider.city)) = lower(trim(:city))', { city });
    if (amountMin !== undefined)
      qb.andWhere('p.amount >= :amountMin', { amountMin });
    if (amountMax !== undefined)
      qb.andWhere('p.amount <= :amountMax', { amountMax });
    if (hasVoucher === 'true')
      qb.andWhere('(p.voucher_id IS NOT NULL OR p.discount_amount > 0)');
    else if (hasVoucher === 'false')
      qb.andWhere(
        'p.voucher_id IS NULL AND COALESCE(p.discount_amount, 0) = 0',
      );
    // Dates are calendar days in IST, the way the admin reads them.
    if (dateFrom)
      qb.andWhere(
        `(p.created_at AT TIME ZONE 'Asia/Kolkata')::date >= :dateFrom::date`,
        { dateFrom },
      );
    if (dateTo)
      qb.andWhere(
        `(p.created_at AT TIME ZONE 'Asia/Kolkata')::date <= :dateTo::date`,
        { dateTo },
      );
    if (search) {
      qb.andWhere(
        '(provider.brand_name ILIKE :search OR p.gateway_payment_id ILIKE :search OR p.gateway_order_id ILIKE :search OR CAST(p.id AS TEXT) ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (sort === 'oldest') qb.orderBy('p.createdAt', 'ASC');
    else if (sort === 'amount_desc')
      qb.orderBy('p.amount', 'DESC').addOrderBy('p.createdAt', 'DESC');
    else if (sort === 'amount_asc')
      qb.orderBy('p.amount', 'ASC').addOrderBy('p.createdAt', 'DESC');
    else qb.orderBy('p.createdAt', 'DESC');
    qb.skip((page - 1) * limit).take(limit);

    const [payments, total] = await qb.getManyAndCount();
    return {
      payments,
      items: payments,
      total,
      page,
      limit,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** Dropdown values and quick-segment counts for the admin payment list. */
  async getPaymentFilterOptions() {
    const [cities, gateways, [counts]] = await Promise.all([
      this.dataSource.query<{ name: string; count: number }[]>(
        `SELECT initcap(trim(pr.city)) AS name, count(*)::int AS count
         FROM payments p JOIN providers pr ON pr.id = p.provider_id
         WHERE pr.city IS NOT NULL AND trim(pr.city) <> ''
         GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 100`,
      ),
      this.dataSource.query<{ value: string; count: number }[]>(
        `SELECT p.payment_gateway AS value, count(*)::int AS count
         FROM payments p GROUP BY 1 ORDER BY 2 DESC, 1`,
      ),
      this.dataSource.query<Record<string, number>[]>(
        `SELECT
           count(*)::int AS total,
           count(*) FILTER (WHERE p.status = 'succeeded')::int AS succeeded,
           count(*) FILTER (WHERE p.status = 'failed')::int AS failed,
           count(*) FILTER (WHERE p.status = 'refunded')::int AS refunded,
           count(*) FILTER (WHERE (p.created_at AT TIME ZONE 'Asia/Kolkata')::date = (now() AT TIME ZONE 'Asia/Kolkata')::date)::int AS today,
           count(*) FILTER (WHERE date_trunc('month', p.created_at AT TIME ZONE 'Asia/Kolkata') = date_trunc('month', now() AT TIME ZONE 'Asia/Kolkata'))::int AS "thisMonth",
           count(*) FILTER (WHERE p.voucher_id IS NOT NULL OR p.discount_amount > 0)::int AS "withVoucher"
         FROM payments p`,
      ),
    ]);
    return { cities, gateways, counts };
  }

  // ─── Revenue (filtered) ─────────────────────────────────────

  /** Today's date in IST as YYYY-MM-DD. */
  private istToday(): string {
    return new Date().toLocaleDateString('en-CA', { timeZone: 'Asia/Kolkata' });
  }

  /** `ymd` shifted by `days` calendar days (UTC arithmetic on a date-only value). */
  private shiftYmd(ymd: string, days: number): string {
    const d = new Date(`${ymd}T00:00:00Z`);
    d.setUTCDate(d.getUTCDate() + days);
    return d.toISOString().slice(0, 10);
  }

  private ymdDiffDays(from: string, to: string): number {
    return Math.round(
      (Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) /
        86_400_000,
    );
  }

  /**
   * WHERE clause + positional params shared by every revenue query, so each
   * breakdown sees exactly the same set of payments. `p` is payments and `pr`
   * the LEFT JOINed providers row.
   */
  private revenueWhere(f: {
    from: string;
    to: string;
    types?: string[];
    gateway?: string;
    city?: string;
    planId?: string;
  }) {
    const params: unknown[] = [f.from, f.to];
    const where = [
      `(p.created_at AT TIME ZONE 'Asia/Kolkata')::date BETWEEN $1::date AND $2::date`,
    ];
    if (f.types?.length) {
      params.push(f.types);
      where.push(`p.type::text = ANY($${params.length}::text[])`);
    }
    if (f.gateway) {
      params.push(f.gateway);
      where.push(`p.payment_gateway = $${params.length}`);
    }
    if (f.city) {
      params.push(f.city);
      where.push(`lower(trim(pr.city)) = lower(trim($${params.length}))`);
    }
    if (f.planId) {
      params.push(f.planId);
      where.push(
        `EXISTS (SELECT 1 FROM subscriptions s WHERE s.id::text = p.metadata->>'subscriptionId' AND s.plan_id = $${params.length}::uuid)`,
      );
    }
    return { where: where.join(' AND '), params };
  }

  private async revenueTotals(
    f: Parameters<PaymentService['revenueWhere']>[0],
  ) {
    const { where, params } = this.revenueWhere(f);
    const [row] = await this.dataSource.query<
      { revenue: number; transactions: number; refunds: number }[]
    >(
      `SELECT
         COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'succeeded'), 0)::float AS revenue,
         count(*) FILTER (WHERE p.status = 'succeeded')::int AS transactions,
         COALESCE(SUM(p.amount) FILTER (WHERE p.status = 'refunded'), 0)::float AS refunds
       FROM payments p LEFT JOIN providers pr ON pr.id = p.provider_id
       WHERE ${where}`,
      params,
    );
    return row;
  }

  async getRevenue(query: AdminRevenueQueryDto) {
    const to = query.to ?? this.istToday();
    const from = query.from ?? this.shiftYmd(to, -29);
    if (from > to) throw new BadRequestException('from must not be after to');
    const days = this.ymdDiffDays(from, to) + 1;
    const granularity: RevenueGranularity =
      query.granularity ??
      (days <= 31 ? 'day' : days <= 120 ? 'week' : 'month');
    const filters = {
      from,
      to,
      types: query.types,
      gateway: query.gateway,
      city: query.city,
      planId: query.planId,
    };
    const { where, params } = this.revenueWhere(filters);
    const FROM = `FROM payments p LEFT JOIN providers pr ON pr.id = p.provider_id`;
    const SUCCEEDED = `${where} AND p.status = 'succeeded'`;

    const seriesParams = [...params, granularity];
    const g = `$${seriesParams.length}::text`;

    const [
      totals,
      seriesRows,
      byType,
      byGateway,
      byCity,
      byPlan,
      topProviders,
      [subs],
      previous,
    ] = await Promise.all([
      this.revenueTotals(filters),
      // Every bucket in the range, zero-filled, so charts don't skip quiet days.
      this.dataSource.query<
        {
          bucket: string;
          type: string | null;
          transactions: number | null;
          revenue: number | null;
        }[]
      >(
        `WITH buckets AS (
           SELECT b::date AS bucket
           FROM generate_series(date_trunc(${g}, $1::date::timestamp), date_trunc(${g}, $2::date::timestamp), ('1 ' || ${g})::interval) b
         ),
         agg AS (
           SELECT date_trunc(${g}, p.created_at AT TIME ZONE 'Asia/Kolkata')::date AS bucket,
                  p.type::text AS type, count(*)::int AS transactions, COALESCE(SUM(p.amount), 0)::float AS revenue
           ${FROM} WHERE ${SUCCEEDED}
           GROUP BY 1, 2
         )
         SELECT to_char(buckets.bucket, 'YYYY-MM-DD') AS bucket, agg.type, agg.transactions, agg.revenue
         FROM buckets LEFT JOIN agg ON agg.bucket = buckets.bucket
         ORDER BY buckets.bucket`,
        seriesParams,
      ),
      this.dataSource.query<{ type: string; count: number; revenue: number }[]>(
        `SELECT p.type::text AS type, count(*)::int AS count, COALESCE(SUM(p.amount), 0)::float AS revenue
         ${FROM} WHERE ${SUCCEEDED} GROUP BY 1 ORDER BY 3 DESC`,
        params,
      ),
      this.dataSource.query<
        { gateway: string; count: number; revenue: number }[]
      >(
        `SELECT p.payment_gateway AS gateway, count(*)::int AS count, COALESCE(SUM(p.amount), 0)::float AS revenue
         ${FROM} WHERE ${SUCCEEDED} GROUP BY 1 ORDER BY 3 DESC`,
        params,
      ),
      this.dataSource.query<{ city: string; count: number; revenue: number }[]>(
        `SELECT COALESCE(NULLIF(initcap(trim(pr.city)), ''), 'Unknown') AS city, count(*)::int AS count, COALESCE(SUM(p.amount), 0)::float AS revenue
         ${FROM} WHERE ${SUCCEEDED} GROUP BY 1 ORDER BY 3 DESC LIMIT 10`,
        params,
      ),
      this.dataSource.query<
        {
          planId: string;
          planName: string;
          planSlug: string;
          count: number;
          revenue: number;
        }[]
      >(
        `SELECT pl.id AS "planId", pl.name AS "planName", pl.slug AS "planSlug", count(*)::int AS count, COALESCE(SUM(p.amount), 0)::float AS revenue
         ${FROM}
         JOIN subscriptions s ON s.id::text = p.metadata->>'subscriptionId'
         JOIN subscription_plans pl ON pl.id = s.plan_id
         WHERE ${SUCCEEDED} GROUP BY pl.id, pl.name, pl.slug ORDER BY 5 DESC`,
        params,
      ),
      this.dataSource.query<
        {
          providerId: string;
          brandName: string;
          city: string;
          count: number;
          revenue: number;
        }[]
      >(
        `SELECT pr.id AS "providerId", pr.brand_name AS "brandName", pr.city, count(*)::int AS count, COALESCE(SUM(p.amount), 0)::float AS revenue
         ${FROM} WHERE ${SUCCEEDED} AND pr.id IS NOT NULL
         GROUP BY pr.id, pr.brand_name, pr.city ORDER BY 5 DESC LIMIT 10`,
        params,
      ),
      // Point-in-time, unfiltered: the same numbers getRevenueStats reports.
      this.dataSource.query<{ activeSubscriptions: number; mrr: number }[]>(
        `SELECT count(*)::int AS "activeSubscriptions",
                COALESCE(SUM(CASE WHEN s.billing_interval = 'yearly' THEN pl.price_yearly / 12 ELSE pl.price_monthly END), 0)::float AS mrr
         FROM subscriptions s JOIN subscription_plans pl ON pl.id = s.plan_id
         WHERE s.status = 'active'`,
      ),
      query.compare === 'true'
        ? (async () => {
            const prevTo = this.shiftYmd(from, -1);
            const prevFrom = this.shiftYmd(prevTo, -(days - 1));
            const t = await this.revenueTotals({
              ...filters,
              from: prevFrom,
              to: prevTo,
            });
            return { from: prevFrom, to: prevTo, ...t };
          })()
        : Promise.resolve(undefined),
    ]);

    const seriesByBucket = new Map<
      string,
      {
        bucket: string;
        revenue: number;
        transactions: number;
        byType: Record<string, number>;
      }
    >();
    for (const row of seriesRows) {
      let entry = seriesByBucket.get(row.bucket);
      if (!entry) {
        entry = { bucket: row.bucket, revenue: 0, transactions: 0, byType: {} };
        seriesByBucket.set(row.bucket, entry);
      }
      if (row.type) {
        entry.revenue += row.revenue ?? 0;
        entry.transactions += row.transactions ?? 0;
        entry.byType[row.type] =
          (entry.byType[row.type] ?? 0) + (row.revenue ?? 0);
      }
    }

    return {
      range: { from, to, granularity },
      totals: {
        revenue: totals.revenue,
        transactions: totals.transactions,
        avgOrder: totals.transactions
          ? totals.revenue / totals.transactions
          : 0,
        refunds: totals.refunds,
        mrr: subs.mrr,
        activeSubscriptions: subs.activeSubscriptions,
      },
      ...(previous ? { previous } : {}),
      series: [...seriesByBucket.values()],
      byType,
      byGateway,
      byCity,
      byPlan,
      topProviders,
    };
  }

  async getRevenueStats() {
    const result = await this.paymentRepo
      .createQueryBuilder('p')
      .select('p.type', 'type')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'totalRevenue')
      .where('p.status = :status', { status: 'succeeded' })
      .groupBy('p.type')
      .getRawMany();

    const totalRevenue = result.reduce(
      (sum, r) => sum + Number(r.totalRevenue),
      0,
    );
    const totalTransactions = result.reduce(
      (sum, r) => sum + Number(r.count),
      0,
    );

    const activeSubscriptions = await this.subscriptionRepo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .where('s.status = :status', { status: 'active' })
      .getMany();

    const mrr = activeSubscriptions.reduce((sum, s) => {
      const price =
        s.billingInterval === 'yearly'
          ? Number(s.plan.priceYearly) / 12
          : Number(s.plan.priceMonthly);
      return sum + price;
    }, 0);

    return {
      totalRevenue,
      totalTransactions,
      mrr,
      activeSubscriptions: activeSubscriptions.length,
      breakdown: result,
    };
  }

  async getRevenueAnalytics() {
    // ─── Overall Breakdown ───────────────────────────────────
    const breakdown = await this.paymentRepo
      .createQueryBuilder('p')
      .select('p.type', 'type')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'totalRevenue')
      .where('p.status = :status', { status: 'succeeded' })
      .groupBy('p.type')
      .getRawMany();

    const totalRevenue = breakdown.reduce(
      (sum, r) => sum + Number(r.totalRevenue),
      0,
    );
    const totalTransactions = breakdown.reduce(
      (sum, r) => sum + Number(r.count),
      0,
    );

    // ─── Plans Revenue Model ─────────────────────────────────
    const activeSubscriptions = await this.subscriptionRepo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .where('s.status = :status', { status: 'active' })
      .getMany();

    const mrr = activeSubscriptions.reduce((sum, s) => {
      const price =
        s.billingInterval === 'yearly'
          ? Number(s.plan.priceYearly) / 12
          : Number(s.plan.priceMonthly);
      return sum + price;
    }, 0);

    const arr = mrr * 12;

    // Revenue by plan
    const revenueByPlan = await this.paymentRepo
      .createQueryBuilder('p')
      .select('plan.name', 'planName')
      .addSelect('plan.slug', 'planSlug')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'revenue')
      .innerJoin(
        'subscriptions',
        's',
        "p.metadata->>'subscriptionId' = CAST(s.id AS TEXT)",
      )
      .innerJoin('subscription_plans', 'plan', 's.plan_id = plan.id')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.type = :type', { type: 'subscription' })
      .groupBy('plan.name')
      .addGroupBy('plan.slug')
      .orderBy('revenue', 'DESC')
      .getRawMany();

    // Subscribers by billing interval
    const subsByInterval = await this.subscriptionRepo
      .createQueryBuilder('s')
      .select('s.billingInterval', 'interval')
      .addSelect('COUNT(*)', 'count')
      .where('s.status = :status', { status: 'active' })
      .groupBy('s.billingInterval')
      .getRawMany();

    // Monthly subscription revenue (last 6 months)
    const planMonthly = await this.paymentRepo
      .createQueryBuilder('p')
      .select("TO_CHAR(p.created_at, 'YYYY-MM')", 'month')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'revenue')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.type = :type', { type: 'subscription' })
      .andWhere("p.created_at >= NOW() - INTERVAL '6 months'")
      .groupBy("TO_CHAR(p.created_at, 'YYYY-MM')")
      .orderBy('month', 'ASC')
      .getRawMany();

    // ─── Deals Revenue Model ─────────────────────────────────
    const dealTypes = ['deal_unlock', 'deal_creation'];
    const dealBreakdown = await this.paymentRepo
      .createQueryBuilder('p')
      .select('p.type', 'type')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'revenue')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.type IN (:...dealTypes)', { dealTypes })
      .groupBy('p.type')
      .getRawMany();

    // Monthly deal revenue (last 6 months)
    const dealMonthly = await this.paymentRepo
      .createQueryBuilder('p')
      .select("TO_CHAR(p.created_at, 'YYYY-MM')", 'month')
      .addSelect('p.type', 'type')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'revenue')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.type IN (:...dealTypes)', { dealTypes })
      .andWhere("p.created_at >= NOW() - INTERVAL '6 months'")
      .groupBy("TO_CHAR(p.created_at, 'YYYY-MM')")
      .addGroupBy('p.type')
      .orderBy('month', 'ASC')
      .getRawMany();

    // Top providers by deal revenue
    const topDealProviders = await this.paymentRepo
      .createQueryBuilder('p')
      .select('provider.brand_name', 'brandName')
      .addSelect('provider.id', 'providerId')
      .addSelect('COUNT(*)', 'count')
      .addSelect('COALESCE(SUM(p.amount), 0)', 'revenue')
      .innerJoin('p.provider', 'provider')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.type IN (:...dealTypes)', { dealTypes })
      .groupBy('provider.id')
      .addGroupBy('provider.brand_name')
      .orderBy('revenue', 'DESC')
      .limit(10)
      .getRawMany();

    // ─── Recent Transactions ─────────────────────────────────
    const recentPlanTxns = await this.paymentRepo.find({
      where: { status: 'succeeded' as any, type: 'subscription' as any },
      relations: ['provider'],
      order: { createdAt: 'DESC' },
      take: 5,
    });

    const recentDealTxns = await this.paymentRepo.find({
      where: [
        { status: 'succeeded' as any, type: 'deal_unlock' as any },
        { status: 'succeeded' as any, type: 'deal_creation' as any },
      ],
      relations: ['provider'],
      order: { createdAt: 'DESC' },
      take: 5,
    });

    // ─── This Month vs Last Month ────────────────────────────
    const now = new Date();
    const startOfMonth = new Date(now.getFullYear(), now.getMonth(), 1);
    const startOfLastMonth = new Date(now.getFullYear(), now.getMonth() - 1, 1);

    const thisMonthRevenue = await this.paymentRepo
      .createQueryBuilder('p')
      .select('COALESCE(SUM(p.amount), 0)', 'revenue')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.created_at >= :start', { start: startOfMonth.toISOString() })
      .getRawOne();

    const lastMonthRevenue = await this.paymentRepo
      .createQueryBuilder('p')
      .select('COALESCE(SUM(p.amount), 0)', 'revenue')
      .where('p.status = :status', { status: 'succeeded' })
      .andWhere('p.created_at >= :start', {
        start: startOfLastMonth.toISOString(),
      })
      .andWhere('p.created_at < :end', { end: startOfMonth.toISOString() })
      .getRawOne();

    const planTotalRevenue = breakdown.find((b) => b.type === 'subscription')
      ? Number(breakdown.find((b) => b.type === 'subscription').totalRevenue)
      : 0;
    const dealTotalRevenue = dealBreakdown.reduce(
      (sum, r) => sum + Number(r.revenue),
      0,
    );

    return {
      overview: {
        totalRevenue,
        totalTransactions,
        mrr,
        arr,
        activeSubscriptions: activeSubscriptions.length,
        thisMonthRevenue: Number(thisMonthRevenue?.revenue ?? 0),
        lastMonthRevenue: Number(lastMonthRevenue?.revenue ?? 0),
        breakdown,
      },
      plans: {
        totalRevenue: planTotalRevenue,
        mrr,
        arr,
        activeSubscriptions: activeSubscriptions.length,
        revenueByPlan,
        subsByInterval,
        monthlyTrend: planMonthly,
        recentTransactions: recentPlanTxns,
      },
      deals: {
        totalRevenue: dealTotalRevenue,
        breakdown: dealBreakdown,
        monthlyTrend: dealMonthly,
        topProviders: topDealProviders,
        recentTransactions: recentDealTxns,
      },
    };
  }

  /**
   * "Renewing": active or trialing, not set to cancel, and the current period
   * ends within the window. Shared by the list filter and the renews7d count.
   */
  private static readonly SUB_RENEWING_SQL = `s.status IN ('active', 'trialing') AND s.cancel_at_period_end = false AND s.current_period_end >= now() AND s.current_period_end <= now() + make_interval(days => :renewingWithinDays)`;

  async getAdminSubscriptions(query: AdminSubscriptionListQueryDto) {
    const {
      status,
      search,
      planId,
      billingInterval,
      dateFrom,
      dateTo,
      gateway,
      renewingWithinDays,
      cancelAtPeriodEnd,
      periodEndFrom,
      periodEndTo,
      city,
      sort,
    } = query;
    const page = Math.max(1, query.page || 1);
    const limit = Math.min(100, Math.max(1, query.limit || 25));

    const qb = this.subscriptionRepo
      .createQueryBuilder('s')
      .leftJoinAndSelect('s.plan', 'plan')
      .leftJoinAndSelect('s.provider', 'provider');

    if (status) qb.andWhere('s.status = :status', { status });
    if (planId) qb.andWhere('s.plan_id = :planId', { planId });
    if (billingInterval)
      qb.andWhere('s.billing_interval = :billingInterval', { billingInterval });
    if (gateway) qb.andWhere('s.payment_gateway = :gateway', { gateway });
    if (cancelAtPeriodEnd === 'true')
      qb.andWhere('s.cancel_at_period_end = true');
    else if (cancelAtPeriodEnd === 'false')
      qb.andWhere('s.cancel_at_period_end = false');
    if (renewingWithinDays !== undefined)
      qb.andWhere(PaymentService.SUB_RENEWING_SQL, { renewingWithinDays });
    if (city)
      qb.andWhere('lower(trim(provider.city)) = lower(trim(:city))', { city });
    // Dates are calendar days in IST, the way the admin reads them.
    if (dateFrom)
      qb.andWhere(
        `(s.created_at AT TIME ZONE 'Asia/Kolkata')::date >= :dateFrom::date`,
        { dateFrom },
      );
    if (dateTo)
      qb.andWhere(
        `(s.created_at AT TIME ZONE 'Asia/Kolkata')::date <= :dateTo::date`,
        { dateTo },
      );
    if (periodEndFrom)
      qb.andWhere(
        `(s.current_period_end AT TIME ZONE 'Asia/Kolkata')::date >= :periodEndFrom::date`,
        { periodEndFrom },
      );
    if (periodEndTo)
      qb.andWhere(
        `(s.current_period_end AT TIME ZONE 'Asia/Kolkata')::date <= :periodEndTo::date`,
        { periodEndTo },
      );
    if (search) {
      qb.andWhere(
        '(provider.brand_name ILIKE :search OR s.gateway_subscription_id ILIKE :search OR CAST(s.id AS TEXT) ILIKE :search)',
        { search: `%${search}%` },
      );
    }

    if (sort === 'period_end_asc')
      qb.orderBy('s.currentPeriodEnd', 'ASC').addOrderBy('s.createdAt', 'DESC');
    else if (sort === 'period_end_desc')
      qb.orderBy('s.currentPeriodEnd', 'DESC').addOrderBy(
        's.createdAt',
        'DESC',
      );
    else qb.orderBy('s.createdAt', 'DESC');
    qb.skip((page - 1) * limit).take(limit);

    const [subscriptions, total] = await qb.getManyAndCount();
    return {
      subscriptions,
      items: subscriptions,
      total,
      meta: { total, page, limit, totalPages: Math.ceil(total / limit) || 1 },
    };
  }

  /** Dropdown values and quick-segment counts for the admin subscription list. */
  async getSubscriptionFilterOptions() {
    const renewing7d = PaymentService.SUB_RENEWING_SQL.replace(
      ':renewingWithinDays',
      '7',
    );
    const [cities, plans, [counts]] = await Promise.all([
      this.dataSource.query<{ name: string; count: number }[]>(
        `SELECT initcap(trim(pr.city)) AS name, count(*)::int AS count
         FROM subscriptions s JOIN providers pr ON pr.id = s.provider_id
         WHERE pr.city IS NOT NULL AND trim(pr.city) <> ''
         GROUP BY 1 ORDER BY 2 DESC, 1 LIMIT 100`,
      ),
      // Every plan, including ones with no subscribers, so the dropdown is complete.
      this.dataSource.query<{ id: string; name: string; count: number }[]>(
        `SELECT pl.id, pl.name, count(s.id)::int AS count
         FROM subscription_plans pl LEFT JOIN subscriptions s ON s.plan_id = pl.id
         GROUP BY pl.id, pl.name, pl.sort_order ORDER BY pl.sort_order, pl.name`,
      ),
      this.dataSource.query<Record<string, number>[]>(
        `SELECT
           count(*)::int AS total,
           count(*) FILTER (WHERE s.status = 'active')::int AS active,
           count(*) FILTER (WHERE s.status = 'trialing')::int AS trialing,
           count(*) FILTER (WHERE s.status = 'past_due')::int AS "pastDue",
           count(*) FILTER (WHERE s.status = 'active' AND s.cancel_at_period_end)::int AS cancelling,
           count(*) FILTER (WHERE ${renewing7d})::int AS "renews7d",
           count(*) FILTER (WHERE s.payment_gateway = 'apple')::int AS apple
         FROM subscriptions s`,
      ),
    ]);
    return { cities, plans, counts };
  }

  async getSubscriptionStats() {
    const qb = this.subscriptionRepo
      .createQueryBuilder('s')
      .leftJoin('s.plan', 'plan');

    const total = await qb.getCount();
    const active = await this.subscriptionRepo.count({
      where: { status: 'active' as any },
    });
    const trialing = await this.subscriptionRepo.count({
      where: { status: 'trialing' as any },
    });
    const pastDue = await this.subscriptionRepo.count({
      where: { status: 'past_due' as any },
    });
    const canceled = await this.subscriptionRepo.count({
      where: { status: 'canceled' as any },
    });
    const paused = await this.subscriptionRepo.count({
      where: { status: 'paused' as any },
    });
    const cancelingCount = await this.subscriptionRepo.count({
      where: { cancelAtPeriodEnd: true, status: 'active' as any },
    });

    // Breakdown by plan
    const byPlan = await this.subscriptionRepo
      .createQueryBuilder('s')
      .leftJoin('s.plan', 'plan')
      .select('plan.name', 'planName')
      .addSelect('plan.id', 'planId')
      .addSelect('s.status', 'status')
      .addSelect('COUNT(*)', 'count')
      .groupBy('plan.name')
      .addGroupBy('plan.id')
      .addGroupBy('s.status')
      .getRawMany();

    // Billing interval breakdown
    const byInterval = await this.subscriptionRepo
      .createQueryBuilder('s')
      .select('s.billingInterval', 'interval')
      .addSelect('COUNT(*)', 'count')
      .where('s.status = :status', { status: 'active' })
      .groupBy('s.billingInterval')
      .getRawMany();

    return {
      total,
      active,
      trialing,
      pastDue,
      canceled,
      paused,
      cancelingCount,
      byPlan,
      byInterval,
    };
  }

  async getAdminSubscriptionPlans() {
    return this.planRepo.find({ order: { sortOrder: 'ASC' } });
  }

  async createSubscriptionPlan(dto: {
    name: string;
    slug: string;
    priceMonthly: number;
    priceYearly: number;
    features?: Record<string, any>;
    maxActiveDeals?: number;
    maxTotalDeals?: number;
    monthlyLeadUnlocks?: number;
    sponsorshipTypes?: string[];
    isActive?: boolean;
    sortOrder?: number;
    razorpayPlanIdMonthly?: string | null;
    razorpayPlanIdYearly?: string | null;
    appleProductIdMonthly?: string | null;
    appleProductIdYearly?: string | null;
  }) {
    const existing = await this.planRepo.findOneBy({ slug: dto.slug });
    if (existing) {
      throw new ConflictException(
        `Plan with slug "${dto.slug}" already exists`,
      );
    }

    const plan = this.planRepo.create({
      name: dto.name,
      slug: dto.slug.toLowerCase().trim(),
      priceMonthly: dto.priceMonthly,
      priceYearly: dto.priceYearly,
      features: dto.features ?? {},
      maxActiveDeals: dto.maxActiveDeals ?? 3,
      maxTotalDeals: dto.maxTotalDeals ?? 5,
      monthlyLeadUnlocks: dto.monthlyLeadUnlocks ?? 0,
      sponsorshipTypes: dto.sponsorshipTypes ?? null,
      isActive: dto.isActive ?? true,
      sortOrder: dto.sortOrder ?? 0,
      // Payment gateway product ids (Razorpay for Android/Web, Apple for iOS IAP)
      razorpayPlanIdMonthly: dto.razorpayPlanIdMonthly ?? null,
      razorpayPlanIdYearly: dto.razorpayPlanIdYearly ?? null,
      appleProductIdMonthly: dto.appleProductIdMonthly ?? null,
      appleProductIdYearly: dto.appleProductIdYearly ?? null,
    });

    return this.planRepo.save(plan);
  }

  async updateSubscriptionPlan(
    id: string,
    dto: Partial<{
      name: string;
      slug: string;
      priceMonthly: number;
      priceYearly: number;
      features: Record<string, any>;
      maxActiveDeals: number;
      maxTotalDeals: number;
      monthlyLeadUnlocks: number;
      sponsorshipTypes: string[];
      isActive: boolean;
      sortOrder: number;
    }>,
  ) {
    const plan = await this.planRepo.findOneBy({ id });
    if (!plan) throw new NotFoundException(`Plan ${id} not found`);

    if (dto.slug && dto.slug !== plan.slug) {
      const dup = await this.planRepo.findOneBy({ slug: dto.slug });
      if (dup) throw new ConflictException(`Slug "${dto.slug}" is taken`);
    }

    Object.assign(plan, dto);
    return this.planRepo.save(plan);
  }
}
