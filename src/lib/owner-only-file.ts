import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

export class OwnerOnlyFileError extends Error {}
// Absolute System32 paths: Windows searches the working directory before PATH, and icacls runs in the database folder.
const system32=(tool:string)=>path.win32.join(process.env.SystemRoot||process.env.windir||'C:\\Windows','System32',tool+'.exe');
const run=(tool:'whoami'|'icacls',args:string[],cwd?:string)=>execFileSync(system32(tool),args,{cwd,encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:15000});

// `whoami /user /fo csv /nh` prints "domain\name","S-1-5-...".
function currentWindowsAccount(){
 const match=/^"([^"]+)","(S-1-[0-9-]+)"/.exec(run('whoami',['/user','/fo','csv','/nh']).trim());
 if(!match)throw new Error('whoami /user did not report a SID');
 return {name:match[1].toLowerCase(),sid:match[2]};
}
// icacls lists one ACE per line ("<name> <ace>", then indented "<ace>") followed by a blank line and a localized summary.
// It runs in the parent folder with an ASCII name, so a folder name in a multibyte console code page can't shift the parsing.
function windowsAces(cwd:string,name:string){
 const [entries]=run('icacls',[name],cwd).replace(/\r/g,'').split(/\n\s*\n/);
 return entries.split('\n').map((line,index)=>(index===0?line.slice(name.length):line).trim()).filter(Boolean);
}
type Account={name:string;sid:string};
// The ACL must be exactly one explicit (non-inherited) ACE: full control for the current account.
function verifyOnlyCurrentUser(account:Account,cwd:string,name:string,rights:string){
 const aces=windowsAces(cwd,name),only=aces.length===1?/^(.+):(\(.+\))$/.exec(aces[0]):null,principal=only?.[1].toLowerCase();
 if(!principal||only![2]!==rights||(principal!==account.name&&principal!==`*${account.sid}`.toLowerCase()))throw new Error(`unexpected ACL on ${name}: ${aces.join(', ')||'none'}`);
}
function restrictToCurrentUser(account:Account,cwd:string,name:string,folder:boolean){
 run('icacls',[name,'/inheritance:r','/grant:r',`*${account.sid}:${folder?'(OI)(CI)F':'F'}`],cwd);
 verifyOnlyCurrentUser(account,cwd,name,folder?'(OI)(CI)(F)':'(F)');
}
// The secret is written only inside a staging folder whose ACL was set and verified before the file existed,
// so no handle opened through inherited permissions can reach it. A rename within the same folder keeps it
// on one volume, and the moved file keeps its explicit ACL, which is checked again at the final path.
function writeWindowsOwnerOnlyFile(file:string,contents:string){
 const dir=path.dirname(file),name=path.basename(file);let staging:string|undefined;
 fs.rmSync(file,{force:true});
 try{
  const account=currentWindowsAccount();
  staging=fs.mkdtempSync(path.join(dir,`.${name}.`));const stagingName=path.basename(staging);
  restrictToCurrentUser(account,dir,stagingName,true);
  if(fs.readdirSync(staging).length)throw new Error(`${stagingName} changed before its ACL was set`);
  const staged=path.join(staging,name);
  fs.closeSync(fs.openSync(staged,'wx'));
  restrictToCurrentUser(account,staging,name,false);
  fs.writeFileSync(staged,contents,{flag:'r+'});
  fs.renameSync(staged,file);
  verifyOnlyCurrentUser(account,dir,name,'(F)');
  if(fs.readFileSync(file,'utf8')!==contents)throw new Error(`${name} does not match what was written`);
 }catch(error){
  fs.rmSync(file,{force:true});
  throw new OwnerOnlyFileError(`Could not restrict ${file} to the current Windows user (${error instanceof Error?error.message:String(error)}). The one-time Admin password was not written. Run "npm run create-admin" from a local shell to get it on the console, and keep ADDRESS_DB_PATH in a folder only the service account can read.`);
 }finally{
  // Best effort: the folder is owner-only, and a cleanup error must not discard a password that was published.
  if(staging)try{fs.rmSync(staging,{recursive:true,force:true});}catch(error){console.warn(`[auth] Could not remove ${staging}: ${error instanceof Error?error.message:String(error)}`);}
 }
}

// Writes a secret readable only by the current OS account: mode 0600 on Linux/macOS, an explicit
// non-inherited ACL on Windows that is applied and verified before any secret byte is written.
export function writeOwnerOnlyFile(file:string,contents:string){
 if(process.platform!=='win32'){fs.writeFileSync(file,contents,{mode:0o600});fs.chmodSync(file,0o600);return;}
 writeWindowsOwnerOnlyFile(file,contents);
}
