import { env } from "../../config/env";
import { getLiveBusLocations } from "../../redis/cache";
import { haversineDistanceMeters } from "../../shared/geo/geometry";
import { routeGeometryService } from "../routes/routeGeometry.service";
import {
  Confidence,
  EtaBus,
  LiveBus,
  LiveBusLocation,
  LocationUpdateRequest,
  TripPhase,
} from "./locations.types";

const maxHistoryPointsPerBus = 10;
const maxHistoryAgeMs = 5 * 60 * 1000;
const defaultUrbanBusSpeedMps = 5.5;
const maxReasonableBusSpeedMps = 25;
const offRouteLowConfidenceThresholdMeters = 80;
const offRouteTripPhaseThresholdMeters = 150;
const nearEndProgressRatio = 0.9;
const completedProgressRatio = 0.97;
const nearEndRemainingMeters = 250;
const completedRemainingMeters = 80;

const locationsByBusId = new Map<string, LiveBusLocation>();
const busLocationHistory = new Map<string, LiveBusLocation[]>();
// A bounded grace period preserves includeStale diagnostics without retaining bus IDs forever.
const memoryRetentionMs = Math.max(maxHistoryAgeMs, env.locationTtlMs * 2);
let lastMemorySweepAt = 0;
const pruneExpiredLocations = (now: number) => {
  if (now >= lastMemorySweepAt && now - lastMemorySweepAt < 1000) return;
  lastMemorySweepAt = now;
  for (const [busId, location] of locationsByBusId) {
    if (now - Math.min(location.timestamp, location.updatedAt) > memoryRetentionMs) {
      locationsByBusId.delete(busId);
      busLocationHistory.delete(busId);
    }
  }
};

const isLocationStale = (location: LiveBusLocation, now = Date.now()): boolean => {
  return now - location.updatedAt > env.locationTtlMs || now - location.timestamp > env.locationTtlMs;
};

const isValidGpsSpeed = (speed: number | undefined): speed is number => {
  return speed !== undefined && speed >= 0 && speed <= maxReasonableBusSpeedMps;
};

const pruneHistory = (history: LiveBusLocation[], now: number): LiveBusLocation[] => {
  return history
    .filter((location) => now - location.updatedAt <= maxHistoryAgeMs)
    .slice(-maxHistoryPointsPerBus);
};

const calculateAverageSpeedMps = (
  currentLocation: LiveBusLocation,
  history: LiveBusLocation[],
): number => {
  if (currentLocation.routeProgressMeters === null) {
    return isValidGpsSpeed(currentLocation.speed)
      ? currentLocation.speed
      : defaultUrbanBusSpeedMps;
  }

  const points = [...history, currentLocation];
  const speedSamples: number[] = [];

  for (let index = 1; index < points.length; index += 1) {
    const previous = points[index - 1];
    const current = points[index];

    if (
      previous.routeProgressMeters === null ||
      current.routeProgressMeters === null
    ) {
      continue;
    }

    const progressDelta = current.routeProgressMeters - previous.routeProgressMeters;
    const timeDeltaSeconds = (current.timestamp - previous.timestamp) / 1000;

    if (progressDelta <= 0 || timeDeltaSeconds <= 0) {
      continue;
    }

    const speedMps = progressDelta / timeDeltaSeconds;

    if (speedMps <= maxReasonableBusSpeedMps) {
      speedSamples.push(speedMps);
    }
  }

  const recentSamples = speedSamples.slice(-5);

  if (recentSamples.length > 0) {
    return recentSamples.reduce((sum, speed) => sum + speed, 0) / recentSamples.length;
  }

  return isValidGpsSpeed(currentLocation.speed)
    ? currentLocation.speed
    : defaultUrbanBusSpeedMps;
};

const calculateDirectionConfidence = (
  currentLocation: LiveBusLocation,
  history: LiveBusLocation[],
): Confidence => {
  if (currentLocation.routeProgressMeters === null) {
    return "low";
  }

  const progressValues = [...history.slice(-3), currentLocation]
    .map((location) => location.routeProgressMeters)
    .filter((progress): progress is number => progress !== null);

  if (progressValues.length < 2) {
    return "medium";
  }

  const deltas = progressValues.slice(1).map((progress, index) => {
    return progress - progressValues[index];
  });
  const increasingDeltas = deltas.filter((delta) => delta > 0);
  const hasMeaningfulDecrease = deltas.some((delta) => delta < -5);

  if (hasMeaningfulDecrease || increasingDeltas.length === 0) {
    return "low";
  }

  if (progressValues.length >= 4 && increasingDeltas.length === deltas.length) {
    return "high";
  }

  return "medium";
};

const calculateEtaConfidence = (location: LiveBusLocation): Confidence => {
  if (
    location.distanceFromRouteMeters !== null &&
    location.distanceFromRouteMeters > offRouteLowConfidenceThresholdMeters
  ) {
    return "low";
  }

  if (location.directionConfidence === "high" && location.avgSpeedMps !== undefined) {
    return "medium";
  }

  return location.directionConfidence ?? "low";
};

const isSpeedUsableForEta = (speed: number | undefined): speed is number => {
  return speed !== undefined && speed >= 0.7 && speed <= maxReasonableBusSpeedMps;
};

const busPoint = (bus: LiveBus): { latitude: number; longitude: number } => ({
  latitude: bus.latitude,
  longitude: bus.longitude,
});

const calculateTripPhase = (
  progressRatio: number | null,
  progressRemainingMeters: number | null,
  distanceFromRouteMeters: number | null,
): TripPhase => {
  if (
    distanceFromRouteMeters !== null &&
    distanceFromRouteMeters > offRouteTripPhaseThresholdMeters
  ) {
    return "off_route";
  }

  if (progressRatio === null || progressRemainingMeters === null) {
    return "unknown";
  }

  if (
    progressRatio >= completedProgressRatio &&
    progressRemainingMeters <= completedRemainingMeters
  ) {
    return "completed";
  }

  if (
    progressRatio >= nearEndProgressRatio &&
    progressRemainingMeters <= nearEndRemainingMeters
  ) {
    return "near_end";
  }

  if (progressRatio < 0.05) {
    return "starting";
  }

  return "in_progress";
};

const logProgressDiagnostic = (
  event: string,
  location: LiveBusLocation,
  reason?: string,
) => {
  if (location.provider === "TELTONIKA" || location.provider === "RUPTELA") return;
  console.log(
    JSON.stringify({
      event,
      sessionId: location.sessionId,
    busId: location.busId,
      routeId: location.routeId,
      routeVariantId: location.routeVariantId,
      routeVariantDirection: location.routeVariantDirection,
      latitude: location.latitude,
      longitude: location.longitude,
      routeProgressMeters: location.routeProgressMeters,
      routeTotalDistanceMeters: location.routeTotalDistanceMeters,
      progressRemainingMeters: location.progressRemainingMeters,
      progressRatio: location.progressRatio,
      distanceFromRouteMeters: location.distanceFromRouteMeters,
      directionConfidence: location.directionConfidence,
      reason,
    }),
  );
};

const toLiveBus = (location: LiveBusLocation, now = Date.now()): LiveBus => {
  return {
    provider: location.provider,
    deviceId: location.deviceId,
    deviceRevision: location.deviceRevision,
    sessionId: location.sessionId,
    busId: location.busId,
    sourceId: location.sourceId,
    sourceType: location.sourceType,
    routeId: location.routeId,
    routeVariantId: location.routeVariantId,
    ...(location.assignedRouteVariantId
      ? { assignedRouteVariantId: location.assignedRouteVariantId }
      : {}),
    routeVariantDirection: location.routeVariantDirection,
    latitude: location.latitude,
    longitude: location.longitude,
    accuracy: location.accuracy,
    speed: location.speed,
    heading: location.heading,
    timestamp: location.timestamp,
    updatedAt: location.updatedAt,
    routeProgressMeters: location.routeProgressMeters ?? null,
    routeTotalDistanceMeters: location.routeTotalDistanceMeters ?? null,
    progressRemainingMeters: location.progressRemainingMeters ?? null,
    progressRatio: location.progressRatio ?? null,
    progressPercent: location.progressPercent ?? null,
    snappedLatitude: location.snappedLatitude ?? null,
    snappedLongitude: location.snappedLongitude ?? null,
    distanceFromRouteMeters: location.distanceFromRouteMeters ?? null,
    avgSpeedMps: location.avgSpeedMps,
    isStopped: location.isStopped,
    directionConfidence: location.directionConfidence,
    etaConfidence: location.etaConfidence,
    tripPhase: location.tripPhase ?? "unknown",
    passengerOutOfService: location.passengerOutOfService,
    isStale: isLocationStale(location, now),
  };
};

const filterStale = (buses: LiveBus[], includeStale: boolean): LiveBus[] => {
  return includeStale ? buses : buses.filter((bus) => !bus.isStale);
};

const putLocationsInMemory = (locations: LiveBusLocation[]) => {
  const now = Date.now();
  pruneExpiredLocations(now);
  for (const location of locations) {
    if (now - Math.min(location.timestamp,location.updatedAt) > memoryRetentionMs) continue;
    const current = locationsByBusId.get(location.busId);

    // Redis also carries the cross-process visibility decision for the same fix.
    if (!current || location.timestamp > current.timestamp ||
        (location.timestamp === current.timestamp &&
          (location.sessionId === current.sessionId || location.updatedAt >= current.updatedAt))) {
      locationsByBusId.set(location.busId, location);
    }
  }
};

export const locationsService = {
  removeEndedSession(busId:string,sessionId:string) {
    if(locationsByBusId.get(busId)?.sessionId===sessionId)locationsByBusId.delete(busId);
    const remaining=(busLocationHistory.get(busId)??[]).filter(point=>point.sessionId!==sessionId);
    if(remaining.length)busLocationHistory.set(busId,remaining);else busLocationHistory.delete(busId);
  },
  updateLocation(payload: LocationUpdateRequest): LiveBusLocation {
    const updatedAt = Date.now();
    pruneExpiredLocations(updatedAt);
    const previous = locationsByBusId.get(payload.busId);
    if (previous && previous.timestamp >= payload.timestamp) return previous;
    const history = pruneHistory(busLocationHistory.get(payload.busId) ?? [], updatedAt).filter(point => point.routeVariantId === payload.routeVariantId && point.sessionId === payload.sessionId);
    const routeGeometry = routeGeometryService.getRouteGeometry(payload.routeVariantId);
    const routeSnap = routeGeometryService.snapPointToRoute(payload.routeVariantId, {
      latitude: payload.latitude,
      longitude: payload.longitude,
    });
    const distanceFromRouteMeters = routeSnap?.distanceFromRouteMeters ?? null;
    const canUseProgress =
      routeGeometry !== undefined &&
      routeSnap !== undefined &&
      distanceFromRouteMeters !== null &&
      distanceFromRouteMeters <= offRouteTripPhaseThresholdMeters;
    const routeProgressMeters = canUseProgress ? routeSnap.progressMeters : null;
    const routeTotalDistanceMeters = routeGeometry?.totalDistanceMeters ?? null;
    const progressRemainingMeters =
      routeProgressMeters !== null && routeTotalDistanceMeters !== null
        ? Math.max(0, routeTotalDistanceMeters - routeProgressMeters)
        : null;
    const progressRatio =
      routeProgressMeters !== null &&
      routeTotalDistanceMeters !== null &&
      routeTotalDistanceMeters > 0
        ? Math.max(0, Math.min(1, routeProgressMeters / routeTotalDistanceMeters))
        : null;
    const progressPercent = progressRatio === null ? null : progressRatio * 100;
    const tripPhase = calculateTripPhase(
      progressRatio,
      progressRemainingMeters,
      distanceFromRouteMeters,
    );

    const storedLocation: LiveBusLocation = {
      ...payload,
      updatedAt,
      routeProgressMeters,
      routeTotalDistanceMeters,
      progressRemainingMeters,
      progressRatio,
      progressPercent,
      snappedLatitude: routeSnap?.latitude ?? null,
      snappedLongitude: routeSnap?.longitude ?? null,
      distanceFromRouteMeters,
      tripPhase,
    };

    storedLocation.avgSpeedMps = calculateAverageSpeedMps(storedLocation, history);
    storedLocation.isStopped = storedLocation.avgSpeedMps < 0.7;
    storedLocation.directionConfidence = calculateDirectionConfidence(storedLocation, history);

    if (
      storedLocation.distanceFromRouteMeters !== null &&
      storedLocation.distanceFromRouteMeters > offRouteLowConfidenceThresholdMeters
    ) {
      storedLocation.directionConfidence = "low";
      storedLocation.etaConfidence = "low";
    } else {
      storedLocation.etaConfidence = calculateEtaConfidence(storedLocation);
    }

    if (!routeGeometry) {
      logProgressDiagnostic("route_variant_geometry_missing", storedLocation, "geometry_missing");
    } else if (tripPhase === "off_route") {
      logProgressDiagnostic("bus_off_route", storedLocation, "distance_from_route_threshold");
    } else {
      logProgressDiagnostic("route_progress_calculated", storedLocation);

      if (tripPhase === "near_end") {
        logProgressDiagnostic("near_end_detected", storedLocation);
      }

      if (tripPhase === "completed") {
        logProgressDiagnostic("completed_candidate_detected", storedLocation);
      }
    }

    locationsByBusId.set(payload.busId, storedLocation);
    busLocationHistory.set(
      payload.busId,
      pruneHistory([...history, storedLocation], updatedAt),
    );

    return storedLocation;
  },

  discardUnconfirmedLocation(location: LiveBusLocation): void {
    // A concurrent newer update must never be removed by an older failed request.
    if (locationsByBusId.get(location.busId) === location) {
      locationsByBusId.delete(location.busId);
    }
    const history = busLocationHistory.get(location.busId)?.filter(point => point !== location);
    if (history?.length) busLocationHistory.set(location.busId, history);
    else busLocationHistory.delete(location.busId);
  },

  async hydrateFromRedis(): Promise<number> {
    const redisLocations = await getLiveBusLocations();
    putLocationsInMemory(redisLocations);
    console.log("[locations] Hydrated live buses from Redis", {
      count: redisLocations.length,
    });
    return redisLocations.length;
  },

  async getLiveBuses(includeStale = false): Promise<LiveBus[]> {
    const now = Date.now();
    const redisLocations = await getLiveBusLocations();
    putLocationsInMemory(redisLocations);

    const locations = Array.from(locationsByBusId.values());
    const buses = locations.map((location) => toLiveBus(location, now));

    return filterStale(buses, includeStale);
  },

  async getLiveBusesByRouteVariant(
    routeVariantId: string,
    includeStale = false,
  ): Promise<LiveBus[]> {
    const now = Date.now();
    const redisLocations = await getLiveBusLocations();
    putLocationsInMemory(redisLocations);

    const buses = Array.from(locationsByBusId.values())
      .filter((location) => location.routeVariantId === routeVariantId)
      .map((location) => toLiveBus(location, now));

    return filterStale(buses, includeStale);
  },

  async getEtaForRouteVariant(
    routeVariantId: string,
    userPoint: { latitude: number; longitude: number },
    destinationPoint: { latitude: number; longitude: number } | undefined,
    includeStale = false,
  ) {
    // Load current database geometry on every replica, even before its first GPS update.
    await routeGeometryService.ensureRouteGeometry(routeVariantId);
    routeGeometryService.requireRouteGeometry(routeVariantId);

    const userSnap = routeGeometryService.snapPointToRoute(routeVariantId, userPoint);
    const destinationSnap = destinationPoint
      ? routeGeometryService.snapPointToRoute(routeVariantId, destinationPoint)
      : undefined;

    if (!userSnap) {
      return {
        routeVariantId,
        user: {
          ...userPoint,
          progressMeters: undefined,
          snappedLatitude: undefined,
          snappedLongitude: undefined,
        },
        destination: undefined,
        buses: [] as EtaBus[],
      };
    }

    const destinationIsAhead =
      destinationSnap === undefined || userSnap.progressMeters < destinationSnap.progressMeters;

    const buses = (await this.getLiveBusesByRouteVariant(routeVariantId, includeStale))
      .map((bus): EtaBus => {
        const hasProgress = bus.routeProgressMeters !== null;
        const busProgress = bus.routeProgressMeters ?? userSnap.progressMeters;
        const busIsFarFromRoute =
          bus.distanceFromRouteMeters !== null &&
          bus.distanceFromRouteMeters > offRouteLowConfidenceThresholdMeters;
        const rawDistanceToUserMeters = userSnap.progressMeters - busProgress;
        const routeDistanceToUserMeters = Math.abs(rawDistanceToUserMeters);
        const gpsDistanceToUserMeters = haversineDistanceMeters(busPoint(bus), userPoint);
        const distanceToUserMeters = !hasProgress || busIsFarFromRoute
          ? gpsDistanceToUserMeters
          : routeDistanceToUserMeters;
        const avgSpeedMps = isSpeedUsableForEta(bus.avgSpeedMps)
          ? bus.avgSpeedMps
          : defaultUrbanBusSpeedMps;
        const hasUsableSpeed = isSpeedUsableForEta(bus.avgSpeedMps);
        const etaToUserSeconds = Math.round(distanceToUserMeters / avgSpeedMps);
        const etaUserToDestinationSeconds =
          destinationSnap && destinationIsAhead
            ? Math.round((destinationSnap.progressMeters - userSnap.progressMeters) / avgSpeedMps)
            : undefined;

        let reason: EtaBus["reason"];

        if (!hasProgress) {
          reason = "insufficient_data";
        } else if (busIsFarFromRoute) {
          reason = "far_from_route";
        } else if (busProgress >= userSnap.progressMeters) {
          reason = "passed_user";
        } else if (!destinationIsAhead) {
          reason = "opposite_direction";
        } else if (!hasUsableSpeed) {
          reason = "insufficient_speed_data";
        } else if (bus.directionConfidence === "low") {
          reason = "opposite_direction";
        }

        const isViable = reason === undefined;
        const etaConfidence: Confidence = isViable ? bus.etaConfidence ?? "medium" : "low";
        const directionConfidence: Confidence = isViable
          ? bus.directionConfidence ?? "medium"
          : "low";

        return {
          ...bus,
          directionConfidence,
          etaConfidence,
          distanceToUserMeters: Math.round(distanceToUserMeters),
          etaToUserSeconds,
          etaToUserMinutes: Math.ceil(etaToUserSeconds / 60),
          etaUserToDestinationSeconds,
          etaUserToDestinationMinutes:
            etaUserToDestinationSeconds === undefined
              ? undefined
              : Math.ceil(etaUserToDestinationSeconds / 60),
          isViable,
          reason,
        };
      })
      .sort((a, b) => a.etaToUserSeconds - b.etaToUserSeconds);

    return {
      routeVariantId,
      user: {
        latitude: userPoint.latitude,
        longitude: userPoint.longitude,
        progressMeters: Math.round(userSnap.progressMeters),
        snappedLatitude: userSnap.latitude,
        snappedLongitude: userSnap.longitude,
      },
      destination:
        destinationSnap === undefined
          ? undefined
          : {
              latitude: destinationPoint?.latitude,
              longitude: destinationPoint?.longitude,
              progressMeters: Math.round(destinationSnap.progressMeters),
              snappedLatitude: destinationSnap.latitude,
              snappedLongitude: destinationSnap.longitude,
            },
      buses,
    };
  },
};
