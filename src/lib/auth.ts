import {userEntitlements} from '@/db/entitlements';
import {hasEntitlement,type WorkspaceEntitlement} from './entitlements';
import {randomBytes,randomUUID,scrypt as derive,scryptSync,timingSafeEqual,createHash} from 'node:crypto';
import {cookies} from 'next/headers';
import fs from 'node:fs';
import path from 'node:path';
import {db} from '@/db/connection';
import {checkLocalMutation} from './api';
import {writeOwnerOnlyFile} from './owner-only-file';
import {canonicalAddress,isTrustedProxy,proxyConfig} from './trusted-proxies';
import type {AuthUser} from './auth-types';
export const SESSION_COOKIE='mwtsi-session';
const SESSION_MS=8*60*60*1000;
const scrypt=(password:string,salt:string,length:number,parameters:typeof options)=>new Promise<Buffer>((resolve,reject)=>derive(password,salt,length,parameters,(error,key)=>error?reject(error):resolve(key)));
const options={N:32768,r:8,p:1,maxmem:64*1024*1024};
export class AccessError extends Error {constructor(message:string,public status=403){super(message);}}
interface UserRow {id:string;username:string;password_hash:string;role:'Admin'|'User';group_name:string|null;must_change:number;active:number;}
const dto=(u:UserRow):AuthUser=>({id:u.id,username:u.username,role:u.role,group:u.group_name,mustChangePassword:!!u.must_change,active:!!u.active,entitlements:userEntitlements(u.id,u.role)});
export const tokenHash=(s:string)=>createHash('sha256').update(s).digest('hex');
export function authAudit(actor:AuthUser|null,action:string,target:string|null,detail=''){db().prepare('INSERT INTO auth_audit(at,actor_id,actor_username,action,target_id,detail) VALUES (?,?,?,?,?,?)').run(new Date().toISOString(),actor?.id??null,actor?.username??null,action,target,detail);}
const LEGACY_DEFAULT_PASSWORD='123456';
const DEFAULT_BOOTSTRAP_TTL_HOURS=24,MAX_BOOTSTRAP_TTL_HOURS=720,HOUR_MS=60*60*1000;
// Invalid values fall back to the 24-hour default so a typo never disables expiry or blocks sign-in.
export function bootstrapPasswordTtlMs(){
 const raw=process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS?.trim();if(!raw)return DEFAULT_BOOTSTRAP_TTL_HOURS*HOUR_MS;
 const hours=/^(\d+(\.\d*)?|\.\d+)$/.test(raw)?Number(raw):NaN;if(hours>0&&hours<=MAX_BOOTSTRAP_TTL_HOURS)return Math.round(hours*HOUR_MS);
 console.warn(`[auth] Ignoring MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS="${raw}": use a number of hours above 0 and at most ${MAX_BOOTSTRAP_TTL_HOURS}. One-time passwords expire after ${DEFAULT_BOOTSTRAP_TTL_HOURS} hours.`);
 return DEFAULT_BOOTSTRAP_TTL_HOURS*HOUR_MS;
}
function recordOneTimePassword(userId:string,hash:string){const expiresAt=Date.now()+bootstrapPasswordTtlMs();db().prepare('INSERT OR REPLACE INTO auth_one_time_passwords VALUES (?,?,?)').run(userId,hash,expiresAt);return expiresAt;}
function assertOneTimePasswordCurrent(row:Pick<UserRow,'id'|'username'|'password_hash'>,now=Date.now()){
 const pending=db().prepare('SELECT expires_at FROM auth_one_time_passwords WHERE user_id=? AND password_hash=?').get(row.id,row.password_hash) as {expires_at:number}|undefined;
 if(!pending||now<pending.expires_at)return;
 removeBootstrapSecret(row.username);authAudit(null,'ONE_TIME_PASSWORD_EXPIRED',row.id);
 throw new AccessError('This one-time password has expired. Ask the host operator to run npm run create-admin for a new one.',401);
}
export function bootstrapSecretPath(){const file=process.env.ADDRESS_DB_PATH||path.join(process.cwd(),'data','address.db');return file===':memory:'?null:path.join(path.dirname(path.resolve(file)),'admin-bootstrap-password.txt');}
function bootstrapPassword(){const supplied=process.env.MWTSI_BOOTSTRAP_ADMIN_PASSWORD;if(supplied===undefined||supplied==='')return {password:randomBytes(18).toString('base64url'),supplied:false};validatePassword(supplied);return {password:supplied,supplied:true};}
const hashSync=(password:string)=>{const salt=randomBytes(16).toString('hex');return 'scrypt$'+salt+'$'+scryptSync(password,salt,64,options).toString('hex');};
function matchesSync(password:string,hash:string){const [,salt,hex]=hash.split('$');if(!salt||!hex)return false;const key=scryptSync(password,salt,64,options);const expected=Buffer.from(hex,'hex');return expected.length===key.length&&timingSafeEqual(expected,key);}
function publishBootstrapSecret(username:string,secret:{password:string;supplied:boolean},expiresAt:number,strict:boolean){
 const expires=new Date(expiresAt).toISOString();
 if(secret.supplied){console.warn(`[auth] Admin "${username}" requires a password change; its one-time password is MWTSI_BOOTSTRAP_ADMIN_PASSWORD and expires at ${expires}.`);return;}
 const file=bootstrapSecretPath();
 if(!file){console.warn(`[auth] One-time password for Admin "${username}": ${secret.password} (expires at ${expires}; change it at first sign-in).`);return;}
 try{writeOwnerOnlyFile(file,`username: ${username}\npassword: ${secret.password}\nexpires: ${expires}\n`);}catch(error){console.error('[auth]',error instanceof Error?error.message:error);if(strict)throw error;console.warn(`[auth] Admin "${username}" keeps an unpublished one-time password (expires at ${expires}); reset it with npm run create-admin.`);return;}
 console.warn(`[auth] One-time password for Admin "${username}" written to ${file} (owner-only, expires at ${expires}). Sign in and change it; the file is removed after the change.`);
}
export function removeBootstrapSecret(username:string){const file=bootstrapSecretPath();if(!file)return;try{const owner=/^username: (.*)$/m.exec(fs.readFileSync(file,'utf8'))?.[1];if(owner?.toLowerCase()===username.toLowerCase())fs.rmSync(file,{force:true});}catch{}}
function retireLegacyDefaultPassword(strict:boolean){
 if(db().prepare("SELECT value FROM metadata WHERE key='auth-default-password-retired'").get())return;
 db().transaction(()=>{
  if(db().prepare("SELECT value FROM metadata WHERE key='auth-default-password-retired'").get())return;
  const rows=db().prepare("SELECT id,username,password_hash FROM auth_users WHERE role='Admin' AND must_change=1").all() as Pick<UserRow,'id'|'username'|'password_hash'>[];
  for(const row of rows){if(!matchesSync(LEGACY_DEFAULT_PASSWORD,row.password_hash))continue;const secret=bootstrapPassword();
   const hash=hashSync(secret.password);
   db().prepare('UPDATE auth_users SET password_hash=? WHERE id=?').run(hash,row.id);db().prepare('DELETE FROM auth_sessions WHERE user_id=?').run(row.id);
   authAudit(null,'DEFAULT_PASSWORD_RETIRED',row.id);publishBootstrapSecret(row.username,secret,recordOneTimePassword(row.id,hash),strict);}
  db().prepare("INSERT INTO metadata(key,value) VALUES ('auth-default-password-retired','1')").run();
 }).immediate();
}
// strict=false (create-admin) still writes the bootstrap file when it can be protected, but does not abort when it cannot, so recovery always works.
export function initializeAuth(strict=true){
 if(!db().prepare("SELECT value FROM metadata WHERE key='auth-initialized'").get())db().transaction(()=>{
  if(db().prepare("SELECT value FROM metadata WHERE key='auth-initialized'").get())return;
  const secret=bootstrapPassword(),id=randomUUID(),hash=hashSync(secret.password);
  db().prepare('INSERT INTO auth_users(id,username,password_hash,role,created_at) VALUES (?,?,?,?,?)').run(id,'admin',hash,'Admin',new Date().toISOString());
  db().prepare("INSERT INTO metadata(key,value) VALUES ('auth-initialized','1')").run();
  db().prepare("INSERT OR IGNORE INTO metadata(key,value) VALUES ('auth-default-password-retired','1')").run();
  authAudit(null,'BOOTSTRAP_ADMIN_CREATED',id);publishBootstrapSecret('admin',secret,recordOneTimePassword(id,hash),strict);
 }).immediate();
 retireLegacyDefaultPassword(strict);
}
export function resetAdminBootstrap(username='admin'){
 const name=username.trim().toLowerCase();if(!/^[a-z0-9._-]{1,64}$/.test(name))throw new AccessError('Usernames accept 1-64 letters, numbers, dots, underscores or hyphens',400);
 initializeAuth(false);const password=randomBytes(18).toString('base64url'),hash=hashSync(password);
 const expiresAt=db().transaction(()=>{
  const row=db().prepare('SELECT id FROM auth_users WHERE username=? COLLATE NOCASE').get(name) as {id:string}|undefined;const id=row?.id??randomUUID();
  if(row)db().prepare("UPDATE auth_users SET password_hash=?,role='Admin',group_name=NULL,must_change=1,active=1 WHERE id=?").run(hash,id);
  else db().prepare("INSERT INTO auth_users(id,username,password_hash,role,created_at) VALUES (?,?,?,'Admin',?)").run(id,name,hash,new Date().toISOString());
  db().prepare('DELETE FROM auth_sessions WHERE user_id=?').run(id);db().prepare('DELETE FROM auth_login_attempts WHERE username=?').run(name);db().prepare('DELETE FROM auth_login_client_attempts WHERE username=?').run(name);revokeKnownClients(id);authAudit(null,'ADMIN_RESET_BY_CLI',id);
  return recordOneTimePassword(id,hash);
 }).immediate();
 removeBootstrapSecret(name);
 return {username:name,password,expiresAt};
}
export function validatePassword(value:unknown):asserts value is string {if(typeof value!=='string'||value.length<12||value.length>128)throw new AccessError('Use a password of 12 to 128 characters',400);}
export async function hashPassword(password:string){const salt=randomBytes(16).toString('hex');const key=await scrypt(password,salt,64,options) as Buffer;return 'scrypt$'+salt+'$'+key.toString('hex');}
async function matches(password:string,hash:string){const [,salt,hex]=hash.split('$');if(!salt||!hex)return false;const key=await scrypt(password,salt,64,options) as Buffer;const expected=Buffer.from(hex,'hex');return expected.length===key.length&&timingSafeEqual(expected,key);}
export function issueSession(userId:string){const token=randomBytes(32).toString('hex');db().prepare('DELETE FROM auth_sessions WHERE expires_at<=?').run(Date.now());db().prepare('INSERT INTO auth_sessions VALUES (?,?,?)').run(tokenHash(token),userId,Date.now()+SESSION_MS);return token;}
export function sessionUser(token:string|undefined){initializeAuth();if(!token||!/^[a-f0-9]{64}$/.test(token))return null;const row=db().prepare('SELECT u.* FROM auth_users u JOIN auth_sessions s ON s.user_id=u.id WHERE s.token_hash=? AND s.expires_at>? AND u.active=1').get(tokenHash(token),Date.now()) as UserRow|undefined;return row?dto(row):null;}
export function activeUser(id:string){const row=db().prepare('SELECT * FROM auth_users WHERE id=? AND active=1').get(id) as UserRow|undefined;return row?dto(row):null;}
export function assertEntitlement(user:AuthUser,key:WorkspaceEntitlement){if(!hasEntitlement(user,key))throw new AccessError('Workspace entitlement required: '+key);}
export async function currentUser(){return sessionUser((await cookies()).get(SESSION_COOKIE)?.value);}
const LOGIN_WINDOW_MS=15*60*1000,CLIENT_FAILURE_LIMIT=5,USERNAME_FAILURE_LIMIT=50,KNOWN_CLIENT_MS=30*24*60*60*1000;
const UNIDENTIFIED_CLIENT='unidentified',PEER_ADDRESS_HEADER='x-mwtsi-peer-address',PEER_ADDRESS_HOOK=Symbol.for('mwtsi.peer-address-hook');
// Returns a client address only when it can be trusted, otherwise null.
export function clientAddress(request:Request){
 // Backstop for servers that skipped startup validation: an invalid configuration throws, so login fails closed.
 const config=proxyConfig();
 const peer=(globalThis as Record<symbol,unknown>)[PEER_ADDRESS_HOOK]?canonicalAddress(request.headers.get(PEER_ADDRESS_HEADER)):null;
 if(!peer||!config.trust||!isTrustedProxy(config,peer))return peer;
 const hops=(request.headers.get('x-forwarded-for')??'').split(',').map(hop=>hop.trim()).filter(Boolean);
 for(let n=hops.length-1;n>=0;n--){const hop=canonicalAddress(hops[n]);if(!hop)return null;if(!isTrustedProxy(config,hop))return hop;}
 return null;
}
export const revokeKnownClients=(userId:string)=>db().prepare('DELETE FROM auth_login_known_clients WHERE user_id=?').run(userId);
const recordFailure=(table:'auth_login_attempts'|'auth_login_client_attempts',keys:string[],now:number)=>db().prepare(`INSERT INTO ${table} VALUES (${keys.map(()=>'?').join(',')},1,?) ON CONFLICT(${table==='auth_login_attempts'?'username':'username,client'}) DO UPDATE SET failures=CASE WHEN ?-window_start>=${LOGIN_WINDOW_MS} THEN 1 ELSE failures+1 END,window_start=CASE WHEN ?-window_start>=${LOGIN_WINDOW_MS} THEN ? ELSE window_start END`).run(...keys,now,now,now,now);
const blocked=(attempt:{failures:number;window_start:number}|undefined,limit:number,now:number)=>!!attempt&&attempt.failures>=limit&&now-attempt.window_start<LOGIN_WINDOW_MS;
export async function login(username:unknown,password:unknown,client:string|null=null){
 initializeAuth();if(typeof username!=='string'||typeof password!=='string'||username.length>64||password.length>128)throw new AccessError('Invalid username or password',401);
 const name=username.trim().toLowerCase(),now=Date.now(),clientKey=client?tokenHash(client):UNIDENTIFIED_CLIENT;
 db().prepare('DELETE FROM auth_login_client_attempts WHERE window_start<=?').run(now-LOGIN_WINDOW_MS);
 const pair=db().prepare('SELECT failures,window_start FROM auth_login_client_attempts WHERE username=? AND client=?').get(name,clientKey) as {failures:number;window_start:number}|undefined;
 const attempt=db().prepare('SELECT failures,window_start FROM auth_login_attempts WHERE username=?').get(name) as {failures:number;window_start:number}|undefined;
 const row=db().prepare('SELECT * FROM auth_users WHERE username=? COLLATE NOCASE').get(name) as UserRow|undefined;
 const known=!!client&&!!row&&!!db().prepare('SELECT 1 FROM auth_login_known_clients WHERE user_id=? AND client=? AND last_success>?').get(row.id,clientKey,now-KNOWN_CLIENT_MS);
 if(blocked(pair,CLIENT_FAILURE_LIMIT,now)||(!known&&blocked(attempt,USERNAME_FAILURE_LIMIT,now)))throw new AccessError('Too many login attempts. Try again in 15 minutes.',429);
 // Always perform password derivation, including unknown accounts.
 const dummy=db().prepare("SELECT password_hash FROM auth_users WHERE role='Admin' LIMIT 1").get() as {password_hash:string};
 const correct=await matches(password,row?.password_hash??dummy.password_hash);if(correct&&row?.active)assertOneTimePasswordCurrent(row);
 if(!row||!row.active||!correct){
  db().transaction(()=>{recordFailure('auth_login_client_attempts',[name,clientKey],now);recordFailure('auth_login_attempts',[name],now);})();
  throw new AccessError('Invalid username or password',401);
 }
 const fresh=db().prepare('SELECT * FROM auth_users WHERE id=? AND password_hash=? AND active=1').get(row.id,row.password_hash) as UserRow|undefined;if(!fresh)throw new AccessError('Invalid username or password',401);
 db().transaction(()=>{db().prepare('DELETE FROM auth_login_client_attempts WHERE username=? AND client=?').run(name,clientKey);db().prepare('DELETE FROM auth_login_known_clients WHERE last_success<=?').run(now-KNOWN_CLIENT_MS);if(client)db().prepare('INSERT INTO auth_login_known_clients VALUES (?,?,?) ON CONFLICT(user_id,client) DO UPDATE SET last_success=excluded.last_success').run(fresh.id,clientKey,now);})();
 const user=dto(fresh);authAudit(user,'LOGIN',user.id);return {user,token:issueSession(user.id)};
}
export function cookieValue(token:string,request:Request,clear=false){const secure=process.env.ADDRESS_SECURE_COOKIES==='true'||new URL(request.url).protocol==='https:';return `${SESSION_COOKIE}=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${clear?0:SESSION_MS/1000}${secure?'; Secure':''}`;}
export function authError(error:unknown){const known=error instanceof AccessError;if(!known)return unexpectedError(error);return Response.json({error:error.message,...(error.message==='Cross-origin request rejected'?{code:'SERVER_PROCESSING_FAILED',stage:'ORIGIN_VALIDATION'}:{})},{status:error.status,headers:{'Cache-Control':'no-store'}});}
function unexpectedError(error:unknown){
 const requestId=randomUUID(),code=error instanceof Error&&'code' in error&&typeof error.code==='string'?error.code:'UNEXPECTED_ERROR',busy=code.startsWith('SQLITE_BUSY');
 const diagnostics:Record<string,unknown>={event:'api_request_failed',requestId,code,errorType:error instanceof Error?error.name:typeof error};
 // Do not log messages, request bodies or record values; the code and request ID identify the failure.
 if(process.env.NODE_ENV!=='production')diagnostics.frames=error instanceof Error?error.stack?.split('\n').filter(line=>/^\s+at\s/.test(line)):[];
 console.error(diagnostics);
 return Response.json({error:busy?'The database is busy. Try again in a moment.':'The request could not be completed',requestId},{status:busy?503:500,headers:{'Cache-Control':'no-store',...(busy?{'Retry-After':'1'}:{})}});
}
export function withAuth<R extends Request,C>(handler:(request:R,context:C,user:AuthUser)=>Promise<Response>,adminOnly=false,allowPasswordChange=false,entitlement?:WorkspaceEntitlement){return async(request?:R,context?:C)=>{
 try{const user=await currentUser();if(!user)throw new AccessError('Sign in required',401);if(user.mustChangePassword&&!allowPasswordChange)throw new AccessError('Change your password before continuing',403);if(adminOnly&&user.role!=='Admin')throw new AccessError('Administrator access required');
  if(entitlement)assertEntitlement(user,entitlement);
  if(request&&!['GET','HEAD','OPTIONS'].includes(request.method)){try{checkLocalMutation(request);}catch{throw new AccessError('Cross-origin request rejected');}}
  const response=await handler(request as R,context as C,user);response.headers.set('Cache-Control','private, no-store');response.headers.set('Vary','Cookie');return response;
 }catch(error){return authError(error);}
 };}
export async function changePassword(user:AuthUser,current:unknown,password:unknown){validatePassword(password);if(typeof current!=='string'||current.length>128)throw new AccessError('Current password is incorrect',400);const row=db().prepare('SELECT * FROM auth_users WHERE id=?').get(user.id) as UserRow;assertOneTimePasswordCurrent(row);
 if(!await matches(current,row.password_hash))throw new AccessError('Current password is incorrect',400);if(await matches(password,row.password_hash))throw new AccessError('Choose a different password',400);const hash=await hashPassword(password);assertOneTimePasswordCurrent(row);
 const session=db().transaction(()=>{const changed=db().prepare('UPDATE auth_users SET password_hash=?,must_change=0 WHERE id=? AND password_hash=? AND active=1').run(hash,user.id,row.password_hash);if(!changed.changes)throw new AccessError('Account changed. Sign in again.',409);db().prepare('DELETE FROM auth_sessions WHERE user_id=?').run(user.id);revokeKnownClients(user.id);authAudit(user,'PASSWORD_CHANGED',user.id);return issueSession(user.id);})();
 removeBootstrapSecret(row.username);return session;
}

export function withEntitlement<R extends Request,C>(handler:(request:R,context:C,user:AuthUser)=>Promise<Response>,key:WorkspaceEntitlement){return withAuth(handler,false,false,key);}
