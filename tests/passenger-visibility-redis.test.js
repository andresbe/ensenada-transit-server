const { test } = require("node:test");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");

test("shared Redis only hides sustained stationary off-route fixes from passenger views", {
  skip: process.env.TEST_PASSENGER_REDIS_URL === undefined,
  timeout: 10000,
}, async () => {
  const url = new URL(process.env.TEST_PASSENGER_REDIS_URL);
  assert.equal(url.hostname, "127.0.0.1", "Use an isolated local Redis instance");
  process.env.REDIS_URL = url.href;
  const { default: redis, connectRedis } = require("../dist/redis/client");
  const cache = require("../dist/redis/cache");
  const { locationsService } = require("../dist/modules/locations/locations.service");
  const { publicBuses } = require("../dist/tracking/publicBuses");
  const db = require("../dist/db");
  const originalQuery = db.query;
  const busId = randomUUID();
  const now = Date.now();
  let n = 0;
  const point = {
    busId, provider: "ANDROID", sourceId: "driver", sessionId: "session",
    routeId: "villas", routeVariantId: "ida", tripPhase: "off_route",
    latitude: 31.85, longitude: -116.60, speed: 0, accuracy: 10,
  };
  db.query = async (sql) => ({ rows: sql.includes("FROM driver_sessions")
    ? [{ id: "session", started_at: new Date(now - 3600000), bus_id: busId, route_id: "villas", source_id: "driver" }]
    : [{ id: "villas" }] });
  // Speed and times are synthetic; no waits, real trackers or external database.
  const base = now - 1300000;
  async function publish(seconds, changes = {}) {
    const stamp = base + seconds * 1000;
    await cache.setLiveBusLocation(busId, { ...point, timestamp: stamp, updatedAt: now + n++, ...changes }, 90);
    return cache.getLiveBusLocation(busId);
  }
  await connectRedis();
  try {
    for (let t = 0; t <= 360; t += 60) {
      assert.notEqual((await publish(t, { tripPhase: "in_progress" })).passengerOutOfService, true);
    }
    assert.notEqual((await publish(420)).passengerOutOfService, true);
    assert.notEqual((await publish(550)).passengerOutOfService, true, "a gap resets the timer");
    assert.notEqual((await publish(610, { speed: 5 })).passengerOutOfService, true);
    for (const t of [670, 730, 790]) {
      assert.notEqual((await publish(t, { longitude: t % 120 === 10 ? -116.60002 : -116.60001 })).passengerOutOfService, true);
    }
    assert.notEqual((await publish(850, { longitude: -116.599 })).passengerOutOfService, true, "spatial movement resets the timer even at speed zero");
    for (const t of [910, 970, 1030, 1090, 1149]) {
      assert.notEqual((await publish(t, { longitude: -116.59901 })).passengerOutOfService, true);
    }
    const hidden = await publish(1150, { longitude: -116.59901 });
    assert.equal(hidden.passengerOutOfService, true);
    const ttl = await redis.pTTL(cache.busLocationKey(busId));
    assert.equal((await publish(1150, { tripPhase: "in_progress" })).passengerOutOfService, true, "duplicate cannot clear visibility");
    assert.ok(await redis.pTTL(cache.busLocationKey(busId)) <= ttl);
    assert.equal((await publish(1210, { speed: 5 })).passengerOutOfService, true);
    const operational = (await locationsService.getLiveBuses(true)).filter(bus => bus.busId === busId);
    assert.equal(operational.length, 1, "operation still receives the unit");
    assert.deepEqual(await publicBuses(operational), [], "passenger feed excludes it");
    assert.notEqual((await publish(1270, { tripPhase: "in_progress" })).passengerOutOfService, true);
    const returned = (await locationsService.getLiveBuses(true)).filter(bus => bus.busId === busId);
    assert.equal((await publicBuses(returned)).length, 1, "the confirmed return is visible");
  } finally {
    db.query = originalQuery;
    await cache.removeLiveBusLocation(busId);
    await redis.quit();
  }
});
