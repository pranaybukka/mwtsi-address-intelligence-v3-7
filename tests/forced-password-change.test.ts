import {beforeAll,expect,it,vi} from 'vitest';
import {readFileSync} from 'node:fs';
import {scryptSync} from 'node:crypto';
import {cookies} from 'next/headers';
import {db} from '../src/db/connection';
import {createBatch} from '../src/db/batches';
import {initializeAuth,bootstrapSecretPath,resetAdminBootstrap} from '../src/lib/auth';
import {LEGACY_USER_ENTITLEMENTS} from '../src/lib/entitlements';
import {POST as signIn} from '../src/app/api/auth/login/route';
import {POST as changePassword} from '../src/app/api/auth/password/route';
import {GET as me} from '../src/app/api/auth/me/route';
import {GET as listBatches} from '../src/app/api/batches/route';
import {GET as getBatch} from '../src/app/api/batches/[id]/route';
import {GET as getRecord} from '../src/app/api/records/[id]/route';
import {GET as dashboard} from '../src/app/api/dashboard/route';
import {GET as listExports} from '../src/app/api/exports/route';
import {GET as directExport} from '../src/app/api/batches/[id]/export/route';
import {POST as queueExport} from '../src/app/api/batches/[id]/exports/route';
import {GET as referenceManage} from '../src/app/api/reference/manage/route';
import {GET as listUsers,POST as createUser} from '../src/app/api/admin/users/route';
import {PATCH as updateUser} from '../src/app/api/admin/users/[id]/route';
const GROUP='Forced Change Group',CHANGE_FIRST='Change your password before continuing',ADMIN_ONLY='Administrator access required';
const entitlements={...LEGACY_USER_ENTITLEMENTS,exportResults:true};
let batchId:string,recordId:string,boss:string|undefined;
const stamp=()=>Date.now().toString(36)+Math.random().toString(36).slice(2,6);
const req=(url:string,body?:unknown,method=body===undefined?'GET':'POST')=>new Request('http://localhost'+url,{method,headers:{'Content-Type':'application/json'},body:body===undefined?undefined:JSON.stringify(body)});
const ctx=(id:string)=>({params:Promise.resolve({id})});
const as=(token:string)=>vi.mocked(cookies).mockResolvedValue({get:(name:string)=>name==='mwtsi-session'?{value:token}:undefined} as never);
const tokenOf=(response:Response)=>response.headers.get('Set-Cookie')!.match(/mwtsi-session=([^;]+)/)![1];
async function signInAs(username:string,password:string){const response=await signIn(req('/api/auth/login',{username,password}));expect(response.status,username).toBe(200);return tokenOf(response);}
async function changeTo(token:string,current:string,password:string){as(token);const response=await changePassword(req('/api/auth/password',{currentPassword:current,password}));expect(response.status).toBe(200);return tokenOf(response);}
async function bossToken(){
 if(!boss||!db().prepare('SELECT 1 FROM auth_users WHERE username=? AND must_change=0').get(boss)){boss='boss-'+stamp();const reset=resetAdminBootstrap(boss);await changeTo(await signInAs(boss,reset.password),reset.password,'Boss-password-2026-ok');}
 return signInAs(boss,'Boss-password-2026-ok');
}
async function adminCreate(role:'User'|'Admin',password:string){as(await bossToken());const username=`${role.toLowerCase()}-${stamp()}`;const response=await createUser(req('/api/admin/users',{username,role,group:role==='User'?GROUP:null,password,active:true,entitlements}));expect(response.status).toBe(201);return {username,id:(await response.json()).id as string};}
async function adminReset(role:'User'|'Admin',password:string){const created=await adminCreate(role,'Initial-password-2026');const old=await signInAs(created.username,'Initial-password-2026');await changeTo(old,'Initial-password-2026','Settled-password-2026');as(await bossToken());const response=await updateUser(req('/api/admin/users/'+created.id,{username:created.username,role,group:role==='User'?GROUP:null,password,active:true},'PATCH'),ctx(created.id));expect(response.status).toBe(200);return created;}
const filePassword=()=>/^password: (.+)$/m.exec(readFileSync(bootstrapSecretPath()!,'utf8'))![1];
// Each account kind resolves to a signed-in session whose account must change its password.
const kinds:[string,'User'|'Admin',()=>Promise<{username:string;password:string}>][]=[
 ['Admin-created User','User',async()=>({username:(await adminCreate('User','Created-user-2026')).username,password:'Created-user-2026'})],
 ['Admin-created Admin','Admin',async()=>({username:(await adminCreate('Admin','Created-admin-2026')).username,password:'Created-admin-2026'})],
 ['Admin-reset User','User',async()=>({username:(await adminReset('User','Reset-user-2026-x')).username,password:'Reset-user-2026-x'})],
 ['Admin-reset Admin','Admin',async()=>({username:(await adminReset('Admin','Reset-admin-2026-x')).username,password:'Reset-admin-2026-x'})],
 ['create-admin reset of an existing account','Admin',async()=>{const {username}=await adminCreate('User','Before-cli-2026-x');await changeTo(await signInAs(username,'Before-cli-2026-x'),'Before-cli-2026-x','Settled-password-2026');return resetAdminBootstrap(username);}],
 ['first-install bootstrap Admin','Admin',async()=>{for(const table of ['auth_sessions','auth_login_attempts','auth_users'])db().prepare(`DELETE FROM ${table}`).run();db().prepare("DELETE FROM metadata WHERE key IN ('auth-initialized','auth-default-password-retired')").run();vi.spyOn(console,'warn').mockImplementationOnce(()=>{});initializeAuth();return {username:'admin',password:filePassword()};}],
 ['legacy 123456 upgrade bootstrap Admin','Admin',async()=>{const salt='00'.repeat(16),legacy='scrypt$'+salt+'$'+scryptSync('123456',salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');db().prepare("UPDATE auth_users SET password_hash=?,must_change=1 WHERE username='admin'").run(legacy);db().prepare("DELETE FROM metadata WHERE key='auth-default-password-retired'").run();vi.spyOn(console,'warn').mockImplementationOnce(()=>{});initializeAuth();return {username:'admin',password:filePassword()};}],
];
const operations:[string,'data'|'export'|'admin',()=>Promise<Response>][]=[
 ['GET /api/batches','data',()=>listBatches(req('/api/batches'))],
 ['GET /api/batches/[id]','data',()=>getBatch(req('/api/batches/'+batchId),ctx(batchId))],
 ['GET /api/records/[id]','data',()=>getRecord(req('/api/records/'+recordId),ctx(recordId))],
 ['GET /api/dashboard','data',()=>dashboard(req('/api/dashboard'))],
 ['GET /api/exports','export',()=>listExports(req('/api/exports'))],
 ['GET /api/batches/[id]/export','export',()=>directExport(req(`/api/batches/${batchId}/export?mode=full`),ctx(batchId))],
 ['POST /api/batches/[id]/exports','export',()=>queueExport(req(`/api/batches/${batchId}/exports`,{query:'mode=full',requestKey:'forced-'+stamp()}),ctx(batchId))],
 ['GET /api/reference/manage','admin',()=>referenceManage(req('/api/reference/manage'))],
 ['GET /api/admin/users','admin',()=>listUsers(req('/api/admin/users'))],
 ['POST /api/admin/users','admin',()=>createUser(req('/api/admin/users',{username:'made-'+stamp(),role:'User',group:GROUP,password:'Made-by-probe-2026',active:true}))],
];
beforeAll(()=>{const batch=createBatch('forced-change.xlsx',[{Name:'FORCED CHANGE PERSON',Address1:'100 EXAMPLE ROAD',Address2:'',Address3:'',Group:GROUP}]);batchId=batch.id;recordId=batch.records[0].id;});

it.each(kinds)('%s gets 403 on protected operations until the password is changed, then succeeds',async(_kind,role,issue)=>{
 const {username,password}=await issue();const token=await signInAs(username,password);as(token);
 const who=await me(req('/api/auth/me'));expect(who.status).toBe(200);expect((await who.json()).user).toMatchObject({username,role,mustChangePassword:true});
 for(const [name,,call] of operations){const response=await call();expect(response.status,name).toBe(403);expect((await response.json()).error,name).toBe(CHANGE_FIRST);}
 const fresh=await changeTo(token,password,'Now-changed-password-2026');as(fresh);
 for(const [name,kind,call] of operations){const response=await call();
  if(kind==='admin'&&role==='User'){expect(response.status,name).toBe(403);expect((await response.json()).error,name).toBe(ADMIN_ONLY);continue;}
  expect(response.status,name).toBeLessThan(300);}
});
