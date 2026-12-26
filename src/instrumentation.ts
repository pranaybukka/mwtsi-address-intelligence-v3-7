// Next calls register() once before a server (next start, standalone server.js, custom server, next dev) handles requests.
export async function register(){
 if(process.env.NEXT_RUNTIME!=='nodejs')return;
 const {validateProxyConfigOrExit}=await import('./lib/trusted-proxies');
 validateProxyConfigOrExit();
}
