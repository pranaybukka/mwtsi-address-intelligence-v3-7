// Local operator CLI: creates or resets an Admin with a new one-time password (changed at first sign-in).
async function main(){
 const {loadEnvConfig}=await import('@next/env');loadEnvConfig(process.cwd(),process.env.NODE_ENV==='development',{info(){},error(){}});
 const {resetAdminBootstrap}=await import('../src/lib/auth');
 const {username,password,expiresAt}=resetAdminBootstrap(process.argv[2]||'admin');
 console.log(`Admin "${username}" one-time password: ${password}\nIt expires at ${new Date(expiresAt).toISOString()}. Sign in and change it before then. Existing sessions for this account were revoked.`);
}
main().catch(error=>{console.error(error instanceof Error?error.message:error);process.exit(1);});
