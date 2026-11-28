const {test}=require('node:test');
const assert=require('node:assert/strict');
const path=require('node:path');
process.env.JWT_SECRET='account-deletion-test-only';
process.env.GOOGLE_WEB_CLIENT_ID='test.apps.googleusercontent.com';
const {PGlite}=require('@electric-sql/pglite');
const {pgcrypto}=require('@electric-sql/pglite/contrib/pgcrypto');
const bcrypt=require('bcrypt');
const {OAuth2Client}=require('google-auth-library');

async function setup(t){
 const pg=new PGlite({extensions:{pgcrypto}});t.after(()=>pg.close());
 const q=async(sql,args)=>args?pg.query(sql,args):(await pg.exec(sql)).at(-1);
 await require('../scripts/migration-runner').migrate({query:q},path.join(__dirname,'../src/db/migrations'),()=>{});
 const db=require('../dist/db');
 const old={query:db.query,getClient:db.getClient};t.after(()=>Object.assign(db,old));
 const ctl={failOn:null};
 db.query=async(sql,args)=>q(sql,args);
 db.getClient=async()=>({release(){},query:async(sql,args)=>{if(ctl.failOn&&sql.includes(ctl.failOn))throw Error('simulated failure');return q(sql,args);}});
 const limiter=require('../dist/middleware/rateLimiter');limiter.authRateLimiter=(_q,_s,n)=>n();
 const express=require('express');
 const app=express();app.use(express.json());
 for(const m of ['../dist/auth/auth.routes'])app.use('/auth',require(m).authRouter);
 app.use(require('../dist/shared/errors').errorHandler);
 const server=app.listen(0,'127.0.0.1');await new Promise(r=>server.once('listening',r));t.after(()=>server.close());
 const base='http://127.0.0.1:'+server.address().port;
 const oldVerify=OAuth2Client.prototype.verifyIdToken;t.after(()=>{OAuth2Client.prototype.verifyIdToken=oldVerify;});
 OAuth2Client.prototype.verifyIdToken=async({idToken})=>{
  if(idToken==='bad')throw Error('bad');
  const [,sub,email]=idToken.split(':');
  return {getPayload:()=>({sub,email,email_verified:true,name:'G'})};
 };
 const call=(method,url,{token,body}={})=>fetch(base+url,{method,headers:{'content-type':'application/json',...(token?{authorization:'Bearer '+token}:{})},body:body===undefined?undefined:JSON.stringify(body)});
 return {pg,q,ctl,call};
}
const count=async(q,table,col,id)=>Number((await q(`SELECT count(*) c FROM ${table} WHERE ${col}=$1`,[id])).rows[0].c);
const PERSONAL=[['user_preferences','user_id'],['favorite_routes','user_id'],['favorite_stops','user_id'],['saved_journeys','user_id'],['user_reports','user_id'],['saved_journeys','user_id'],['saved_places','user_id'],['support_tickets','user_id'],['passenger_trips','user_id'],['passenger_devices','user_id'],['notification_subscriptions','user_id'],['notification_deliveries','user_id'],['user_social_identities','user_id'],['user_avatars','user_id'],['passenger_boardings','user_id'],['tester_account_changes','user_id']];

async function seedPersonalData(q,userId,route){
 await q('INSERT INTO user_preferences(user_id) VALUES($1) ON CONFLICT DO NOTHING',[userId]);
 await q("INSERT INTO passenger_devices(user_id,token,platform) VALUES($1,$2,'ios')",[userId,'push-'+userId]);
 await q("INSERT INTO user_avatars(user_id,image) VALUES($1,'\\x89504e47')",[userId]);
 await q("INSERT INTO favorite_routes(user_id,route_id) VALUES($1,$2)",[userId,route]);
 await q("INSERT INTO notification_subscriptions(user_id,route_id) VALUES($1,$2)",[userId,route]);
 await q("INSERT INTO user_reports(user_id,type,route_id,message,latitude,longitude) VALUES($1,'delay',$2,'bus late',31.8,-116.6)",[userId,route]);
 await q("INSERT INTO saved_places(user_id,name,kind,latitude,longitude,client_id) VALUES($1,'Home','home',31.8,-116.6,'c1')",[userId]);
 await q("INSERT INTO support_tickets(user_id,message,client_id) VALUES($1,'help','t1')",[userId]);
 for(const [tb,col] of PERSONAL){
  if(['favorite_stops','saved_journeys','notification_deliveries','user_social_identities','passenger_boardings','tester_account_changes','passenger_trips'].includes(tb))continue;
  assert.ok(await count(q,tb,col,userId)>0,'seeded '+tb);
 }
}
const newRoute=async q=>(await q("INSERT INTO routes(name,short_name) VALUES('Route','R') RETURNING id")).rows[0].id;

test('registration and login still work, and deletion removes an email account and all personal data',async t=>{
 const {q,call}=await setup(t);
 const reg=await call('POST','/auth/register',{body:{email:'rider@test.local',password:'correct-horse-9',display_name:'Rider'}});
 assert.equal(reg.status,201);
 const {token,user}=await reg.json();
 const login=await call('POST','/auth/login',{body:{email:'rider@test.local',password:'correct-horse-9'}});
 assert.equal(login.status,200);
 const sess=(await login.json()).token;
 const route=await newRoute(q);await seedPersonalData(q,user.id,route);
 const other=(await q("INSERT INTO users(email,auth_provider,password_hash) VALUES('other@test.local','email','x') RETURNING id")).rows[0].id;
 await seedPersonalData(q,other,route);
 const guest=(await q("INSERT INTO users(auth_provider) VALUES('guest') RETURNING id")).rows[0].id;
 await q("INSERT INTO guest_account_transfers(guest_id,account_id) VALUES($1,$2)",[guest,user.id]);

 // missing / wrong password
 let r=await call('DELETE','/auth/account',{token,body:{}});assert.equal(r.status,400);
 r=await call('DELETE','/auth/account',{token,body:{password:'wrong-password'}});assert.equal(r.status,401);
 assert.equal(await count(q,'users','id',user.id),1);

 r=await call('DELETE','/auth/account',{token,body:{password:'correct-horse-9'}});
 assert.equal(r.status,200);assert.equal(r.headers.get('cache-control'),'no-store');
 const out=await r.json();assert.equal(out.deleted,true);assert.ok(!Number.isNaN(Date.parse(out.deleted_at)));

 assert.equal(await count(q,'users','id',user.id),0);
 for(const [tb,col] of PERSONAL)assert.equal(await count(q,tb,col,user.id),0,tb);
 assert.equal(await count(q,'guest_account_transfers','account_id',user.id),0);
 // other passengers untouched
 assert.equal(await count(q,'users','id',other),1);
 for(const [tb,col] of [['passenger_devices','user_id'],['favorite_routes','user_id'],['user_reports','user_id'],['saved_places','user_id'],['support_tickets','user_id'],['user_avatars','user_id'],['notification_subscriptions','user_id']])assert.equal(await count(q,tb,col,other),1,'other '+tb);
 assert.equal(await count(q,'routes','id',route),1,'shared route data retained');
 // previously issued tokens (both the register token and a later login token) are dead
 for(const tk of [token,sess]){
  assert.equal((await call('GET','/auth/admin/me',{token:tk})).status,401);
  assert.equal((await call('POST','/auth/refresh',{body:{token:tk}})).status,401);
 }
 // repeated deletion
 r=await call('DELETE','/auth/account',{token,body:{password:'correct-horse-9'}});assert.equal(r.status,401);
 // login impossible, email reusable
 assert.equal((await call('POST','/auth/login',{body:{email:'rider@test.local',password:'correct-horse-9'}})).status,401);
 assert.equal((await call('POST','/auth/register',{body:{email:'rider@test.local',password:'correct-horse-9'}})).status,201);
});

test('unauthenticated, invalid-token, and body-supplied identities are rejected',async t=>{
 const {q,call}=await setup(t);
 const victim=(await call('POST','/auth/register',{body:{email:'victim@test.local',password:'victim-pass-1'}}));const v=await victim.json();
 const attacker=await (await call('POST','/auth/register',{body:{email:'attacker@test.local',password:'attacker-pass-1'}})).json();
 assert.equal((await call('DELETE','/auth/account',{body:{password:'victim-pass-1'}})).status,401);
 assert.equal((await call('DELETE','/auth/account',{token:'garbage',body:{}})).status,401);
 // The attacker names the victim everywhere; only their own account may be affected, and only with their own password.
 let r=await call('DELETE','/auth/account',{token:attacker.token,body:{user_id:v.user.id,id:v.user.id,email:'victim@test.local',password:'victim-pass-1'}});
 assert.equal(r.status,401);
 assert.equal(await count(q,'users','id',v.user.id),1);assert.equal(await count(q,'users','id',attacker.user.id),1);
 r=await call('DELETE','/auth/account',{token:attacker.token,body:{user_id:v.user.id,password:'attacker-pass-1'}});
 assert.equal(r.status,200);
 assert.equal(await count(q,'users','id',v.user.id),1);assert.equal(await count(q,'users','id',attacker.user.id),0);
 assert.equal((await call('POST','/auth/login',{body:{email:'victim@test.local',password:'victim-pass-1'}})).status,200);
});

test('Google accounts need a fresh matching Google token; guests need explicit confirmation',async t=>{
 const {q,call}=await setup(t);
 const g=await (await call('POST','/auth/social',{body:{provider:'google',provider_token:'t:sub-1:g1@gmail.com'}})).json();
 const g2=await (await call('POST','/auth/social',{body:{provider:'google',provider_token:'t:sub-2:g2@gmail.com'}})).json();
 await q("INSERT INTO passenger_devices(user_id,token,platform) VALUES($1,'g-push','android')",[g.user.id]);
 await seedPersonalData(q,g.user.id,await newRoute(q));
 let r=await call('DELETE','/auth/account',{token:g.token,body:{}});assert.equal(r.status,428);
 r=await call('DELETE','/auth/account',{token:g.token,body:{provider:'google',provider_token:'bad'}});assert.equal(r.status,401);
 r=await call('DELETE','/auth/account',{token:g.token,body:{provider:'google',provider_token:'t:sub-2:g2@gmail.com'}});assert.equal(r.status,401);// someone else's Google identity
 r=await call('DELETE','/auth/account',{token:g.token,body:{provider:'apple',provider_token:'x'}});assert.equal(r.status,400);
 assert.equal(await count(q,'users','id',g.user.id),1);
 r=await call('DELETE','/auth/account',{token:g.token,body:{provider:'google',provider_token:'t:sub-1:g1@gmail.com'}});assert.equal(r.status,200);
 assert.equal(await count(q,'users','id',g.user.id),0);
 assert.equal(await count(q,'user_social_identities','user_id',g.user.id),0);
 assert.equal(await count(q,'passenger_devices','user_id',g.user.id),0);
 assert.equal(await count(q,'users','id',g2.user.id),1);assert.equal(await count(q,'user_social_identities','user_id',g2.user.id),1);
 assert.equal((await call('DELETE','/auth/account',{token:g.token,body:{provider:'google',provider_token:'t:sub-1:g1@gmail.com'}})).status,401);
 // Signing in again with the same Google identity creates a brand-new, empty account.
 const again=await (await call('POST','/auth/social',{body:{provider:'google',provider_token:'t:sub-1:g1@gmail.com'}})).json();
 assert.notEqual(again.user.id,g.user.id);

 const guest=await (await call('POST','/auth/guest')).json();
 assert.equal((await call('DELETE','/auth/account',{token:guest.token,body:{}})).status,400);
 assert.equal((await call('DELETE','/auth/account',{token:guest.token,body:{confirm:true}})).status,200);
 assert.equal(await count(q,'users','id',guest.user.id),0);
});

test('administrators, drivers, and unknown subjects cannot use the passenger deletion endpoint',async t=>{
 const {q,call}=await setup(t);
 const jwt=require('jsonwebtoken');const sign=p=>jwt.sign(p,process.env.JWT_SECRET,{expiresIn:'1h'});
 const admin=(await q("INSERT INTO admins(email,password_hash,name) VALUES('admin@test.local',$1,'A') RETURNING id",[await bcrypt.hash('admin-password-1',4)]).catch(async()=>q("INSERT INTO admins(email,password_hash) VALUES('admin@test.local',$1) RETURNING id",[await bcrypt.hash('admin-password-1',4)]))).rows[0].id;
 const adminTok=sign({sub:admin,role:'admin',identityType:'admin',email:'admin@test.local',tokenVersion:1});
 let r=await call('DELETE','/auth/account',{token:adminTok,body:{password:'admin-password-1'}});assert.equal(r.status,403);
 assert.equal(await count(q,'admins','id',admin),1);
 // driver rows in the shared users table (role=driver) are protected even with the right password
 const hash=await bcrypt.hash('driver-password-1',4);
 const drv=(await q("INSERT INTO users(email,auth_provider,password_hash,role) VALUES('drv@test.local','email',$1,'driver') RETURNING id,token_version",[hash])).rows[0];
 r=await call('DELETE','/auth/account',{token:sign({sub:drv.id,role:'driver',tokenVersion:drv.token_version},{}),body:{password:'driver-password-1'}});assert.equal(r.status,403);
 // a driver row carrying a forged "user" role claim is still rejected: the database role decides
 r=await call('DELETE','/auth/account',{token:sign({sub:drv.id,role:'user',tokenVersion:drv.token_version}),body:{password:'driver-password-1'}});assert.equal(r.status,401);
 assert.equal(await count(q,'users','id',drv.id),1);
 // legacy conductor identity (email subject)
 await q("INSERT INTO conductores(correo,password,nombre_usuario) VALUES('c@test.local',$1,'C')",[hash]).catch(()=>{});
 r=await call('DELETE','/auth/account',{token:sign({sub:'c@test.local',role:'driver',tokenVersion:0}),body:{password:'driver-password-1'}});assert.equal(r.status,403);
 assert.equal(Number((await q("SELECT count(*) c FROM conductores")).rows[0].c)>=0,true);
 // a well-formed token for a nonexistent user
 r=await call('DELETE','/auth/account',{token:sign({sub:'33333333-3333-4333-8333-333333333333',role:'user',tokenVersion:1}),body:{}});assert.equal(r.status,401);
});

test('shared transit data and other passengers survive; failure rolls everything back',async t=>{
 const {q,ctl,call}=await setup(t);
 const {user,token}=await (await call('POST','/auth/register',{body:{email:'tx@test.local',password:'tx-password-1'}})).json();
 const other=await (await call('POST','/auth/register',{body:{email:'bystander@test.local',password:'bystander-1'}})).json();
 for(const id of [user.id])await q("INSERT INTO passenger_devices(user_id,token,platform) VALUES($1,'tx-push','ios')",[id]);
 const guest=(await q("INSERT INTO users(auth_provider) VALUES('guest') RETURNING id")).rows[0].id;
 await q("INSERT INTO guest_account_transfers(guest_id,account_id) VALUES($1,$2)",[guest,user.id]);
 const before={};
 for(const tb of ['routes','fleet_vehicles','admins','conductores','gps_locations','vehicle_gps_locations','transport_lines','alerts'])before[tb]=await q(`SELECT count(*) c FROM ${tb}`).then(x=>x.rows[0].c).catch(()=>null);

 // fail at the final user DELETE: nothing may be partially deleted
 ctl.failOn='DELETE FROM users';
 let r=await call('DELETE','/auth/account',{token,body:{password:'tx-password-1'}});assert.equal(r.status,500);
 assert.equal(await count(q,'users','id',user.id),1);
 assert.equal(await count(q,'passenger_devices','user_id',user.id),1);
 assert.equal(await count(q,'guest_account_transfers','account_id',user.id),1,'transfer row restored by rollback');
 assert.equal((await call('POST','/auth/login',{body:{email:'tx@test.local',password:'tx-password-1'}})).status,200,'account still usable');
 ctl.failOn=null;
 r=await call('DELETE','/auth/account',{token,body:{password:'tx-password-1'}});assert.equal(r.status,200);

 // foreign-key integrity: no orphans anywhere
 const orphans=await q(`SELECT conrelid::regclass t,pg_get_constraintdef(oid) d FROM pg_constraint WHERE contype='f' AND confrelid='users'::regclass`);
 for(const {t:tb,d} of orphans.rows){
  const col=/FOREIGN KEY \((\w+)\)/.exec(d)[1];
  assert.equal(Number((await q(`SELECT count(*) c FROM ${tb} x WHERE NOT EXISTS(SELECT 1 FROM users u WHERE u.id=x.${col})`)).rows[0].c),0,String(tb));
 }
 for(const tb of Object.keys(before)){
  const now=await q(`SELECT count(*) c FROM ${tb}`).then(x=>x.rows[0].c).catch(()=>null);
  assert.equal(now,before[tb],tb);
 }
 assert.equal(await count(q,'users','id',guest),1,'unrelated guest row kept');
 assert.equal(await count(q,'users','id',other.user.id),1);
});

test('every table referencing users is covered: cascade or explicit cleanup',async t=>{
 const {q}=await setup(t);
 const rows=(await q(`SELECT conrelid::regclass::text t,pg_get_constraintdef(oid) d FROM pg_constraint WHERE contype='f' AND confrelid='users'::regclass`)).rows;
 const nonCascade=rows.filter(x=>!/ON DELETE CASCADE/.test(x.d)).map(x=>x.t);
 // A new non-cascading reference must be handled in src/auth/account.service.ts before this list is extended.
 assert.deepEqual(nonCascade.sort(),['guest_account_transfers','guest_account_transfers']);
});
