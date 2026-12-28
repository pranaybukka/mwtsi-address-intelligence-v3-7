import {afterEach,beforeEach,it,expect,vi} from 'vitest';
import {cookies} from 'next/headers';
import {db} from '../src/db/connection';
import {AuthUser} from '../src/lib/auth-types';
import {issueSession,sessionUser,initializeAuth,login,tokenHash,bootstrapSecretPath,resetAdminBootstrap,clientAddress} from '../src/lib/auth';
import {existsSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {scryptSync} from 'node:crypto';
import {saveUser} from '../src/db/users';
import {createGroups} from '../src/db/groups';
import {datasetGroups} from '../src/lib/access';
import {createBatch,getBatch} from '../src/db/batches';
import {GET as batches} from '../src/app/api/batches/route';
import {GET as batch} from '../src/app/api/batches/[id]/route';
import {PATCH as review} from '../src/app/api/records/[id]/route';
import {POST as accept} from '../src/app/api/batches/[id]/accept/route';
import {POST as password} from '../src/app/api/auth/password/route';
import {POST as signIn} from '../src/app/api/auth/login/route';
import {POST as logout} from '../src/app/api/auth/logout/route';
import {POST as create,GET as users} from '../src/app/api/admin/users/route';
import {PATCH as update,DELETE as remove} from '../src/app/api/admin/users/[id]/route';
import {POST as importGroups} from '../src/app/api/admin/groups/import/route';
import {POST as manageReference} from '../src/app/api/reference/manage/route';
const SECRET='Review-password-2026';
let admin:AuthUser,adminToken:string,originalHash:string,bootstrap:string;
const bootstrapFile=()=>readFileSync(bootstrapSecretPath()!,'utf8');
const filePassword=()=>/^password: (.+)$/m.exec(bootstrapFile())![1];
function cookie(token?:string){vi.mocked(cookies).mockResolvedValue({get:(name:string)=>name==='mwtsi-session'&&token?{value:token}:undefined} as never);}
const req=(url:string,body:unknown={},method='POST',headers:Record<string,string>={})=>new Request('http://localhost'+url,{method,headers:{'Content-Type':'application/json',...headers},body:JSON.stringify(body)});
const ctx=(id:string)=>({params:Promise.resolve({id})});
async function user(group:string|null='Group A',role:'User'|'Admin'='User'){const saved=await saveUser(admin,null,{username:'test-'+Math.random().toString(36).slice(2),role,group,password:SECRET,active:true});db().prepare('UPDATE auth_users SET must_change=0 WHERE id=?').run(saved.id);const token=issueSession(saved.id);return {user:sessionUser(token)!,token};}
function sample(){return createBatch('mixed.xlsx',[{Name:'ALLOWED PERSON',Address1:'100 EXAMPLE ROAD',Address2:'',Address3:'',Group:'Group A'},{Name:'SECRET PERSON B',Address1:'200 EXAMPLE ROAD',Address2:'',Address3:'',Group:'Group B'},{Name:'UNGROUPED PERSON',Address1:'300 EXAMPLE ROAD',Address2:'',Address3:''}]);}
beforeEach(()=>{initializeAuth();const row=db().prepare("SELECT id,password_hash FROM auth_users WHERE username='admin'").get() as {id:string;password_hash:string};originalHash ||= row.password_hash;bootstrap ||= filePassword();db().prepare('DELETE FROM auth_login_attempts').run();db().prepare('DELETE FROM auth_login_client_attempts').run();db().prepare('DELETE FROM auth_login_known_clients').run();db().prepare('DELETE FROM auth_sessions').run();db().prepare('DELETE FROM auth_users WHERE id<>?').run(row.id);db().prepare("UPDATE auth_users SET password_hash=?,role='Admin',active=1,must_change=0 WHERE id=?").run(originalHash,row.id);adminToken=issueSession(row.id);admin=sessionUser(adminToken)!;cookie(adminToken);createGroups(admin,['Group A','Group B']);});
afterEach(()=>{delete (globalThis as Record<symbol,unknown>)[Symbol.for('mwtsi.peer-address-hook')];vi.unstubAllEnvs();});
it('requires sign-in for every protected endpoint including direct download and job URLs',async()=>{
 cookie();const routes=import.meta.glob('../src/app/api/**/route.ts');for(const [path,load] of Object.entries(routes)){if(path.includes('/auth/login/'))continue;const route=await load() as Record<string,Function>;for(const method of ['GET','POST','PATCH','DELETE'])if(route[method]){const response=await route[method](new Request('http://localhost/api/test',{method}),ctx('guessed-id'));expect(response.status,path+' '+method).toBe(401);}}
});
it('never accepts the legacy 123456 default on a new database and writes an owner-only random bootstrap secret',async()=>{
 db().prepare('UPDATE auth_users SET must_change=1 WHERE id=?').run(admin.id);
 expect(bootstrap).toMatch(/^[A-Za-z0-9_-]{24}$/);expect(bootstrapFile()).toContain('username: admin');if(process.platform!=='win32')expect(statSync(bootstrapSecretPath()!).mode&0o777).toBe(0o600);
 expect((await signIn(req('/api/auth/login',{username:'admin',password:'123456'}))).status).toBe(401);
 const response=await signIn(req('/api/auth/login',{username:'admin',password:bootstrap}));expect(response.status).toBe(200);expect((await response.json()).user.mustChangePassword).toBe(true);
});
it('bootstraps admin only once, challenges first login and blocks data until password changes',async()=>{
 db().prepare('UPDATE auth_users SET must_change=1 WHERE id=?').run(admin.id);const response=await signIn(req('/api/auth/login',{username:'admin',password:bootstrap}));expect(response.status).toBe(200);expect((await response.json()).user.mustChangePassword).toBe(true);expect(response.headers.get('Set-Cookie')).toContain('HttpOnly; SameSite=Strict');const token=response.headers.get('Set-Cookie')!.match(/mwtsi-session=([^;]+)/)![1];cookie(token);expect((await batches()).status).toBe(403);expect((await users()).status).toBe(403);
 expect((await password(req('/api/auth/password',{currentPassword:bootstrap,password:'short'}))).status).toBe(400);expect((await password(req('/api/auth/password',{currentPassword:'wrong-current-password',password:SECRET}))).status).toBe(400);expect(existsSync(bootstrapSecretPath()!)).toBe(true);writeFileSync(bootstrapSecretPath()!,bootstrapFile().replace(/\n/g,'\r\n'));
 const changed=await password(req('/api/auth/password',{currentPassword:bootstrap,password:SECRET}));expect(changed.status).toBe(200);expect(existsSync(bootstrapSecretPath()!)).toBe(false);expect(sessionUser(token)).toBeNull();const fresh=changed.headers.get('Set-Cookie')!.match(/mwtsi-session=([^;]+)/)![1];expect(sessionUser(fresh)?.mustChangePassword).toBe(false);cookie(fresh);expect((await batches()).status).toBe(200);await expect(login('admin','123456')).rejects.toThrow('Invalid username');await expect(login('admin',bootstrap)).rejects.toThrow('Invalid username');initializeAuth();expect(sessionUser(fresh)?.mustChangePassword).toBe(false);const stored=db().prepare('SELECT password_hash FROM auth_users WHERE id=?').get(admin.id) as {password_hash:string};expect(stored.password_hash).not.toContain(SECRET);expect(stored.password_hash).not.toContain('123456');
});
it('retires an unchanged legacy 123456 Admin password on upgrade and revokes its sessions',async()=>{
 const salt='00'.repeat(16),legacy='scrypt$'+salt+'$'+scryptSync('123456',salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
 db().prepare('UPDATE auth_users SET password_hash=?,must_change=1 WHERE id=?').run(legacy,admin.id);db().prepare("DELETE FROM metadata WHERE key='auth-default-password-retired'").run();
 const squatter=issueSession(admin.id);initializeAuth();expect(sessionUser(squatter)).toBeNull();
 await expect(login('admin','123456')).rejects.toThrow('Invalid username');const rotated=filePassword();expect(rotated).not.toBe(bootstrap);
 expect((await login('admin',rotated)).user.mustChangePassword).toBe(true);
});
it('lets only the CLI-issued one-time password sign in after a local Admin reset',async()=>{
 const reset=resetAdminBootstrap('admin');expect(reset.password).toMatch(/^[A-Za-z0-9_-]{24}$/);expect(sessionUser(adminToken)).toBeNull();
 await expect(login('admin',bootstrap)).rejects.toThrow('Invalid username');await expect(login('admin','123456')).rejects.toThrow('Invalid username');
 expect((await login('admin',reset.password)).user).toMatchObject({role:'Admin',mustChangePassword:true});
 const created=resetAdminBootstrap('Ops.Admin');expect((await login('ops.admin',created.password)).user).toMatchObject({username:'ops.admin',role:'Admin',mustChangePassword:true});
});
it('returns only assigned-group rows, never foreign or blank groups, even for guessed mixed batch IDs',async()=>{
 const mixed=sample(),foreign=createBatch('hidden.xlsx',[{Name:'HIDDEN',Address1:'',Address2:'',Address3:'',Group:'Group B'}]);const reviewer=await user();cookie(reviewer.token);const list=await(await batches()).json();expect(list.some((b:{id:string})=>b.id===mixed.id)).toBe(true);expect(list.some((b:{id:string})=>b.id===foreign.id)).toBe(false);const response=await batch(new Request('http://localhost/api/batches/'+mixed.id),ctx(mixed.id));const visible=await response.json();expect(visible.records).toHaveLength(1);expect(JSON.stringify(visible)).not.toContain('SECRET PERSON');expect(JSON.stringify(visible)).not.toContain('UNGROUPED PERSON');expect((await batch(undefined,ctx(foreign.id))).status).toBe(404);
 const unassigned=await user(null);cookie(unassigned.token);expect(await(await batches()).json()).toEqual([]);expect((await batch(undefined,ctx(mixed.id))).status).toBe(404);
});
it('denies every admin endpoint to Users, including upload, export, group import and user management',async()=>{
 const reviewer=await user();cookie(reviewer.token);const routes=import.meta.glob('../src/app/api/**/route.ts');const adminPaths=['/admin/','/jobs/','/demo/','/template/','/uploads/','/reference/manage/','/export/'];for(const [path,load] of Object.entries(routes)){const route=await load() as Record<string,Function>;for(const method of ['GET','POST','PATCH','DELETE'])if(route[method]&&(adminPaths.some(part=>path.includes(part))||path.endsWith('/batches/route.ts')&&method==='POST'||path.endsWith('/batches/[id]/route.ts')&&method==='DELETE'||path.endsWith('/settings/route.ts')&&method==='PATCH'))expect((await route[method](new Request('http://localhost/api/test',{method}),ctx('id'))).status,path+' '+method).toBe(403);}
});
it('lets Users edit/pass/fail their records and records the authenticated account instead of supplied initials',async()=>{
 const mixed=sample(),reviewer=await user();cookie(reviewer.token);const own=mixed.records[0],other=mixed.records[1];const denied=await review(req('/api/records/id',{action:'PASS',initials:'XX',version:other.version},'PATCH'),ctx(other.id));expect(denied.status).toBe(404);expect(getBatch(mixed.id)!.records[1].version).toBe(0);
 const saved=await review(req('/api/records/id',{action:'EDIT',reviewer:'EO',reason:'Correct town',edits:{town:'BERLIN',country:'DE',Group:'Group B'},version:own.version},'PATCH'),ctx(own.id));expect(saved.status).toBe(200);const edited=await saved.json();expect(edited.source.Group).toBe('Group A');expect(edited.intelligence.structured.town).toBe('BERLIN');const passed=await review(req('/api/records/id',{action:'PASS',initials:'EO',version:edited.version},'PATCH'),ctx(own.id));expect(passed.status).toBe(200);expect((await passed.json()).reviews.at(-1)).toMatchObject({actorId:reviewer.user.id,actorUsername:reviewer.user.username,reviewer:reviewer.user.username});
 const fresh=sample().records[0];expect((await review(req('/api/records/id',{action:'FAIL',initials:'EO',reason:'Missing evidence',version:0},'PATCH'),ctx(fresh.id))).status).toBe(200);
 expect((await review(req('/api/records/id',{action:'ACCEPT',reviewer:'EO',reason:'Legacy bypass',version:0},'PATCH'),ctx(sample().records[0].id))).status).toBe(403);
});
it('rejects mixed-group bulk selection atomically and scopes bulk response',async()=>{
 const mixed=sample(),reviewer=await user();cookie(reviewer.token);const request=(selection:{id:string;version:number}[])=>req('/api/batches/id/accept',{action:'PASS',initials:'EO',selection});expect((await accept(request(mixed.records.map(r=>({id:r.id,version:0}))),ctx(mixed.id))).status).toBe(403);expect(getBatch(mixed.id)!.records.every(r=>r.version===0)).toBe(true);const response=await accept(request([{id:mixed.records[0].id,version:0}]),ctx(mixed.id));expect(response.status).toBe(200);const visible=await response.json();expect(visible.records).toHaveLength(1);expect(visible.records[0].reviews.at(-1).actorId).toBe(reviewer.user.id);expect(getBatch(mixed.id)!.records[1].version).toBe(0);
});
it('Admin can create/update/reset/disable/delete users; permissions change immediately and audit history survives',async()=>{
 const created=await create(req('/api/admin/users',{username:'reviewer',password:SECRET,role:'User',group:'Group A',active:true}));expect(created.status).toBe(201);const id=(await created.json()).id;const signed=await login('reviewer',SECRET);expect(signed.user.mustChangePassword).toBe(true);expect((await users()).headers.get('Cache-Control')).toContain('no-store');expect(JSON.stringify(await(await users()).json())).not.toContain('password_hash');const changed=await update(req('/api/admin/users/id',{username:'reviewer',role:'User',group:'Group B',active:true},'PATCH'),ctx(id));expect(changed.status).toBe(200);expect(sessionUser(signed.token)).toBeNull();expect((await login('reviewer',SECRET)).user.group).toBe('Group B');
 const reset=await update(req('/api/admin/users/id',{username:'reviewer',role:'User',group:'Group B',active:true,password:'A-new-password-2026'},'PATCH'),ctx(id));expect(reset.status).toBe(200);await expect(login('reviewer',SECRET)).rejects.toThrow();expect((await login('reviewer','A-new-password-2026')).user.mustChangePassword).toBe(true);
 expect((await update(req('/api/admin/users/id',{username:'reviewer',role:'User',group:'Group B',active:false},'PATCH'),ctx(id))).status).toBe(200);await expect(login('reviewer','A-new-password-2026')).rejects.toThrow();expect((await remove(new Request('http://localhost/api/admin/users/id',{method:'DELETE'}),ctx(id))).status).toBe(200);expect(db().prepare('SELECT id FROM auth_audit WHERE target_id=?').all(id).length).toBeGreaterThan(2);
});
it('prevents self deletion/demotion and invalid or duplicate accounts',async()=>{
 expect((await remove(new Request('http://localhost/api/admin/users/id',{method:'DELETE'}),ctx(admin.id))).status).toBe(400);expect((await update(req('/api/admin/users/id',{username:'admin',role:'User',group:'Group A',active:true},'PATCH'),ctx(admin.id))).status).toBe(400);expect((await create(req('/api/admin/users',{username:'ADMIN',password:SECRET,role:'Admin',active:true}))).status).toBe(409);expect((await create(req('/api/admin/users',{username:'bad',password:SECRET,role:'User',group:'Does not exist',active:true}))).status).toBe(400);
});
it('expires and revokes sessions and rejects cross-origin mutation requests',async()=>{
 const reviewer=await user();db().prepare('UPDATE auth_sessions SET expires_at=? WHERE token_hash=?').run(Date.now()-1,tokenHash(reviewer.token));expect(sessionUser(reviewer.token)).toBeNull();const denied=await create(req('/api/admin/users',{},'POST',{Origin:'http://attacker.example'}));expect(denied.status).toBe(403);const result=await logout(req('/api/auth/logout'));expect(result.status).toBe(200);expect(sessionUser(adminToken)).toBeNull();expect(result.headers.get('Set-Cookie')).toContain('Max-Age=0');
});
it('rate limits failed logins and never returns password details',async()=>{
 for(let n=0;n<5;n++)expect((await signIn(req('/api/auth/login',{username:'admin',password:'wrong'}))).status).toBe(401);expect((await signIn(req('/api/auth/login',{username:'admin',password:bootstrap}))).status).toBe(429);
});
const PEER_HOOK=Symbol.for('mwtsi.peer-address-hook');
const peerHook=(on:boolean)=>{const scope=globalThis as Record<symbol,unknown>;if(on)scope[PEER_HOOK]=true;else delete scope[PEER_HOOK];};
const from=(peer:string|null,password:string,headers:Record<string,string>={},username='admin')=>signIn(req('/api/auth/login',{username,password},'POST',{...(peer?{'x-mwtsi-peer-address':peer}:{}),...headers}));
const address=(peer:string|null,forwarded?:string)=>clientAddress(new Request('http://localhost/api/auth/login',{headers:{...(peer?{'x-mwtsi-peer-address':peer}:{}),...(forwarded?{'X-Forwarded-For':forwarded}:{})}}));
it('keys failed logins on the server-derived peer address and ignores forwarded headers by default',async()=>{
 peerHook(true);
 for(let n=0;n<5;n++)expect((await from('203.0.113.9','wrong',{'X-Forwarded-For':`192.0.2.${n}`})).status).toBe(401);
 expect((await from('203.0.113.9',bootstrap,{'X-Forwarded-For':'198.51.100.7'})).status).toBe(429);
 expect((await from('198.51.100.7',bootstrap)).status).toBe(200);
 expect((await from('203.0.113.9',bootstrap)).status).toBe(429);
});
it('trusts forwarded headers only with ADDRESS_TRUST_PROXY=true and a configured trusted proxy peer',()=>{
 expect(address('198.51.100.7','203.0.113.5')).toBeNull();
 peerHook(true);
 expect(address('198.51.100.7','203.0.113.5')).toBe('198.51.100.7');
 expect(address('::ffff:127.0.0.1')).toBe('127.0.0.1');
 expect(address('not-an-address')).toBeNull();
 vi.stubEnv('ADDRESS_TRUSTED_PROXIES','10.0.0.1,10.0.0.2');
 expect(address('10.0.0.1','203.0.113.5')).toBe('10.0.0.1');
 vi.stubEnv('ADDRESS_TRUST_PROXY','1');
 expect(()=>address('10.0.0.1','203.0.113.5')).toThrow('ADDRESS_TRUST_PROXY must be "true" or "false"; got "1".');
 vi.stubEnv('ADDRESS_TRUST_PROXY','true');vi.stubEnv('ADDRESS_TRUSTED_PROXIES','');
 expect(()=>address('10.0.0.1','203.0.113.5')).toThrow('ADDRESS_TRUST_PROXY=true requires ADDRESS_TRUSTED_PROXIES');
 vi.stubEnv('ADDRESS_TRUSTED_PROXIES',' 10.0.0.1 , 10.0.0.2 ');
 expect(address('10.0.0.1','203.0.113.5, 198.51.100.7, 10.0.0.2')).toBe('198.51.100.7');
 expect(address('192.0.2.4','203.0.113.5')).toBe('192.0.2.4');
 expect(address('10.0.0.1')).toBeNull();
 expect(address('10.0.0.1','10.0.0.2')).toBeNull();
 expect(address('10.0.0.1','203.0.113.5, garbage')).toBeNull();
});
it('matches IPv6 trusted proxies and clients regardless of spelling',()=>{
 peerHook(true);vi.stubEnv('ADDRESS_TRUST_PROXY','true');vi.stubEnv('ADDRESS_TRUSTED_PROXIES','2001:DB8:0:0:0:0:0:1');
 expect(address('2001:db8::1','2001:0db8:0000::0042')).toBe('2001:db8::42');
 expect(address('::ffff:7f00:1')).toBe('127.0.0.1');
});
it('throttles per forwarded client behind a trusted proxy',async()=>{
 peerHook(true);vi.stubEnv('ADDRESS_TRUST_PROXY','true');vi.stubEnv('ADDRESS_TRUSTED_PROXIES','10.0.0.1');
 for(let n=0;n<5;n++)expect((await from('10.0.0.1','wrong',{'X-Forwarded-For':'203.0.113.9'})).status).toBe(401);
 expect((await from('10.0.0.1',bootstrap,{'X-Forwarded-For':'203.0.113.9'})).status).toBe(429);
 expect((await from('10.0.0.1',bootstrap,{'X-Forwarded-For':'198.51.100.7'})).status).toBe(200);
 expect((await from('192.0.2.50',bootstrap,{'X-Forwarded-For':'203.0.113.9'})).status).toBe(200);
});
it('falls back to one shared per-username bucket when no client address is available',async()=>{
 for(let n=0;n<5;n++)expect((await from('198.51.100.7','wrong',{'X-Forwarded-For':`192.0.2.${n}`})).status).toBe(401);
 expect((await from(null,bootstrap)).status).toBe(429);
 peerHook(true);expect((await from('198.51.100.7',bootstrap)).status).toBe(200);
});
it('exempts only recently successful identified clients from the per-username limit and revokes them on account changes',async()=>{
 peerHook(true);expect((await from('198.51.100.7',bootstrap)).status).toBe(200);
 db().prepare('INSERT INTO auth_login_attempts VALUES (?,?,?)').run('admin',50,Date.now());
 expect((await from('203.0.113.10',bootstrap)).status).toBe(429);
 expect((await from('198.51.100.7',bootstrap)).status).toBe(200);
 peerHook(false);expect((await from(null,bootstrap)).status).toBe(429);peerHook(true);
 db().prepare('UPDATE auth_login_known_clients SET last_success=?').run(Date.now()-31*24*60*60*1000);
 expect((await from('198.51.100.7',bootstrap)).status).toBe(429);
 const reviewer=await user(),known=()=>(db().prepare('SELECT count(*) AS n FROM auth_login_known_clients WHERE user_id=?').get(reviewer.user.id) as {n:number}).n;
 expect((await from('198.51.100.7',SECRET,{},reviewer.user.username)).status).toBe(200);expect(known()).toBe(1);
 expect((await update(req('/api/admin/users/id',{username:reviewer.user.username,role:'User',group:'Group A',active:true},'PATCH'),ctx(reviewer.user.id))).status).toBe(200);expect(known()).toBe(0);
});
it('registers dataset groups, permits new groups before data exists and imports CSV using uploaded bytes',async()=>{
 sample();expect(datasetGroups()).toEqual(expect.arrayContaining(['Group A','Group B']));createGroups(admin,['Future Group']);const reviewer=await user('Future Group');expect(reviewer.user.group).toBe('Future Group');const upload=new FormData();upload.set('file',new File(['Group,Other\n"São Paulo, Team",ignored\nFuture Group,x\n0012,y\n"Manny\'s Team",z\n"São Paulo, Team",duplicate\n'],'C:\\fakepath\\groups.csv',{type:'application/octet-stream'}));const response=await importGroups(new Request('http://localhost/api/admin/groups/import',{method:'POST',body:upload}));expect(response.status).toBe(200);expect(await response.json()).toEqual({created:3,existing:2});expect(datasetGroups()).toEqual(expect.arrayContaining(['São Paulo, Team','0012',"Manny's Team"]));
});
it('imports XLSX groups with unexpected MIME and rejects invalid group import atomically',async()=>{
 const ExcelJS=(await import('exceljs')).default;const workbook=new ExcelJS.Workbook();const sheet=workbook.addWorksheet('Groups');sheet.addRow(['Group']);sheet.addRow(['New XLSX Group']);sheet.addRow(['New XLSX Group']);const bytes=await workbook.xlsx.writeBuffer();const upload=async(bytes:BlobPart,name='groups.xlsx')=>{const body=new FormData();body.set('file',new File([bytes],name,{type:'text/plain'}));return importGroups(new Request('http://localhost/api/admin/groups/import',{method:'POST',body}));};expect((await upload(bytes as never,'C:\\Users\\Manny\\groups.xlsx')).status).toBe(200);expect((await upload('not Excel')).status).toBe(400);const invalid=await upload('Group\nAtomic New Group\n'+ 'x'.repeat(201),'groups.csv');expect(invalid.status).toBe(400);expect(datasetGroups()).not.toContain('Atomic New Group');expect((await upload('WrongHeader\nExample','groups.csv')).status).toBe(400);
});
it('matches Groups exactly across datasets and invalidates a reassigned User session immediately',async()=>{
 const mixed=sample(),same=createBatch('same-group.xlsx',[{Name:'SECOND DATASET',Address1:'',Address2:'',Address3:'',Group:'Group A'}]),caseVariant=createBatch('case.xlsx',[{Name:'OTHER CASE',Address1:'',Address2:'',Address3:'',Group:'group a'}]);const reviewer=await user();cookie(reviewer.token);const visible=await(await batches()).json();expect(visible.map((b:{id:string})=>b.id)).toEqual(expect.arrayContaining([mixed.id,same.id]));expect(visible.map((b:{id:string})=>b.id)).not.toContain(caseVariant.id);cookie(adminToken);expect((await update(req('/api/admin/users/id',{username:reviewer.user.username,role:'User',group:'Group B',active:true},'PATCH'),ctx(reviewer.user.id))).status).toBe(200);cookie(reviewer.token);expect((await batches()).status).toBe(401);const fresh=await login(reviewer.user.username,SECRET);cookie(fresh.token);const response=await(await batch(undefined,ctx(mixed.id))).json();expect(response.records.map((r:{source:{Group:string}})=>r.source.Group)).toEqual(['Group B']);
});
it('uses Secure cookies for HTTPS and allows sign-in after the failed-login window expires',async()=>{
 const secure=await signIn(new Request('https://localhost/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json',Origin:'https://localhost'},body:JSON.stringify({username:'admin',password:bootstrap})}));expect(secure.status).toBe(200);expect(secure.headers.get('Set-Cookie')).toContain('; Secure');db().prepare('INSERT INTO auth_login_attempts VALUES (?,?,?)').run('admin',5,Date.now()-16*60*1000);expect((await signIn(req('/api/auth/login',{username:'admin',password:bootstrap}))).status).toBe(200);
});

it('preserves a full mixed-case username longer than initials on single and bulk decisions',async()=>{const mixed=sample(),reviewer=await user(),username='Reviewer.MixedCase.'+'x'.repeat(45);await saveUser(admin,reviewer.user.id,{username,role:'User',group:'Group A',active:true});const token=issueSession(reviewer.user.id);cookie(token);const response=await review(req('/api/records/id',{action:'FAIL',reason:'Needs verification',reviewer:'forged',initials:'ZZ',version:0},'PATCH'),ctx(mixed.records[0].id));expect(response.status).toBe(200);expect((await response.json()).reviews.at(-1)).toMatchObject({reviewer:username,actorUsername:username,actorId:reviewer.user.id});const another=sample();const passed=await accept(req('/api/batches/id/accept',{action:'PASS',reviewer:'forged',initials:'ZZ',selection:[{id:another.records[0].id,version:0}]}),ctx(another.id));expect(passed.status).toBe(200);const event=(await passed.json()).records[0].reviews.at(-1);expect(event).toMatchObject({reviewer:username,actorUsername:username,actorId:reviewer.user.id});expect(event.initials).toBeUndefined();});
it('records the signed-in Admin as reference actor, ignoring a client-supplied actor',async()=>{const response=await manageReference(req('/api/reference/manage',{action:'stage-offline',actor:'someone-else',reason:'Audit attribution check'}));expect(response.status).toBe(202);const {id}=await response.json();expect((db().prepare('SELECT actor FROM reference_tasks WHERE id=?').get(id) as {actor:string}).actor).toBe(admin.username);const audit=db().prepare('SELECT actor FROM reference_audit WHERE detail LIKE ?').all('%'+id+'%') as {actor:string}[];expect(audit.length).toBeGreaterThan(0);expect(audit.every(a=>a.actor===admin.username)).toBe(true);db().prepare('DELETE FROM reference_tasks WHERE id=?').run(id);});
it('records the signed-in Admin user ID on reference tasks and audit rows, ignoring a spoofed actor and ID',async()=>{const response=await manageReference(req('/api/reference/manage',{action:'stage-offline',actor:'someone-else',actorId:'forged-id',actor_id:'forged-id',reason:'Audit ID check'}));expect(response.status).toBe(202);const {id}=await response.json();expect(db().prepare('SELECT actor,actor_id FROM reference_tasks WHERE id=?').get(id)).toEqual({actor:admin.username,actor_id:admin.id});expect(db().prepare('SELECT actor,actor_id FROM reference_audit WHERE detail LIKE ?').all('%'+id+'%')).toEqual([{actor:admin.username,actor_id:admin.id}]);db().prepare('DELETE FROM reference_tasks WHERE id=?').run(id);});
it('keeps historical reference actor and actor_id unchanged when the Admin is renamed',async()=>{const other=await user(null,'Admin');const original=other.user.username;cookie(other.token);const response=await manageReference(req('/api/reference/manage',{action:'stage-offline',reason:'Rename check'}));expect(response.status).toBe(202);const {id}=await response.json();await saveUser(admin,other.user.id,{username:original+'-renamed',role:'Admin',group:null,active:true});expect(db().prepare('SELECT username FROM auth_users WHERE id=?').get(other.user.id)).toEqual({username:original+'-renamed'});const recorded={actor:original,actor_id:other.user.id};expect(db().prepare('SELECT actor,actor_id FROM reference_tasks WHERE id=?').get(id)).toEqual(recorded);expect(db().prepare('SELECT actor,actor_id FROM reference_audit WHERE detail LIKE ?').all('%'+id+'%')).toEqual([recorded]);
 expect(()=>db().prepare('UPDATE reference_audit SET actor_id=? WHERE detail LIKE ?').run('forged-id','%'+id+'%')).toThrow('Reference actor is immutable');expect(()=>db().prepare('UPDATE reference_audit SET actor=? WHERE detail LIKE ?').run(original+'-renamed','%'+id+'%')).toThrow('Reference actor is immutable');expect(()=>db().prepare('UPDATE reference_tasks SET actor_id=NULL WHERE id=?').run(id)).toThrow('Reference actor is immutable');
 db().prepare("UPDATE reference_tasks SET status='FAILED',message='Status updates still work',actor=actor WHERE id=?").run(id);expect(db().prepare('SELECT status,actor,actor_id FROM reference_tasks WHERE id=?').get(id)).toEqual({status:'FAILED',...recorded});db().prepare('DELETE FROM reference_tasks WHERE id=?').run(id);});
it('create-admin reset clears the login exemption and per-client attempts for that account',async()=>{peerHook(true);expect((await from('198.51.100.7',bootstrap)).status).toBe(200);for(let n=0;n<3;n++)expect((await from('203.0.113.9','wrong')).status).toBe(401);const count=(sql:string,arg:string)=>(db().prepare(sql).get(arg) as {n:number}).n;expect(count('SELECT count(*) AS n FROM auth_login_known_clients WHERE user_id=?',admin.id)).toBe(1);expect(count('SELECT count(*) AS n FROM auth_login_client_attempts WHERE username=?','admin')).toBe(1);resetAdminBootstrap('admin');expect(count('SELECT count(*) AS n FROM auth_login_known_clients WHERE user_id=?',admin.id)).toBe(0);expect(count('SELECT count(*) AS n FROM auth_login_client_attempts WHERE username=?','admin')).toBe(0);expect(count('SELECT count(*) AS n FROM auth_login_attempts WHERE username=?','admin')).toBe(0);});
it('password change keeps the bootstrap cleanup and also revokes the login exemption',async()=>{writeFileSync(bootstrapSecretPath()!,`username: admin\npassword: ${bootstrap}\n`,{mode:0o600});peerHook(true);const reviewer=await user(),known=()=>(db().prepare('SELECT count(*) AS n FROM auth_login_known_clients WHERE user_id=?').get(reviewer.user.id) as {n:number}).n;const response=await from('198.51.100.7',SECRET,{},reviewer.user.username);expect(response.status).toBe(200);expect(known()).toBe(1);cookie(response.headers.get('Set-Cookie')!.match(/mwtsi-session=([^;]+)/)![1]);expect((await password(req('/api/auth/password',{currentPassword:SECRET,password:SECRET+'-changed'}))).status).toBe(200);expect(known()).toBe(0);expect(existsSync(bootstrapSecretPath()!)).toBe(true);});
