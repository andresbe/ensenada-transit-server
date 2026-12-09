import type { PoolClient } from "pg";
import type { LiveBusLocation } from "../modules/locations/locations.types";
import { AppError } from "../shared/errors";
import {
  hardwareDeviceMappingSql, hardwareLocationMatchesMapping, hardwareUnavailableReason, isHardwareProvider,
} from "../tracking/hardwareStore";

export async function resolveTrackerBoarding(db: PoolClient, bus: LiveBusLocation) {
  const unavailable = () => new AppError("No podemos verificar el rastreador de este autobús.", 409, {
    code: "BOARDING_TRACKER_UNAVAILABLE",
  });
  if (!isHardwareProvider(bus.provider) || !bus.deviceId ||
      !/^[\da-f]{8}-[\da-f]{4}-[\da-f]{4}-[\da-f]{4}-[\da-f]{12}$/i.test(bus.deviceId)) throw unavailable();

  // Installation/configuration changes increment the device revision. Lock the
  // device while re-reading its current assignment, not the public map snapshot.
  const locked = await db.query("SELECT id FROM tracking_devices WHERE id=$1 FOR SHARE", [bus.deviceId]);
  if (!locked.rows.length) throw unavailable();
  const { rows: [device] } = await db.query(`${hardwareDeviceMappingSql} WHERE d.id=$1
    AND r.visible_in_app AND (r.transport_line_id IS NULL OR
      EXISTS(SELECT 1 FROM transport_lines l WHERE l.id=r.transport_line_id AND l.active))`, [bus.deviceId]);
  if (!device || !device.assignment_id || !device.public_visible || device.is_test_vehicle ||
      hardwareUnavailableReason(device, bus.provider)) throw unavailable();

  const effectiveVariant = bus.routeVariantId !== device.route_variant_id && bus.assignedRouteVariantId
    ? (await db.query("SELECT id::text,route_id::text,direction FROM route_variants WHERE id::text=$1", [bus.routeVariantId])).rows[0]
    : undefined;
  if (!hardwareLocationMatchesMapping(device, bus, effectiveVariant)) throw unavailable();

  // Match the trusted ingest fix exactly (allow only rounding to 7 decimals).
  // Do not invent an accuracy in meters from satellite count or HDOP.
  const { rows: [fix] } = await db.query(`
    SELECT satellites, telemetry FROM vehicle_gps_locations
    WHERE device_id=$1 AND assignment_id=$2 AND device_revision=$3 AND vehicle_id=$4
      AND source=$5 AND recorded_at=$6 AND is_valid AND delivery_status='published'
      AND abs(latitude::double precision - $7::double precision) <= 0.0000001
      AND abs(longitude::double precision - $8::double precision) <= 0.0000001
    ORDER BY id DESC LIMIT 1`, [device.id, device.assignment_id, device.revision, device.vehicle_id,
      bus.provider, new Date(bus.timestamp), bus.latitude, bus.longitude]);
  const hdop = fix?.telemetry?.hdop;
  const satellites = fix?.satellites;
  const qualityOk = Number.isInteger(satellites) && (
    hdop == null
      ? bus.provider === "TELTONIKA" && satellites >= 6
      : satellites >= 5 && typeof hdop === "number" && Number.isFinite(hdop) && hdop > 0 && hdop <= 3
  );
  if (!qualityOk) throw new AppError("El rastreador aún no tiene una señal GPS confiable.", 409, {
    code: "BOARDING_TRACKER_GPS_QUALITY",
  });
  return { id: device.vehicle_id as string, sessionId: null, assignmentId: device.assignment_id as string,
    trackerRevision: device.revision as number };
}
