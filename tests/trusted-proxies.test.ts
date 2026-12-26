import {afterEach,describe,expect,it,vi} from 'vitest';
import {spawnSync} from 'node:child_process';
import {mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {pathToFileURL} from 'node:url';
import {clientAddress} from '../src/lib/auth';
import {POST as signIn} from '../src/app/api/auth/login/route';
import {isTrustedProxy,parseProxyConfig,proxyConfig,ProxyConfigError} from '../src/lib/trusted-proxies';
import {register} from '../src/instrumentation';
const PEER_HOOK=Symbol.for('mwtsi.peer-address-hook');
const scope=globalThis as Record<symbol,unknown>;
const address=(peer:string,forwarded?:string)=>clientAddress(new Request('http://localhost/api/auth/login',{headers:{'x-mwtsi-peer-address':peer,...(forwarded?{'X-Forwarded-For':forwarded}:{})}}));
const configure=(trust:string|undefined,proxies:string|undefined)=>{vi.stubEnv('ADDRESS_TRUST_PROXY',trust);vi.stubEnv('ADDRESS_TRUSTED_PROXIES',proxies);};
afterEach(()=>{delete scope[PEER_HOOK];vi.unstubAllEnvs();vi.restoreAllMocks();});

it.each([
 [{ADDRESS_TRUST_PROXY:'yes'},'ADDRESS_TRUST_PROXY must be "true" or "false"; got "yes".'],
 [{ADDRESS_TRUST_PROXY:'1',ADDRESS_TRUSTED_PROXIES:'10.0.0.1'},'got "1"'],
 [{ADDRESS_TRUST_PROXY:'true'},'ADDRESS_TRUST_PROXY=true requires ADDRESS_TRUSTED_PROXIES'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'  '},'ADDRESS_TRUST_PROXY=true requires ADDRESS_TRUSTED_PROXIES'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.1,garbage'},'entry "garbage" is not a valid IP address or CIDR range'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.300'},'entry "10.0.0.300" is not a valid'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.1,'},'entry "" is empty'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.0/33'},'entry "10.0.0.0/33" has an invalid prefix length (expected 0-32)'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'2001:db8::/129'},'entry "2001:db8::/129" has an invalid prefix length (expected 0-128)'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.0/abc'},'entry "10.0.0.0/abc" has an invalid prefix length'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.0/8/8'},'entry "10.0.0.0/8/8" is not a valid'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'fe80::1%eth0'},'entry "fe80::1%eth0" is not a valid'],
 [{ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'::ffff:10.0.0.0/80'},'entry "::ffff:10.0.0.0/80" maps IPv4 addresses with a prefix shorter than /96'],
 [{ADDRESS_TRUSTED_PROXIES:'garbage'},'entry "garbage" is not a valid'],
])('rejects invalid proxy configuration %o',(env,message)=>{
 expect(()=>parseProxyConfig(env,()=>{})).toThrow(ProxyConfigError);
 expect(()=>parseProxyConfig(env,()=>{})).toThrow(message);
});

it('accepts IPv4 and IPv6 addresses and CIDR ranges, including IPv4-mapped IPv6',()=>{
 const config=parseProxyConfig({ADDRESS_TRUST_PROXY:' TRUE ',ADDRESS_TRUSTED_PROXIES:' 10.0.0.0/8 , 2001:DB8::/32,192.0.2.7,::ffff:172.16.0.0/108,2001:db9:0::1'},()=>{});
 expect(config.trust).toBe(true);
 for(const peer of ['10.1.2.3','2001:db8:ffff::1','192.0.2.7','172.16.5.5','172.31.255.255','2001:db9::1'])expect(isTrustedProxy(config,peer)).toBe(true);
 for(const peer of ['11.0.0.1','2001:db9::2','192.0.2.8','172.32.0.1','127.0.0.1'])expect(isTrustedProxy(config,peer)).toBe(false);
});

it('keeps the secure defaults and warns when proxies are listed without trust',()=>{
 const warn=vi.fn();
 expect(parseProxyConfig({},warn)).toEqual({trust:false,proxies:null});
 expect(parseProxyConfig({ADDRESS_TRUST_PROXY:'false'},warn)).toEqual({trust:false,proxies:null});
 expect(warn).not.toHaveBeenCalled();
 expect(parseProxyConfig({ADDRESS_TRUST_PROXY:'false',ADDRESS_TRUSTED_PROXIES:'10.0.0.0/8'},warn)).toEqual({trust:false,proxies:null});
 expect(warn).toHaveBeenCalledWith(expect.stringContaining('ADDRESS_TRUSTED_PROXIES is set but ADDRESS_TRUST_PROXY is not "true"; X-Forwarded-For is ignored'));
 parseProxyConfig({ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'0.0.0.0/0'},warn);
 expect(warn).toHaveBeenLastCalledWith(expect.stringContaining('"0.0.0.0/0" trusts every IPv4 peer'));
});

it('reads X-Forwarded-For only from peers inside a trusted CIDR range',()=>{
 scope[PEER_HOOK]=true;
 expect(address('10.0.0.9','203.0.113.5')).toBe('10.0.0.9');
 configure('true','10.0.0.0/24,2001:db8:1::/48');
 expect(address('10.0.0.9','203.0.113.5')).toBe('203.0.113.5');
 expect(address('::ffff:10.0.0.9','203.0.113.5, 10.0.0.200')).toBe('203.0.113.5');
 expect(address('2001:db8:1:2::3','2001:DB8:2::7')).toBe('2001:db8:2::7');
 expect(address('10.0.1.9','203.0.113.5')).toBe('10.0.1.9');
 expect(address('2001:db8:2::1','203.0.113.5')).toBe('2001:db8:2::1');
 expect(address('10.0.0.9','10.0.0.1, 10.0.0.2')).toBeNull();
});

it('warns once per configuration and fails closed on an invalid configuration at first use',async()=>{
 const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
 scope[PEER_HOOK]=true;configure('false','10.9.9.0/24');
 expect(address('10.9.9.1','203.0.113.5')).toBe('10.9.9.1');
 expect(address('10.9.9.1','203.0.113.5')).toBe('10.9.9.1');
 expect(warn).toHaveBeenCalledTimes(1);
 configure('true','not-a-proxy');
 const response=await signIn(new Request('http://localhost/api/auth/login',{method:'POST',headers:{'Content-Type':'application/json','x-mwtsi-peer-address':'10.9.9.1'},body:JSON.stringify({username:'admin',password:'x'})}));
 expect(response.status).toBe(500);
});

it('refuses to start the server with an invalid proxy configuration',()=>{
 const run=spawnSync(process.execPath,['--import','tsx','scripts/serve.ts','start'],{env:{...process.env,ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'10.0.0.0/40'},encoding:'utf8',timeout:60000});
 expect(run.status).toBe(1);
 expect(run.stderr).toContain('ADDRESS_TRUSTED_PROXIES entry "10.0.0.0/40" has an invalid prefix length (expected 0-32).');
},70000);

it('keeps IPv6 ranges from trusting IPv4 peers',()=>{
 const config=parseProxyConfig({ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:'::/0'},()=>{});
 expect(isTrustedProxy(config,'2001:db8::1')).toBe(true);
 for(const peer of ['1.2.3.4','10.0.0.1'])expect(isTrustedProxy(config,peer)).toBe(false);
 scope[PEER_HOOK]=true;configure('true','::/0');vi.spyOn(console,'warn').mockImplementation(()=>{});
 expect(address('::ffff:198.51.100.4','203.0.113.5')).toBe('198.51.100.4');
});

it('validates proxy settings from .env files at startup',()=>{
 const dir=mkdtempSync(path.join(tmpdir(),'mwtsi-proxy-env-'));
 try{
  writeFileSync(path.join(dir,'.env.local'),'ADDRESS_TRUSTED_PROXIES=10.0.0.0/8,proxy.internal\n');
  const run=spawnSync(process.execPath,['--import',pathToFileURL(require.resolve('tsx')).href,path.resolve('scripts/serve.ts'),'start'],{cwd:dir,env:{...process.env,NODE_ENV:'production',ADDRESS_TRUST_PROXY:'true',ADDRESS_TRUSTED_PROXIES:undefined},encoding:'utf8',timeout:60000});
  expect(run.status).toBe(1);
  expect(run.stderr).toContain('ADDRESS_TRUSTED_PROXIES entry "proxy.internal" is not a valid IP address or CIDR range.');
 }finally{rmSync(dir,{recursive:true,force:true});}
},70000);

describe('instrumentation register()',()=>{
 it.each([
  ['yes',undefined,'ADDRESS_TRUST_PROXY must be "true" or "false"; got "yes".'],
  ['true','10.0.0.0/33','ADDRESS_TRUSTED_PROXIES entry "10.0.0.0/33" has an invalid prefix length (expected 0-32).'],
  ['true',undefined,'ADDRESS_TRUST_PROXY=true requires ADDRESS_TRUSTED_PROXIES'],
 ])('stops server startup for ADDRESS_TRUST_PROXY=%s ADDRESS_TRUSTED_PROXIES=%s',async(trust,proxies,message)=>{
  const exit=vi.spyOn(process,'exit').mockImplementation((()=>undefined) as never),error=vi.spyOn(console,'error').mockImplementation(()=>{});
  vi.stubEnv('NEXT_RUNTIME','nodejs');configure(trust,proxies);
  await register();
  expect(exit).toHaveBeenCalledWith(1);
  expect(error.mock.calls[0][0]).toContain(`MWTSI startup: ${message}`);
 });
 it('starts with the secure defaults and with a valid configuration',async()=>{
  const exit=vi.spyOn(process,'exit').mockImplementation((()=>undefined) as never);
  vi.stubEnv('NEXT_RUNTIME','nodejs');configure(undefined,undefined);
  await expect(register()).resolves.toBeUndefined();
  expect(proxyConfig()).toEqual({trust:false,proxies:null});
  scope[PEER_HOOK]=true;
  expect(address('10.0.0.1','203.0.113.5')).toBe('10.0.0.1');
  configure('true','10.0.0.0/24');
  await expect(register()).resolves.toBeUndefined();
  expect(address('10.0.0.1','203.0.113.5')).toBe('203.0.113.5');
  expect(exit).not.toHaveBeenCalled();
 });
 it('skips the edge runtime',async()=>{
  vi.stubEnv('NEXT_RUNTIME','edge');configure('yes',undefined);
  await expect(register()).resolves.toBeUndefined();
 });
 it('logs the trust-disabled warning once per process across the hook and sign-in',async()=>{
  const warn=vi.spyOn(console,'warn').mockImplementation(()=>{});
  vi.stubEnv('NEXT_RUNTIME','nodejs');configure('false','10.77.0.0/16');scope[PEER_HOOK]=true;
  await register();
  expect(address('10.77.0.1','203.0.113.5')).toBe('10.77.0.1');
  expect(warn).toHaveBeenCalledTimes(1);
  expect(warn.mock.calls[0][0]).toContain('ADDRESS_TRUSTED_PROXIES is set but ADDRESS_TRUST_PROXY is not "true"');
 });
});
