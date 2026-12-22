import express from 'express';
import { createClient } from '@supabase/supabase-js';
import { DEFAULT_SETTINGS } from '../lib/rules_engine.js';
import { fetchSettings, rowToCfg } from '../lib/settings.js';

const router = express.Router();

function getSupabase() {
  return createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY);
}

// ── GET /api/settings — return current settings merged with defaults ───────────
router.get('/', async (req, res, next) => {
  try {
    const settings = await fetchSettings(req.auth.tenant);
    res.json(settings);
  } catch (e) { next(e); }
});

// ── PUT /api/settings — upsert settings for this tenant ───────────────────────
router.put('/', async (req, res, next) => {
  try {
    const slug = req.auth.tenant;
    const b    = req.body;
    const D    = DEFAULT_SETTINGS;

    const row = {
      tenant_slug:                               slug,
      basic_unsafe_driving_threshold:            clamp(b.basicUnsafeDrivingThreshold,           D.basicUnsafeDrivingThreshold,           1, 100),
      basic_unsafe_driving_action:               oneOf(b.basicUnsafeDrivingAction,              D.basicUnsafeDrivingAction,              ['reject','hold']),
      basic_crash_indicator_threshold:           clamp(b.basicCrashIndicatorThreshold,          D.basicCrashIndicatorThreshold,          1, 100),
      basic_crash_indicator_action:              oneOf(b.basicCrashIndicatorAction,             D.basicCrashIndicatorAction,             ['reject','hold']),
      basic_hos_threshold:                       clamp(b.basicHosThreshold,                     D.basicHosThreshold,                     1, 100),
      basic_hos_action:                          oneOf(b.basicHosAction,                        D.basicHosAction,                        ['reject','hold']),
      basic_vehicle_maintenance_threshold:       clamp(b.basicVehicleMaintenanceThreshold,      D.basicVehicleMaintenanceThreshold,      1, 100),
      basic_vehicle_maintenance_action:          oneOf(b.basicVehicleMaintenanceAction,         D.basicVehicleMaintenanceAction,         ['reject','hold']),
      basic_driver_fitness_threshold:            clamp(b.basicDriverFitnessThreshold,           D.basicDriverFitnessThreshold,           1, 100),
      basic_driver_fitness_action:               oneOf(b.basicDriverFitnessAction,              D.basicDriverFitnessAction,              ['reject','hold']),
      basic_vehicle_driver_observed_threshold:   clamp(b.basicVehicleDriverObservedThreshold,   D.basicVehicleDriverObservedThreshold,   1, 100),
      basic_vehicle_driver_observed_action:      oneOf(b.basicVehicleDriverObservedAction,      D.basicVehicleDriverObservedAction,      ['reject','hold']),
      basic_hazmat_threshold:                    clamp(b.basicHazmatThreshold,                  D.basicHazmatThreshold,                  1, 100),
      basic_hazmat_action:                       oneOf(b.basicHazmatAction,                     D.basicHazmatAction,                     ['reject','hold']),
      auto_liability_min:                        posInt(b.autoLiabilityMin,  D.autoLiabilityMin),
      cargo_min:                                 posInt(b.cargoMin,          D.cargoMin),
      authority_min_days:                        posInt(b.authorityMinDays,  D.authorityMinDays),
      authority_age_action:                      oneOf(b.authorityAgeAction,  D.authorityAgeAction,  ['hold','block']),
      oos_rate_multiplier:                       floatMin(b.oosRateMultiplier,   D.oosRateMultiplier,   1),
      oos_max_truck:                             floatClamp(b.oosMaxTruck,        D.oosMaxTruck,         10, 35),
      oos_hard_block_driver:                     floatMin(b.oosHardBlockDriver,  D.oosHardBlockDriver,  1),
      inspection_volume_min:                     posInt(b.inspectionVolumeMin,   D.inspectionVolumeMin),
      insurer_churn_threshold:                    clamp(b.insurerChurnThreshold, D.insurerChurnThreshold, 1, 10),
      safety_rating_conditional_action:          oneOf(b.safetyRatingConditionalAction, D.safetyRatingConditionalAction, ['reject','hold']),
      alert_recipients:                          (b.alertRecipients ?? '').trim().slice(0, 2000),
      mileage_per_unit_min:                      posInt(b.mileagePerUnitMin,    D.mileagePerUnitMin),
      mileage_per_unit_max:                      posInt(b.mileagePerUnitMax,    D.mileagePerUnitMax),
      drivers_per_truck_max:                     floatMin(b.driversPerTruckMax, D.driversPerTruckMax, 1),
      pickup_geofence_miles:                     floatMin(b.pickupGeofenceMiles, D.pickupGeofenceMiles, 0.5),
      pickup_checkin_expiry_hours:               clamp(b.pickupCheckinExpiryHours, D.pickupCheckinExpiryHours, 1, 168),
      mcs150_change_days:                        clamp(b.mcs150ChangeDays, D.mcs150ChangeDays, 1, 365),
      mcs150_change_action:                      oneOf(b.mcs150ChangeAction, D.mcs150ChangeAction, ['hold', 'note', 'off']),
      reinstatement_action:                      oneOf(b.reinstatementAction, D.reinstatementAction, ['hold', 'note']),
      contract_only_action:                      oneOf(b.contractOnlyAction,    D.contractOnlyAction,    ['allow', 'hold', 'reject']),
      broker_authority_action:                   oneOf(b.brokerAuthorityAction, D.brokerAuthorityAction, ['reject', 'hold']),
      timezone:                                   validTz(b.timezone, D.timezone),
      updated_at:                                new Date().toISOString(),
    };

    const { data, error } = await getSupabase()
      .from('tenant_settings')
      .upsert(row, { onConflict: 'tenant_slug' })
      .select()
      .single();

    if (error) throw error;
    res.json({ ...DEFAULT_SETTINGS, ...rowToCfg(data) });
  } catch (e) { next(e); }
});

function clamp(v, def, min, max) {
  const n = parseInt(v, 10);
  return isNaN(n) ? def : Math.min(max, Math.max(min, n));
}
function posInt(v, def) {
  const n = parseInt(v, 10);
  return isNaN(n) || n < 0 ? def : n;
}
function floatMin(v, def, min) {
  const n = parseFloat(v);
  return isNaN(n) ? def : Math.max(min, n);
}
function floatClamp(v, def, min, max) {
  const n = parseFloat(v);
  return isNaN(n) ? def : Math.min(max, Math.max(min, n));
}
function oneOf(v, def, allowed) {
  return allowed.includes(v) ? v : def;
}
function boolOr(v, def) {
  return (v === undefined || v === null) ? def : !!v;
}
const VALID_TZ = new Set(['America/New_York','America/Chicago','America/Denver','America/Los_Angeles','America/Anchorage','Pacific/Honolulu']);
function validTz(v, def) {
  return VALID_TZ.has(v) ? v : def;
}

export default router;
