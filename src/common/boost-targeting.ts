import type { Repository } from 'typeorm';
import type { Provider } from '../entities/provider.entity';
import type { SystemSetting } from '../entities/system-setting.entity';

/** Marks the free boost earned by filling the catalogue (admin-only label). */
export const CATALOGUE_REWARD_NOTE = 'catalogue_reward';

/** Used when the `sponsorship_default_radius_km` setting is missing or invalid. */
export const DEFAULT_BOOST_RADIUS_KM = 25;

export interface BoostTargeting {
  targetRadius: number | null;
  targetCities: string[] | null;
}

/**
 * Where an owner's boost is shown when they didn't choose: near the business.
 *
 * A radius is preferred because every serving query checks it against the
 * customer's position, and it can't miss on spelling. City matching is an exact
 * string compare on home and explore, so "Pune" would never reach someone whose
 * city reads "Pimpri-Chinchwad". A business with no map pin can't be measured
 * from, so it falls back to its city; with neither, the boost stays untargeted
 * as before.
 */
export async function defaultBoostTargeting(
  provider: Pick<Provider, 'latitude' | 'longitude' | 'city'>,
  settingsRepo: Repository<SystemSetting>,
): Promise<BoostTargeting> {
  if (provider.latitude != null && provider.longitude != null) {
    const setting = await settingsRepo.findOneBy({
      key: 'sponsorship_default_radius_km',
    });
    const parsed = setting ? parseInt(setting.value, 10) : NaN;
    const radius =
      Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_BOOST_RADIUS_KM;
    return { targetRadius: radius, targetCities: null };
  }
  const city = provider.city?.trim();
  return { targetRadius: null, targetCities: city ? [city] : null };
}
