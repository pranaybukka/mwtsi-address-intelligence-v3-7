import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {existsSync,readFileSync} from 'node:fs';
import {scryptSync} from 'node:crypto';
import {db} from '../src/db/connection';
import {initializeAuth,login,bootstrapSecretPath,bootstrapPasswordTtlMs,resetAdminBootstrap,changePassword} from '../src/lib/auth';
import {POST as signIn} from '../src/app/api/auth/login/route';
const HOUR=60*60*1000,EXPIRED=/one-time password has expired/;
const fileText=()=>readFileSync(bootstrapSecretPath()!,'utf8');
const filePassword=()=>/^password: (.+)$/m.exec(fileText())![1];
const adminId=()=>(db().prepare("SELECT id FROM auth_users WHERE username='admin'").get() as {id:string}).id;
const expiry=(id=adminId())=>(db().prepare('SELECT expires_at FROM auth_one_time_passwords WHERE user_id=?').get(id) as {expires_at:number}|undefined)?.expires_at;
const at=(time:number)=>vi.setSystemTime(time);
const req=(body:unknown)=>new Request('http://localhost/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)});
beforeEach(()=>{vi.useFakeTimers({toFake:['Date']});initializeAuth();db().prepare('DELETE FROM auth_login_attempts').run();});
afterEach(()=>{vi.useRealTimers();delete process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS;});

it('stores a 24-hour expiry with the first-install one-time password and accepts it until then',async()=>{
 const expires=expiry()!;expect(expires-Date.now()).toBeGreaterThan(23.9*HOUR);expect(expires-Date.now()).toBeLessThanOrEqual(24*HOUR);
 expect(fileText()).toContain('expires: '+new Date(expires).toISOString());
 at(expires-1);expect((await login('admin',filePassword())).user.username).toBe('admin');
});

it('rejects the correct one-time password after expiry, removes the bootstrap file and blocks the password change',async()=>{
 const password=filePassword(),expires=expiry()!;const {user}=await login('admin',password);
 at(expires);await expect(login('admin','wrong-password-123')).rejects.toThrow('Invalid username or password');expect(existsSync(bootstrapSecretPath()!)).toBe(true);
 const response=await signIn(req({username:'admin',password}));expect(response.status).toBe(401);expect((await response.json()).error).toMatch(EXPIRED);
 expect(existsSync(bootstrapSecretPath()!)).toBe(false);await expect(login('admin',password)).rejects.toThrow(EXPIRED);
 await expect(changePassword(user,password,'Expired-bootstrap-2026')).rejects.toThrow(EXPIRED);
 expect(db().prepare("SELECT count(*) n FROM auth_audit WHERE action='ONE_TIME_PASSWORD_EXPIRED' AND target_id=?").get(user.id)).toMatchObject({n:3});
});

it('lets create-admin recover after expiry with a fresh one-time password and a new expiry',async()=>{
 const old=expiry()!;at(old+5*HOUR);const reset=resetAdminBootstrap('admin');
 expect(reset.expiresAt).toBe(Date.now()+24*HOUR);expect(expiry()).toBe(reset.expiresAt);
 await expect(login('admin',reset.password)).resolves.toMatchObject({user:{mustChangePassword:true}});
 at(reset.expiresAt);await expect(login('admin',reset.password)).rejects.toThrow(EXPIRED);
 const again=resetAdminBootstrap('admin');expect(again.expiresAt).toBeGreaterThan(reset.expiresAt);await expect(login('admin',again.password)).resolves.toBeTruthy();
});

it('honours a custom MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS',async()=>{
 process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS='2';const reset=resetAdminBootstrap('admin');expect(reset.expiresAt-Date.now()).toBe(2*HOUR);
 at(reset.expiresAt-1);await expect(login('admin',reset.password)).resolves.toBeTruthy();
 at(reset.expiresAt);await expect(login('admin',reset.password)).rejects.toThrow(EXPIRED);
 process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS='0.5';expect(bootstrapPasswordTtlMs()).toBe(HOUR/2);
 for(const value of ['.5','0.50','0.5','1.']){process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS=value;expect(bootstrapPasswordTtlMs(),value).toBe(value==='1.'?HOUR:HOUR/2);}
 process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS='720';expect(bootstrapPasswordTtlMs()).toBe(720*HOUR);
});

it('falls back to 24 hours with a warning for invalid TTL values',()=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 for(const value of ['0','-1','abc','1e3','721','Infinity','NaN','12h','0x10','.','0.0']){process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS=value;expect(bootstrapPasswordTtlMs(),value).toBe(24*HOUR);}
 expect(warn).toHaveBeenCalledTimes(11);warn.mockClear();
 for(const value of ['',' ']){process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS=value;expect(bootstrapPasswordTtlMs()).toBe(24*HOUR);}
 expect(warn).not.toHaveBeenCalled();warn.mockRestore();
});

it('gives the one-time password that replaces a legacy 123456 default its own expiry',async()=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 process.env.MWTSI_BOOTSTRAP_PASSWORD_TTL_HOURS='3';const salt='00'.repeat(16),legacy='scrypt$'+salt+'$'+scryptSync('123456',salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
 db().prepare('UPDATE auth_users SET password_hash=?,must_change=1 WHERE id=?').run(legacy,adminId());db().prepare("DELETE FROM metadata WHERE key='auth-default-password-retired'").run();
 initializeAuth();warn.mockRestore();const rotated=filePassword(),expires=expiry()!;expect(expires-Date.now()).toBe(3*HOUR);
 await expect(login('admin','123456')).rejects.toThrow('Invalid username');at(expires-1);await expect(login('admin',rotated)).resolves.toBeTruthy();
 at(expires);await expect(login('admin',rotated)).rejects.toThrow(EXPIRED);expect(existsSync(bootstrapSecretPath()!)).toBe(false);
});

it('stops applying the expiry once the one-time password is changed',async()=>{
 const reset=resetAdminBootstrap('admin');const {user}=await login('admin',reset.password);await changePassword(user,reset.password,'Changed-before-expiry-2026');
 at(reset.expiresAt+HOUR);await expect(login('admin','Changed-before-expiry-2026')).resolves.toMatchObject({user:{mustChangePassword:false}});
});

it('rechecks expiry after hashing so a one-time password that expires mid-change cannot set a permanent password',async()=>{
 const reset=resetAdminBootstrap('admin');const {user}=await login('admin',reset.password);at(reset.expiresAt-1);
 setTimeout(()=>at(reset.expiresAt),0);await expect(changePassword(user,reset.password,'Raced-past-expiry-2026')).rejects.toThrow(EXPIRED);
 expect(db().prepare('SELECT must_change FROM auth_users WHERE id=?').get(user.id)).toMatchObject({must_change:1});
});
