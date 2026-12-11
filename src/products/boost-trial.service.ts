import { Injectable, Logger } from '@nestjs/common';
import { InjectDataSource, InjectRepository } from '@nestjs/typeorm';
import { DataSource, Repository } from 'typeorm';
import { Provider } from '../entities/provider.entity';
import { SponsoredListing } from '../entities/sponsored-listing.entity';
import { SystemSetting } from '../entities/system-setting.entity';
import { NotificationDispatchService } from '../notifications/notification-dispatch.service';
import {
  CATALOGUE_REWARD_NOTE,
  defaultBoostTargeting,
} from '../common/boost-targeting';

const DEFAULTS = { items: 5, days: 3 };

/** A listed item counts towards the reward when a customer could act on it. */
const QUALIFYING_ITEMS_SQL = `
  SELECT count(*)::int AS n FROM products
   WHERE provider_id = $1
     AND is_active
     AND price > 0
     AND (photo_url IS NOT NULL OR cardinality(photo_urls) > 0)`;

export interface BoostTrialStatus {
  /** The offer can be shown: boosts are on, the trial is on, never boosted. */
  available: boolean;
  required: number;
  qualifying: number;
  days: number;
  /** The trial listing once earned (running or finished). */
  trial: { startsAt: Date; endsAt: Date; active: boolean } | null;
}

/**
 * The first boost is free: a business that lists `items` priced items with a
 * photo gets a `days`-day complimentary boost, once, if it has never had one.
 * It's the reason to fill the catalogue, and it lets owners see what a boost
 * does before they pay for one.
 *
 * Admin switches (system_settings, all optional): `boost_trial_enabled`
 * ('false' turns it off), `boost_trial_items`, `boost_trial_days`.
 */
@Injectable()
export class BoostTrialService {
  private readonly logger = new Logger(BoostTrialService.name);

  constructor(
    @InjectDataSource() private readonly dataSource: DataSource,
    @InjectRepository(Provider)
    private readonly providerRepo: Repository<Provider>,
    @InjectRepository(SponsoredListing)
    private readonly listingRepo: Repository<SponsoredListing>,
    @InjectRepository(SystemSetting)
    private readonly settingsRepo: Repository<SystemSetting>,
    private readonly notificationDispatch: NotificationDispatchService,
  ) {}

  private async rules() {
    const rows = await this.settingsRepo.find({
      where: [
        { key: 'sponsorships_enabled' },
        { key: 'boost_trial_enabled' },
        { key: 'boost_trial_items' },
        { key: 'boost_trial_days' },
      ],
    });
    const get = (k: string) => rows.find((r) => r.key === k)?.value;
    const int = (k: string, fallback: number) => {
      const n = parseInt(get(k) ?? '', 10);
      return Number.isFinite(n) && n > 0 ? n : fallback;
    };
    return {
      // Boosts are dark while the master switch is off: don't promise one.
      enabled:
        get('sponsorships_enabled') === 'true' &&
        get('boost_trial_enabled') !== 'false',
      items: int('boost_trial_items', DEFAULTS.items),
      days: int('boost_trial_days', DEFAULTS.days),
    };
  }

  async statusForUser(userId: string): Promise<BoostTrialStatus | null> {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) return null;
    const rules = await this.rules();

    const [{ n: qualifying }]: { n: number }[] = await this.dataSource.query(
      QUALIFYING_ITEMS_SQL,
      [provider.id],
    );
    const listings = await this.listingRepo.find({
      where: { providerId: provider.id },
      select: ['id', 'internalNote', 'startsAt', 'endsAt', 'isActive'],
    });
    const trialRow = listings.find(
      (l) => l.internalNote === CATALOGUE_REWARD_NOTE,
    );
    const now = Date.now();

    return {
      available: rules.enabled && listings.length === 0,
      required: rules.items,
      qualifying,
      days: rules.days,
      trial: trialRow
        ? {
            startsAt: trialRow.startsAt,
            endsAt: trialRow.endsAt,
            active:
              trialRow.isActive && new Date(trialRow.endsAt).getTime() > now,
          }
        : null,
    };
  }

  /** Start the trial for an owner who already qualifies, then say where it stands. */
  async claimForUser(userId: string): Promise<BoostTrialStatus | null> {
    const provider = await this.providerRepo.findOneBy({ userId });
    if (!provider) return null;
    await this.maybeGrant(provider.id);
    return this.statusForUser(userId);
  }

  /**
   * Grant the trial if this business has just become eligible. Safe to call
   * after every catalogue change: it's a no-op unless everything lines up, and
   * the lock stops two quick saves from granting it twice.
   */
  async maybeGrant(providerId: string): Promise<boolean> {
    const rules = await this.rules();
    if (!rules.enabled) return false;

    const granted = await this.dataSource.transaction(async (em) => {
      await em.query('SELECT pg_advisory_xact_lock(hashtext($1))', [
        `boost_trial:${providerId}`,
      ]);

      // Only for businesses that have never had any boost, paid or given.
      const had = await em.count(SponsoredListing, { where: { providerId } });
      if (had > 0) return null;

      const provider = await em.findOneBy(Provider, { id: providerId });
      // Serving shows only these statuses; a suspended shop earns nothing.
      if (!provider || !['active', 'unverified'].includes(provider.status)) {
        return null;
      }

      const [{ n }]: { n: number }[] = await em.query(QUALIFYING_ITEMS_SQL, [
        providerId,
      ]);
      if (n < rules.items) return null;

      const now = new Date();
      const targeting = await defaultBoostTargeting(
        provider,
        this.settingsRepo,
      );
      const listing = em.create(SponsoredListing, {
        providerId,
        type: 'inline',
        budgetAmount: 0,
        targetCategoryIds: null,
        targetCities: targeting.targetCities,
        targetRadius: targeting.targetRadius,
        startsAt: now,
        endsAt: new Date(now.getTime() + rules.days * 86_400_000),
        isActive: true,
        approvalStatus: 'approved',
        source: 'admin_granted',
        billingMode: 'free',
        priority: 0,
        internalNote: CATALOGUE_REWARD_NOTE,
      });
      await em.save(listing);
      return provider;
    });

    if (!granted) return false;
    this.logger.log(`Catalogue reward boost granted to provider ${providerId}`);
    if (granted.userId) {
      this.notificationDispatch
        .sendTemplated(granted.userId, 'boost_trial_live', {
          brandName: granted.brandName,
          days: String(rules.days),
        })
        .catch(() => {});
    }
    return true;
  }
}
