// Windows-only helper for scripts/verify-windows-bootstrap-acl.ps1. It drives the real writeOwnerOnlyFile and login;
// the only hook is on fs.renameSync, to read the staging folder's ACL just before the file is moved out of it.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {randomBytes} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {writeOwnerOnlyFile} from '../src/lib/owner-only-file';

const [mode,...args]=process.argv.slice(2);
const report=(value:unknown)=>console.log('RESULT '+JSON.stringify(value));
const describeAcl=(target:string)=>JSON.parse(execFileSync(process.env.MWTSI_VERIFY_HOST!,['-NoProfile','-ExecutionPolicy','Bypass','-File',process.env.MWTSI_VERIFY_SCRIPT!,'-DescribeAcl',target],{encoding:'utf8'}));

async function main(){
 if(mode==='login'){
  const {login}=await import('../src/lib/auth'),[username,password]=args;
  try{const {user}=await login(username,password);report({ok:true,mustChangePassword:user.mustChangePassword});}
  catch(error){report({ok:false,error:error instanceof Error?error.message:String(error)});}
  return;
 }
 if(!['write','fail-rename','fail-tools'].includes(mode)||!args[0])throw new Error('usage: write|fail-rename|fail-tools <file> | login <username> <password>');
 const target=args[0],secret=`username: verify\npassword: ${randomBytes(18).toString('base64url')}\n`,rename=fs.renameSync;
 let staging:unknown=null,staged:unknown=null;
 (fs as {renameSync:typeof fs.renameSync}).renameSync=(from,to)=>{
  if(mode==='fail-rename')throw new Error('simulated rename failure');
  staging=describeAcl(path.dirname(String(from)));staged=describeAcl(String(from));
  rename(from,to);
 };
 // Points the real code at a Windows folder without System32\whoami.exe or icacls.exe.
 if(mode==='fail-tools')process.env.SystemRoot=fs.mkdtempSync(path.join(os.tmpdir(),'mwtsi-no-system32-'));
 try{writeOwnerOnlyFile(target,secret);report({ok:true,secret,staging,staged});}
 catch(error){report({ok:false,secret,error:error instanceof Error?error.message:String(error)});}
 finally{if(mode==='fail-tools')fs.rmSync(process.env.SystemRoot!,{recursive:true,force:true});}
}
main().catch(error=>{console.error(error);process.exit(1);});
