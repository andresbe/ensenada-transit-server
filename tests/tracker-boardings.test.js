const { test } = require("node:test");
const assert = require("node:assert/strict");
const path = require("node:path");
const { PGlite } = require("@electric-sql/pglite");
const { pgcrypto } = require("@electric-sql/pglite/contrib/pgcrypto");
process.env.JWT_SECRET = "tracker-boarding-tests-only";

test("Teltonika and Ruptela can verify a boarding without any driver session", async t => {
  const pg = new PGlite({ extensions: { pgcrypto } });
  t.after(() => pg.close());
  const q = (sql, params) => params ? pg.query(sql,params) : pg.exec(sql).then(r=>r.at(-1) ?? {rows:[]});
  await require("../scripts/migration-runner").migrate({query:q},path.join(__dirname,"../src/db/migrations"),()=>{});
  require("../dist/db").getClient = async () => ({query:q,release(){}});
  let live;
  const cache = require.resolve("../dist/redis/client");
  require.cache[cache] = {id:cache,filename:cache,loaded:true,exports:{__esModule:true,default:{isReady:true,get:async()=>JSON.stringify(live)}}};
  const {recordBoarding,endBoarding} = require("../dist/boardings/service");
  const {id:routeId} = (await q("INSERT INTO routes(name,short_name,color,visible_in_app) VALUES('Pilot','P','#123456',true) RETURNING id")).rows[0];
  const {id:routeVariantId} = (await q("INSERT INTO route_variants(route_id,direction,name) VALUES($1,'ida','Ida del piloto') RETURNING id",[routeId])).rows[0];
  const {id:user} = (await q("INSERT INTO users(auth_provider) VALUES('guest') RETURNING id")).rows[0];
  const {id:other} = (await q("INSERT INTO users(auth_provider) VALUES('guest') RETURNING id")).rows[0];
  for (const [i,provider] of ["TELTONIKA","RUPTELA"].entries()) {
    const busId = "TRACKER-" + i;
    const {id:vehicle} = (await q("INSERT INTO fleet_vehicles(tracking_id,economic_number) VALUES($1,$2) RETURNING id",[busId,String(i+1)])).rows[0];
    const {id:device} = (await q("INSERT INTO tracking_devices(imei,provider,public_visible) VALUES($1,$2,true) RETURNING id",["12345678901234"+i,provider])).rows[0];
    async function assign() {
      return (await q("INSERT INTO vehicle_device_assignments(device_id,vehicle_id,route_variant_id) VALUES($1,$2,$3) RETURNING id",[device,vehicle,routeVariantId])).rows[0].id;
    }
    let assignment = await assign();
    const origin = 31.8;
    let serial = 0;
    async function setFix(lat, {satellites=8, hdop=provider==="RUPTELA"?1.3:undefined, at=Date.now(), published=true} = {}) {
      const {revision} = (await q("SELECT revision FROM tracking_devices WHERE id=$1",[device])).rows[0];
      const longitude = -116.6;
      live = {provider,deviceId:device,deviceRevision:revision,sourceId:device,sourceType:"driver",
        busId,routeId,routeVariantId,routeVariantDirection:"ida",latitude:lat,longitude,timestamp:at,updatedAt:Date.now()};
      if (published) await q(`INSERT INTO vehicle_gps_locations(source,device_id,vehicle_id,assignment_id,device_revision,
        latitude,longitude,satellites,recorded_at,delivery_status,event_key,telemetry)
        VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,'published',$10,$11)`,
        [provider,device,vehicle,assignment,revision,lat,longitude,satellites,new Date(at),String(++serial),JSON.stringify({hdop})]);
    }
    const passenger = (lat=origin) => ({busId,routeId,routeVariantId,routeVariantDirection:"ida",
      sourceType:"user",sourceId:"untrusted",accuracy:10,latitude:lat,longitude:-116.6,timestamp:Date.now()});
    await setFix(origin,{published:false});
    await assert.rejects(recordBoarding(user,passenger()),{details:{code:"BOARDING_TRACKER_GPS_QUALITY"}});
    await setFix(origin,{satellites:3,at:Date.now()-10});
    await assert.rejects(recordBoarding(user,passenger()),{details:{code:"BOARDING_TRACKER_GPS_QUALITY"}});
    if (provider === "RUPTELA") {
      await setFix(origin,{hdop:8,at:Date.now()-20});
      await assert.rejects(recordBoarding(user,passenger()),{details:{code:"BOARDING_TRACKER_GPS_QUALITY"}});
    }
    await setFix(origin,{at:Date.now()-80000});
    await assert.rejects(recordBoarding(user,passenger()),{statusCode:409});
    await setFix(origin,{at:Date.now()-54000});
    await assert.rejects(recordBoarding(user,{...passenger(),routeVariantDirection:"vuelta"}),{statusCode:409});
    await assert.rejects(recordBoarding(user,passenger(origin+0.01)),{statusCode:403});
    await assert.rejects(recordBoarding(user,{...passenger(),accuracy:80}),{statusCode:422});
    const pending = await recordBoarding(user,passenger());
    assert.equal(pending.status,"pending");
    const row = (await q("SELECT vehicle_id,driver_session_id,tracker_assignment_id FROM passenger_boardings WHERE id=$1",[pending.id])).rows[0];
    assert.deepEqual(row,{vehicle_id:vehicle,driver_session_id:null,tracker_assignment_id:assignment});
    assert.equal((await q("SELECT count(*)::int AS n FROM driver_sessions")).rows[0].n,0);
    await assert.rejects(recordBoarding(other,passenger(),pending.id),{statusCode:409});
    const age = () => q("UPDATE passenger_boardings SET created_at=now()-interval '40 seconds',last_received_at=now()-interval '10 seconds',last_timestamp=$2 WHERE id=$1",[pending.id,Date.now()-30000]);
    await age();
    await setFix(origin+0.00050,{at:Date.now()-45000});
    assert.equal((await recordBoarding(user,passenger(origin+0.00049),pending.id)).status,"pending","buffered fix must not verify");
    await age();
    await setFix(origin+0.00032);
    assert.equal((await recordBoarding(user,passenger(origin-0.00032),pending.id)).status,"pending","opposite movement must not verify");
    await age();
    await setFix(origin+0.00050);
    assert.equal((await recordBoarding(user,passenger(origin+0.00049),pending.id)).status,"verified");
    await q("UPDATE fleet_vehicles SET is_test_vehicle=true WHERE id=$1",[vehicle]);
    await assert.rejects(recordBoarding(user,passenger(origin+0.00049),pending.id),{details:{code:"BOARDING_TRACKER_UNAVAILABLE"}});
    await q("UPDATE fleet_vehicles SET is_test_vehicle=false WHERE id=$1",[vehicle]);
    await q("UPDATE vehicle_device_assignments SET unassigned_at=now() WHERE id=$1",[assignment]);
    await assert.rejects(recordBoarding(user,passenger(origin+0.00049),pending.id),{details:{code:"BOARDING_TRACKER_UNAVAILABLE"}});
    assignment = await assign();
    await setFix(origin);
    await assert.rejects(recordBoarding(user,passenger(),pending.id),{statusCode:409},"new assignment cannot renew old boarding");
    await endBoarding(user,pending.id);
    await q("UPDATE fleet_vehicles SET is_test_vehicle=true WHERE id=$1",[vehicle]);
    await assert.rejects(recordBoarding(user,passenger()),{details:{code:"BOARDING_TRACKER_UNAVAILABLE"}});
  }
});
