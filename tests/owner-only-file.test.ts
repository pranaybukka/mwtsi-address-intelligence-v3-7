import {afterEach,beforeEach,expect,it,vi} from 'vitest';
import fs,{existsSync,mkdtempSync,readdirSync,readFileSync,statSync,writeFileSync} from 'node:fs';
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
const SUMMARY='\r\nSuccessfully processed 1 files; Failed processing 0 files\r\n',WHOAMI='D:\\Win\\System32\\whoami.exe',ICACLS='D:\\Win\\System32\\icacls.exe';
// staging = the new temp folder, staged = the file inside it, final = the target path after the rename.
type Kind='staging'|'staged'|'final';type Event={op:'grant'|'verify';kind:Kind;state:string};
let dir:string,file:string,log:Event[];
type Windows={whoami?:()=>string;grant?:(kind:Kind,target:string)=>void;aces?:(kind:Kind)=>string[]|undefined};
const defaultAces=(kind:Kind)=>kind==='staging'?['DESKTOP\\bob:(OI)(CI)(F)']:['DESKTOP\\bob:(F)'];
function windows({whoami=()=>`"desktop\\bob","${SID}"\r\n`,grant=()=>{},aces=()=>undefined}:Windows={}){
 Object.defineProperty(process,'platform',{value:'win32'});vi.stubEnv('SystemRoot','D:\\Win');
 exec.mockImplementation(((executable:string,args:string[],options:{cwd?:string})=>{
  if(executable===WHOAMI)return whoami();
  if(executable!==ICACLS)throw new Error('unexpected command '+executable);
  expect(args[0]).toBe(path.basename(args[0]));expect(options.cwd).toBeTruthy();
  const target=path.join(options.cwd!,args[0]),folder=statSync(target).isDirectory(),kind:Kind=folder?'staging':path.dirname(target)===dir?'final':'staged';
  const state=()=>folder?'folder:'+readdirSync(target).join(','):'file:'+readFileSync(target,'utf8');
  if(args.includes('/inheritance:r')){log.push({op:'grant',kind,state:state()});grant(kind,target);return 'processed file'+SUMMARY;}
  log.push({op:'verify',kind,state:state()});
  const [first='',...rest]=aces(kind)??defaultAces(kind);
  return [`${args[0]} ${first}`,...rest.map(ace=>' '.repeat(args[0].length+1)+ace)].join('\r\n')+'\r\n'+SUMMARY;
 }) as never);
}
const commands=()=>exec.mock.calls.map(([command,args,options])=>[command,...(args as string[]),(options as {cwd?:string}).cwd]);
const denied=()=>{throw new Error('Access is denied.');};
beforeEach(()=>{dir=mkdtempSync(path.join(tmpdir(),'mwtsi-owner-only-データ-'));file=path.join(dir,'admin-bootstrap-password.txt');log=[];exec.mockReset();});
afterEach(()=>{Object.defineProperty(process,'platform',{value:realPlatform});vi.restoreAllMocks();vi.unstubAllEnvs();});

it('on Windows locks and verifies a new staging folder, then the empty file in it, before writing the secret, renames it into place and verifies it again',()=>{
 windows();writeOwnerOnlyFile(file,SECRET);
 const name=path.basename(file),[,[,stagingName]]=commands() as string[][],staging=path.join(dir,stagingName);
 expect(stagingName).toMatch(/^\.admin-bootstrap-password\.txt\.\w{6}$/);
 expect(commands()).toEqual([
  [WHOAMI,'/user','/fo','csv','/nh',undefined],
  [ICACLS,stagingName,'/inheritance:r','/grant:r',`*${SID}:(OI)(CI)F`,dir],[ICACLS,stagingName,dir],
  [ICACLS,name,'/inheritance:r','/grant:r',`*${SID}:F`,staging],[ICACLS,name,staging],
  [ICACLS,name,dir],
 ]);
 expect(log).toEqual([
  {op:'grant',kind:'staging',state:'folder:'},{op:'verify',kind:'staging',state:'folder:'},
  {op:'grant',kind:'staged',state:'file:'},{op:'verify',kind:'staged',state:'file:'},
  {op:'verify',kind:'final',state:'file:'+SECRET},
 ]);
 expect(readFileSync(file,'utf8')).toBe(SECRET);expect(readdirSync(dir)).toEqual([name]);
 for(const [,,options] of exec.mock.calls)expect(options).toMatchObject({windowsHide:true});
});
it('accepts ACLs that icacls reports by SID and replaces an older file instead of reusing its ACL',()=>{
 writeFileSync(file,'username: admin\npassword: Older-secret-value\n');
 windows({aces:kind=>kind==='staging'?[`*${SID}:(OI)(CI)(F)`]:[`*${SID}:(F)`]});writeOwnerOnlyFile(file,SECRET);
 expect(log.filter(event=>event.kind!=='final').map(event=>event.state)).toEqual(['folder:','folder:','file:','file:']);
 expect(readFileSync(file,'utf8')).toBe(SECRET);expect(readdirSync(dir)).toEqual([path.basename(file)]);
});
it.each<[string,Windows]>([
 ['whoami reports no SID',{whoami:()=>'"desktop\\bob"\r\n'}],
 ['icacls cannot set the staging folder ACL',{grant:kind=>{if(kind==='staging')denied();}}],
 ['the staging folder keeps an inherited ACE',{aces:kind=>kind==='staging'?['DESKTOP\\bob:(OI)(CI)(F)','BUILTIN\\Users:(I)(OI)(CI)(RX)']:undefined}],
 ['the staging folder grants another account',{aces:kind=>kind==='staging'?['DESKTOP\\bob:(OI)(CI)(F)','BUILTIN\\Administrators:(OI)(CI)(F)']:undefined}],
 ['the staging folder ACE is not inherited by new files',{aces:kind=>kind==='staging'?['DESKTOP\\bob:(F)']:undefined}],
 ['the staging folder ACL cannot be read',{aces:kind=>kind==='staging'?[]:undefined}],
 ['a file appears in the staging folder before it is locked',{grant:(kind,target)=>{if(kind==='staging')writeFileSync(path.join(target,'planted'),'');}}],
 ['icacls cannot set the file ACL',{grant:kind=>{if(kind==='staged')denied();}}],
 ['the file keeps an inherited ACE',{aces:kind=>kind==='staged'?['DESKTOP\\bob:(F)','BUILTIN\\Users:(I)(RX)']:undefined}],
 ['the file grants another account',{aces:kind=>kind==='staged'?['DESKTOP\\bob:(F)','BUILTIN\\Administrators:(F)']:undefined}],
 ['the current user lacks full control of the file',{aces:kind=>kind==='staged'?['DESKTOP\\bob:(M)']:undefined}],
 ['a different account owns the only file ACE',{aces:kind=>kind==='staged'?['DESKTOP\\alice:(F)']:undefined}],
])('fails securely before writing when %s: no secret is written and nothing is left behind',(_case,setup)=>{
 windows(setup);
 expect(()=>writeOwnerOnlyFile(file,SECRET)).toThrow(/Could not restrict .* to the current Windows user.*not written.*npm run create-admin.*folder only the service account can read/);
 expect(log.some(event=>event.state.includes('Secret-value'))).toBe(false);expect(readdirSync(dir)).toEqual([]);
});
it.each<[string,()=>void]>([
 ['the rename fails',()=>{vi.spyOn(fs,'renameSync').mockImplementation(()=>{throw new Error('EXDEV: cross-device link not permitted');});}],
 ['the renamed file shows an inherited ACE',()=>windows({aces:kind=>kind==='final'?['DESKTOP\\bob:(F)','BUILTIN\\Users:(I)(RX)']:undefined})],
 ['the renamed file grants another account',()=>windows({aces:kind=>kind==='final'?['DESKTOP\\bob:(F)','Everyone:(R)']:undefined})],
 ['the renamed file content differs',()=>{const read=fs.readFileSync;vi.spyOn(fs,'readFileSync').mockImplementation(((target:string,...rest:[])=>target===file?'tampered':read(target,...rest)) as never);}],
])('fails securely after writing when %s: the file and staging folder are deleted',(_case,setup)=>{
 windows();setup();
 expect(()=>writeOwnerOnlyFile(file,SECRET)).toThrow(OwnerOnlyFileError);
 expect(log.slice(0,4).every(event=>!event.state.includes('Secret-value'))).toBe(true);expect(readdirSync(dir)).toEqual([]);
});
it('keeps the published file when the staging folder cannot be removed',()=>{
 windows();const remove=fs.rmSync;vi.spyOn(console,'warn').mockImplementation(()=>{});
 vi.spyOn(fs,'rmSync').mockImplementation(((target:string,options?:{recursive?:boolean})=>{if(options?.recursive)throw new Error('EBUSY: resource busy');return remove(target,options);}) as never);
 writeOwnerOnlyFile(file,SECRET);
 expect(readFileSync(file,'utf8')).toBe(SECRET);expect(console.warn).toHaveBeenCalledWith(expect.stringMatching(/Could not remove .*EBUSY/));
});
it.each(['linux','darwin'])('on %s keeps the 0600 mode and runs no Windows commands',platform=>{
 Object.defineProperty(process,'platform',{value:platform});writeOwnerOnlyFile(file,SECRET);
 expect(exec).not.toHaveBeenCalled();expect(readFileSync(file,'utf8')).toBe(SECRET);expect(statSync(file).mode&0o777).toBe(0o600);
});

function freshInstall(){for(const table of ['auth_sessions','auth_login_attempts','auth_users'])db().prepare(`DELETE FROM ${table}`).run();db().prepare("DELETE FROM metadata WHERE key IN ('auth-initialized','auth-default-password-retired')").run();}
it('on Windows, a bootstrap file that cannot be protected aborts first-Admin creation, and create-admin still recovers',async()=>{
 freshInstall();windows({grant:denied});vi.spyOn(console,'error').mockImplementation(()=>{});vi.spyOn(console,'warn').mockImplementation(()=>{});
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
it.each(['linux','win32'])('on %s, create-admin for admin on a new install leaves no stale bootstrap file, and the printed password signs in',async platform=>{
 if(platform==='win32')windows();vi.spyOn(console,'warn').mockImplementation(()=>{});
 freshInstall();const reset=resetAdminBootstrap();
 expect(existsSync(bootstrapSecretPath()!)).toBe(false);expect(readdirSync(path.dirname(bootstrapSecretPath()!)).filter(name=>name.startsWith('.admin-bootstrap-password.txt.'))).toEqual([]);
 expect((await login('admin',reset.password)).user).toMatchObject({username:'admin',mustChangePassword:true});
});
it('on Windows, the first-install bootstrap file is written after its ACL is verified',async()=>{
 freshInstall();windows();vi.spyOn(console,'warn').mockImplementation(()=>{});initializeAuth();
 expect(log.map(event=>event.state)).toEqual(['folder:','folder:','file:','file:',expect.stringMatching(/^file:username: admin\npassword: /)]);const password=/^password: (.+)$/m.exec(readFileSync(bootstrapSecretPath()!,'utf8'))![1];
 expect((await login('admin',password)).user.username).toBe('admin');
});
