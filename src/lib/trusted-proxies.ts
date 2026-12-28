import {BlockList,isIP} from 'node:net';

export class ProxyConfigError extends Error {name='ProxyConfigError';}
type Family='ipv4'|'ipv6';
export interface ProxyConfig {trust:boolean;proxies:Record<Family,BlockList>|null;}
type ProxyEnv=Record<string,string|undefined>;

const family=(address:string):Family=>isIP(address)===4?'ipv4':'ipv6';

// Canonical form so differently spelled IPv6 addresses (and IPv4-mapped IPv6) compare equal.
export function canonicalAddress(value:string|null|undefined){
 const address=value?.trim().toLowerCase(),kind=address?isIP(address):0;
 if(!address||!kind)return null;
 if(kind===4)return address;
 const canonical=new URL(`http://[${address.split('%')[0]}]`).hostname.slice(1,-1),mapped=/^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(canonical);
 if(!mapped)return canonical;
 const hi=parseInt(mapped[1],16),lo=parseInt(mapped[2],16);
 return [hi>>8,hi&255,lo>>8,lo&255].join('.');
}

function addProxy(proxies:Record<Family,BlockList>,entry:string,warn:(message:string)=>void){
 const invalid=(why='is not a valid IP address or CIDR range')=>new ProxyConfigError(`ADDRESS_TRUSTED_PROXIES entry ${JSON.stringify(entry)} ${why}.`);
 if(!entry)throw invalid('is empty (remove the extra comma)');
 const [host,prefix,...rest]=entry.split('/'),address=canonicalAddress(host);
 if(rest.length||host.includes('%')||!address)throw invalid();
 if(prefix===undefined)return proxies[family(address)].addAddress(address,family(address));
 const written=isIP(host.trim().toLowerCase())===4?32:128,max=family(address)==='ipv4'?32:128;
 let bits=/^\d{1,3}$/.test(prefix)?Number(prefix):NaN;
 if(!(bits<=written))throw invalid(`has an invalid prefix length (expected 0-${written})`);
 if(written!==max){if(bits<96)throw invalid('maps IPv4 addresses with a prefix shorter than /96');bits-=96;}
 if(bits===0)warn(`[auth] ADDRESS_TRUSTED_PROXIES entry "${entry}" trusts every ${max===32?'IPv4':'IPv6'} peer to supply X-Forwarded-For.`);
 // Separate lists per family: a BlockList IPv6 range such as ::/0 would otherwise also match IPv4 peers.
 proxies[family(address)].addSubnet(address,bits,family(address));
}

// Throws ProxyConfigError naming the bad value; callers must refuse to start (or serve) on error.
export function parseProxyConfig(env:ProxyEnv=process.env,warn:(message:string)=>void=message=>console.warn(message)):ProxyConfig{
 const flag=(env.ADDRESS_TRUST_PROXY??'').trim().toLowerCase();
 if(flag!==''&&flag!=='true'&&flag!=='false')throw new ProxyConfigError(`ADDRESS_TRUST_PROXY must be "true" or "false"; got ${JSON.stringify(env.ADDRESS_TRUST_PROXY)}.`);
 const list=(env.ADDRESS_TRUSTED_PROXIES??'').trim(),entries=list?list.split(',').map(entry=>entry.trim()):[],proxies={ipv4:new BlockList(),ipv6:new BlockList()},trust=flag==='true';
 for(const entry of entries)addProxy(proxies,entry,warn);
 if(trust&&!entries.length)throw new ProxyConfigError('ADDRESS_TRUST_PROXY=true requires ADDRESS_TRUSTED_PROXIES to list at least one proxy IP address or CIDR range.');
 if(!trust&&entries.length)warn('[auth] ADDRESS_TRUSTED_PROXIES is set but ADDRESS_TRUST_PROXY is not "true"; X-Forwarded-For is ignored and the connection address is used.');
 return {trust,proxies:trust?proxies:null};
}

export const isTrustedProxy=(config:ProxyConfig,address:string)=>config.proxies?.[family(address)].check(address,family(address))??false;

const CACHE=Symbol.for('mwtsi.proxy-config');
// One validated configuration per process, shared by the instrumentation hook and route bundles, so the warning is logged once.
export function proxyConfig(env:ProxyEnv=process.env){
 const key=`${env.ADDRESS_TRUST_PROXY??''}\n${env.ADDRESS_TRUSTED_PROXIES??''}`,scope=globalThis as Record<symbol,{key:string;config:ProxyConfig}|undefined>,cached=scope[CACHE];
 if(cached?.key===key)return cached.config;
 const config=parseProxyConfig(env);
 scope[CACHE]={key,config};
 return config;
}

// For the instrumentation hook: Next logs a failed register() but keeps running and answers every request with 500, so exit instead.
export function validateProxyConfigOrExit(){
 try{proxyConfig();}
 catch(error){
  if(!(error instanceof ProxyConfigError))throw error;
  console.error(`MWTSI startup: ${error.message}`);
  process.exit(1);
 }
}
