// ── Tenant settings helpers ───────────────────────────────────────────────────
// Shared between vetting.js and settings route.

import { createClient } from '@supabase/supabase-js';
import { DEFAULT_SETTINGS } from './rules_engine.js';

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

/** Map a DB row (snake_case columns) to a JS settings object (camelCase). */
export function rowToCfg(row) {
  if (!row) return {};
  return {
    basicUnsafeDrivingThreshold:            row.basic_unsafe_driving_threshold,
    basicUnsafeDrivingAction:               row.basic_unsafe_driving_action,
    basicCrashIndicatorThreshold:           row.basic_crash_indicator_threshold,
    basicCrashIndicatorAction:              row.basic_crash_indicator_action,
    basicHosThreshold:                      row.basic_hos_threshold,
    basicHosAction:                         row.basic_hos_action,
    basicVehicleMaintenanceThreshold:       row.basic_vehicle_maintenance_threshold,
    basicVehicleMaintenanceAction:          row.basic_vehicle_maintenance_action,
    basicDriverFitnessThreshold:            row.basic_driver_fitness_threshold,
    basicDriverFitnessAction:               row.basic_driver_fitness_action,
    basicVehicleDriverObservedThreshold:    row.basic_vehicle_driver_observed_threshold,
    basicVehicleDriverObservedAction:       row.basic_vehicle_driver_observed_action,
    basicHazmatThreshold:                   row.basic_hazmat_threshold,
    basicHazmatAction:                      row.basic_hazmat_action,
    // Round money thresholds to nearest $1,000 — prevents floating-point near-misses
    // (e.g. DB storing 749995 instead of 750000 from a prior migration).
    autoLiabilityMin: row.auto_liability_min != null ? Math.round(row.auto_liability_min / 1000) * 1000 : undefined,
    cargoMin:         row.cargo_min          != null ? Math.round(row.cargo_min          / 1000) * 1000 : undefined,
    authorityMinDays:                       row.authority_min_days,
    authorityAgeAction:                     row.authority_age_action,
    oosRateMultiplier:                      row.oos_rate_multiplier,
    oosMaxTruck:                            row.oos_max_truck,
    oosHardBlockTruck:                      row.oos_hard_block_truck,
    oosHardBlockDriver:                     row.oos_hard_block_driver,
    oosAbsFloorTruck:                       row.oos_abs_floor_truck,
    inspectionVolumeMin:                    row.inspection_volume_min,
    bipdCancelDays:                         row.bipd_cancel_days,
    chameleonLookbackDays:                  row.chameleon_lookback_days,
    insurerChurnThreshold:                  row.insurer_churn_threshold,
    safetyRatingConditionalAction:          row.safety_rating_conditional_action,
    alertRecipients:                        row.alert_recipients ?? '',
    mileagePerUnitMin:                      row.mileage_per_unit_min,
    mileagePerUnitMax:                      row.mileage_per_unit_max,
    driversPerTruckMax:                     row.drivers_per_truck_max,
    // Pickup verification
    pickupGeofenceMiles:                    row.pickup_geofence_miles,
    pickupCheckinExpiryHours:               row.pickup_checkin_expiry_hours,
    // MCS-150 contact change
    mcs150ChangeDays:                       row.mcs150_change_days,
    mcs150ChangeAction:                     row.mcs150_change_action,
    // Authority reinstatement
    reinstatementAction:                    row.reinstatement_action,
    // Contract-only / broker authority actions
    contractOnlyAction:                     row.contract_only_action,
    brokerAuthorityAction:                  row.broker_authority_action,
    // Timezone
    timezone:                               row.timezone,
  };
}

/**
 * Fetch settings for a tenant from the DB, merged with DEFAULT_SETTINGS.
 * Returns DEFAULT_SETTINGS if the tenant has no saved settings yet.
 */
export async function fetchSettings(tenantSlug) {
  const { data } = await getSupabase()
    .from('tenant_settings')
    .select('*')
    .eq('tenant_slug', tenantSlug)
    .maybeSingle();
  return { ...DEFAULT_SETTINGS, ...(data ? rowToCfg(data) : {}) };
}
