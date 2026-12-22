import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import {existsSync,mkdtempSync,readFileSync,statSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {scryptSync} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {db} from '../src/db/connection';
import {writeOwnerOnlyFile,OwnerOnlyFileError} from '../src/lib/owner-only-file';
import {initializeAuth,bootstrapSecretPath,resetAdminBootstrap,login} from '../src/lib/auth';
vi.mock('node:child_process',()=>({execFileSync:vi.fn()}));
// Windows is simulated: process.platform and the whoami/icacls processes are mocked. Nothing here ran on real Windows.
const exec=vi.mocked(execFileSync),realPlatform=process.platform,SID='S-1-5-21-1111-2222-3333-1001',SECRET='username: admin\npassword: Secret-value-2026\n';
const SUMMARY='\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n';
let dir:string,file:string,contentsAtGrant:string[];
type Windows={whoami?:()=>string;grant?:()=>string;aces?:(file:string)=>string[]};
function windows({whoami=()=>`"desktop\\bob","${SID}"\r\n`,grant=()=>'processed file'+SUMMARY,aces=()=>['DESKTOP\\bob:(F)']}:Windows={}){
 Object.defineProperty(process,'platform',{value:'win32'});vi.stubEnv('SystemRoot','D:\\Win');
 exec.mockImplementation(((executable:string,args:string[],options:{cwd?:string})=>{
  const command=({'D:\\Win\\System32\\whoami.exe':'whoami','D:\\Win\\System32\\icacls.exe':'icacls'} as Record<string,string>)[executable];
  const target=(name:string)=>{expect(options.cwd).toBeTruthy();expect(name).toBe(path.basename(name));return path.join(options.cwd!,name);};
  if(command==='whoami')return whoami();
  if(command==='icacls'&&args.includes('/inheritance:r')){contentsAtGrant.push(readFileSync(target(args[0]),'utf8'));return grant();}
  if(command==='icacls'&&args.length===1){target(args[0]);const [first='',...rest]=aces(args[0]);return [`${args[0]} ${first}`,...rest.map(ace=>' '.repeat(args[0].length+1)+ace)].join('\r\n')+'\r\n'+SUMMARY;}
  throw new Error('unexpected command '+executable);
 }) as never);
}
const commands=()=>exec.mock.calls.map(([command,args])=>[command,...(args as string[])]);
beforeEach(()=>{dir=mkdtempSync(path.join(tmpdir(),'mwtsi-owner-only-データ-'));file=path.join(dir,'admin-bootstrap-password.txt');contentsAtGrant=[];exec.mockReset();});
afterEach(()=>{Object.defineProperty(process,'platform',{value:realPlatform});vi.restoreAllMocks();vi.unstubAllEnvs();});

it('on Windows creates the file empty, removes inheritance and grants only the current user SID full control before writing the secret',()=>{
 windows();writeOwnerOnlyFile(file,SECRET);
 const name=path.basename(file),whoami='D:\\Win\\System32\\whoami.exe',icacls='D:\\Win\\System32\\icacls.exe';
 expect(commands()).toEqual([[whoami,'/user','/fo','csv','/nh'],[icacls,name,'/inheritance:r','/grant:r',`*${SID}:F`],[icacls,name]]);
 expect(contentsAtGrant).toEqual(['']);expect(readFileSync(file,'utf8')).toBe(SECRET);
 for(const [command,,options] of exec.mock.calls)expect(options).toMatchObject(String(command).endsWith('icacls.exe')?{windowsHide:true,cwd:dir}:{windowsHide:true});
});
it('accepts an ACL that icacls reports by SID and replaces an older file instead of reusing its ACL',()=>{
 writeFileSync(file,'username: admin\npassword: Older-secret-value\n');windows({aces:()=>[`*${SID}:(F)`]});writeOwnerOnlyFile(file,SECRET);
 expect(contentsAtGrant).toEqual(['']);expect(readFileSync(file,'utf8')).toBe(SECRET);
});
it.each<[string,Windows]>([
 ['icacls cannot set the ACL',{grant:()=>{throw new Error('Access is denied.');}}],
 ['an inherited ACE remains',{aces:()=>['DESKTOP\\bob:(F)','BUILTIN\\Users:(I)(RX)']}],
 ['another account is granted access',{aces:()=>['DESKTOP\\bob:(F)','BUILTIN\\Administrators:(F)']}],
 ['the current user lacks full control',{aces:()=>['DESKTOP\\bob:(M)']}],
 ['a different account owns the only ACE',{aces:()=>['DESKTOP\\alice:(F)']}],
 ['the ACL cannot be read',{aces:()=>[]}],
 ['whoami reports no SID',{whoami:()=>'"desktop\\bob"\r\n'}],
])('fails securely when %s: the file is deleted and the secret is never written',(_case,setup)=>{
 windows(setup);
 expect(()=>writeOwnerOnlyFile(file,SECRET)).toThrow(OwnerOnlyFileError);
 expect(()=>writeOwnerOnlyFile(file,SECRET)).toThrow(/Could not restrict .* to the current Windows user.*not written.*npm run create-admin.*folder only the service account can read/);
 expect(existsSync(file)).toBe(false);expect(contentsAtGrant.every(text=>text==='')).toBe(true);
});
it.each(['linux','darwin'])('on %s keeps the 0600 mode and runs no Windows commands',platform=>{
 Object.defineProperty(process,'platform',{value:platform});writeOwnerOnlyFile(file,SECRET);
 expect(exec).not.toHaveBeenCalled();expect(readFileSync(file,'utf8')).toBe(SECRET);expect(statSync(file).mode&0o777).toBe(0o600);
});

function freshInstall(){for(const table of ['auth_sessions','auth_login_attempts','auth_users'])db().prepare(`DELETE FROM ${table}`).run();db().prepare("DELETE FROM metadata WHERE key IN ('auth-initialized','auth-default-password-retired')").run();}
it('on Windows, a bootstrap file that cannot be protected aborts first-Admin creation, and create-admin still recovers',async()=>{
 freshInstall();windows({grant:()=>{throw new Error('Access is denied.');}});vi.spyOn(console,'error').mockImplementation(()=>{});vi.spyOn(console,'warn').mockImplementation(()=>{});
 expect(()=>initializeAuth()).toThrow(OwnerOnlyFileError);
 expect(existsSync(bootstrapSecretPath()!)).toBe(false);expect(db().prepare('SELECT count(*) n FROM auth_users').get()).toMatchObject({n:0});
 expect(console.error).toHaveBeenCalledWith('[auth]',expect.stringMatching(/npm run create-admin/));
 const reset=resetAdminBootstrap('admin');expect(existsSync(bootstrapSecretPath()!)).toBe(false);
 expect((await login('admin',reset.password)).user).toMatchObject({username:'admin',mustChangePassword:true});
});
it.each(['linux','win32'])('on %s, create-admin for another account still publishes the bootstrap file for a new install and a legacy 123456 Admin',async platform=>{
 if(platform==='win32')windows();vi.spyOn(console,'warn').mockImplementation(()=>{});
 freshInstall();resetAdminBootstrap('ops');let password=/^password: (.+)$/m.exec(readFileSync(bootstrapSecretPath()!,'utf8'))![1];
 expect((await login('admin',password)).user.username).toBe('admin');
 const salt='00'.repeat(16),legacy='scrypt$'+salt+'$'+scryptSync('123456',salt,64,{N:32768,r:8,p:1,maxmem:64*1024*1024}).toString('hex');
 db().prepare("UPDATE auth_users SET password_hash=?,must_change=1 WHERE username='admin'").run(legacy);db().prepare("DELETE FROM metadata WHERE key='auth-default-password-retired'").run();
 resetAdminBootstrap('ops');password=/^password: (.+)$/m.exec(readFileSync(bootstrapSecretPath()!,'utf8'))![1];
 expect((await login('admin',password)).user).toMatchObject({username:'admin',mustChangePassword:true});
});
it('on Windows, the first-install bootstrap file is written after its ACL is verified',async()=>{
 freshInstall();windows();vi.spyOn(console,'warn').mockImplementation(()=>{});initializeAuth();
 expect(contentsAtGrant).toEqual(['']);const password=/^password: (.+)$/m.exec(readFileSync(bootstrapSecretPath()!,'utf8'))![1];
 expect((await login('admin',password)).user.username).toBe('admin');
});
