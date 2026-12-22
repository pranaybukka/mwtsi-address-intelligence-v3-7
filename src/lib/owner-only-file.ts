import {execFileSync} from 'node:child_process';
import fs from 'node:fs';

export class OwnerOnlyFileError extends Error {}
const run=(command:string,args:string[])=>execFileSync(command,args,{encoding:'utf8',windowsHide:true,stdio:['ignore','pipe','pipe'],timeout:15000});

// `whoami /user /fo csv /nh` prints "domain\name","S-1-5-...".
function currentWindowsAccount(){
 const match=/^"([^"]+)","(S-1-[0-9-]+)"/.exec(run('whoami',['/user','/fo','csv','/nh']).trim());
 if(!match)throw new Error('whoami /user did not report a SID');
 return {name:match[1].toLowerCase(),sid:match[2]};
}
// icacls lists one ACE per line ("<path> <ace>", then indented "<ace>") followed by a blank line and a localized summary.
function windowsAces(file:string){
 const [entries]=run('icacls',[file]).replace(/\r/g,'').split(/\n\s*\n/);
 return entries.split('\n').map((line,index)=>(index===0?line.slice(file.length):line).trim()).filter(Boolean);
}
function restrictToCurrentWindowsUser(file:string){
 const account=currentWindowsAccount();
 run('icacls',[file,'/inheritance:r','/grant:r',`*${account.sid}:F`]);
 const aces=windowsAces(file),only=aces.length===1?/^(.+):\(F\)$/.exec(aces[0]):null,principal=only?.[1].toLowerCase();
 if(!principal||(principal!==account.name&&principal!==`*${account.sid}`.toLowerCase()))throw new Error(`unexpected ACL: ${aces.join(', ')||'none'}`);
}

// Writes a secret readable only by the current OS account: mode 0600 on Linux/macOS, an explicit
// non-inherited ACL on Windows that is applied and verified before any secret byte is written.
export function writeOwnerOnlyFile(file:string,contents:string){
 if(process.platform!=='win32'){fs.writeFileSync(file,contents,{mode:0o600});fs.chmodSync(file,0o600);return;}
 fs.rmSync(file,{force:true});fs.closeSync(fs.openSync(file,'wx'));
 try{restrictToCurrentWindowsUser(file);}catch(error){
  fs.rmSync(file,{force:true});
  throw new OwnerOnlyFileError(`Could not restrict ${file} to the current Windows user (${error instanceof Error?error.message:String(error)}). The one-time Admin password was not written. Run "npm run create-admin" from a local shell to get it on the console, and keep ADDRESS_DB_PATH in a folder only the service account can read.`);
 }
 const fd=fs.openSync(file,'r+');try{fs.writeSync(fd,contents);fs.ftruncateSync(fd,Buffer.byteLength(contents));}finally{fs.closeSync(fd);}
}
