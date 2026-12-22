// Runs inside the ordered live-location write so tracker/API replicas share one
// decision. No extra key, query or change to raw telemetry or its retention.
export const passengerVisibilityLua = `
  local stoppedForMs = 300000
  local maxFixGapMs = 90000
  local jitterMeters = 35
  local stationarySpeedMps = 0.7
  local maxAccuracyMeters = 75

  local function distanceMeters(lat1, lon1, lat2, lon2)
    local dLat = math.rad(lat2 - lat1)
    local dLon = math.rad(lon2 - lon1)
    local a = math.sin(dLat / 2)^2 +
      math.cos(math.rad(lat1)) * math.cos(math.rad(lat2)) * math.sin(dLon / 2)^2
    return 12742000 * math.asin(math.sqrt(math.min(1, a)))
  end

  -- Never accept derived state from the incoming fix itself.
  location.offRouteStop = nil
  location.passengerOutOfService = nil
  local gap = previous and (location.timestamp - previous.timestamp)
  local sameRun = previous and gap > 0
    and previous.provider == location.provider
    and previous.sourceId == location.sourceId
    and previous.sessionId == location.sessionId
    and previous.deviceId == location.deviceId
    and previous.deviceRevision == location.deviceRevision
    and previous.routeId == location.routeId
    and previous.routeVariantId == location.routeVariantId
  local accurate = type(location.accuracy) ~= 'number' or location.accuracy <= maxAccuracyMeters

  if sameRun and previous.passengerOutOfService and (location.tripPhase == 'off_route' or location.tripPhase == 'unknown' or not accurate) then
    -- Once hidden, driving off-route isn't enough to be counted again.
    location.passengerOutOfService = true
  elseif location.tripPhase == 'off_route' and accurate
      and (type(location.speed) ~= 'number' or (location.speed >= 0 and location.speed <= stationarySpeedMps)) then
    local anchor = sameRun and gap <= maxFixGapMs and previous.offRouteStop
    if not anchor or distanceMeters(anchor.latitude, anchor.longitude, location.latitude, location.longitude) > jitterMeters then
      anchor = { since = location.timestamp, latitude = location.latitude, longitude = location.longitude }
    end
    location.offRouteStop = anchor
    if location.timestamp - anchor.since >= stoppedForMs then
      location.passengerOutOfService = true
    end
  end
`;
