import {it,expect,vi,afterEach} from 'vitest';
import {Worker} from 'node:worker_threads';
import {db} from '../src/db/connection';
import {initializeAuth,issueSession,sessionUser,authError,withAuth,AccessError} from '../src/lib/auth';
import type {AuthUser} from '../src/lib/auth-types';
import {saveUser,deleteUser} from '../src/db/users';

const HOLD_MS=200,SECRET='Lock-test-password-2026';
afterEach(()=>{vi.restoreAllMocks();});
function admin(){initializeAuth();const row=db().prepare("SELECT id FROM auth_users WHERE username='admin'").get() as {id:string};return sessionUser(issueSession(row.id)) as AuthUser;}
const name=()=>'lock-'+Math.random().toString(36).slice(2);
// Stands in for the durable worker or another server process: a separate thread and connection holds the SQLite write lock for HOLD_MS.
async function holdWriteLock(){
 const worker=new Worker(`const {workerData,parentPort}=require('node:worker_threads');const Database=require('better-sqlite3');
  const d=new Database(workerData.file,{timeout:5000});d.exec('BEGIN IMMEDIATE');d.prepare("INSERT OR REPLACE INTO metadata VALUES ('write-lock-test',?)").run(String(Date.now()));
  parentPort.postMessage('locked');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,workerData.hold);d.exec('COMMIT');d.close();`,{eval:true,workerData:{file:process.env.ADDRESS_DB_PATH,hold:HOLD_MS}});
 const released=new Promise<void>((resolve,reject)=>{worker.once('exit',code=>code===0?resolve():reject(Error('Lock holder exited with '+code)));worker.once('error',reject);});
 await new Promise((resolve,reject)=>{worker.once('message',resolve);worker.once('error',reject);});
 return {released};
}

it('updates a user while another connection holds the write lock',async()=>{
 const actor=admin(),saved=await saveUser(actor,null,{username:name(),role:'User',group:null,active:true,password:SECRET}),renamed=name();
 const lock=await holdWriteLock(),started=Date.now();
 await expect(saveUser(actor,saved.id,{username:renamed,role:'User',group:null,active:true})).resolves.toEqual({id:saved.id});
 expect(Date.now()-started).toBeGreaterThanOrEqual(HOLD_MS/2);await lock.released;
 expect(db().prepare('SELECT username FROM auth_users WHERE id=?').get(saved.id)).toEqual({username:renamed});
});

it('creates a user while another connection holds the write lock',async()=>{
 const actor=admin(),username=name(),lock=await holdWriteLock();
 const saved=await saveUser(actor,null,{username,role:'User',group:null,active:true,password:SECRET});await lock.released;
 expect(db().prepare('SELECT username,must_change FROM auth_users WHERE id=?').get(saved.id)).toEqual({username,must_change:1});
});

it('deletes a user while another connection holds the write lock',async()=>{
 const actor=admin(),saved=await saveUser(actor,null,{username:name(),role:'User',group:null,active:true,password:SECRET}),lock=await holdWriteLock();
 expect(()=>deleteUser(actor,saved.id)).not.toThrow();await lock.released;
 expect(db().prepare('SELECT id FROM auth_users WHERE id=?').get(saved.id)).toBeUndefined();
});

it('logs unexpected API errors with a request ID and keeps details out of the response',async()=>{
 const log=vi.spyOn(console,'error').mockImplementation(()=>{});
 const response=authError(new TypeError('internal detail /srv/private/path'));
 expect(response.status).toBe(500);expect(response.headers.get('Cache-Control')).toBe('no-store');
 const body=await response.json();expect(body).toEqual({error:'The request could not be completed',requestId:expect.stringMatching(/^[0-9a-f-]{36}$/)});
 expect(log).toHaveBeenCalledTimes(1);const entry=log.mock.calls[0][0] as Record<string,unknown>;
 expect(entry).toMatchObject({event:'api_request_failed',requestId:body.requestId,code:'UNEXPECTED_ERROR',errorType:'TypeError'});
 expect(JSON.stringify(entry)).not.toContain('internal detail');
});

it('returns 503 with Retry-After for SQLite busy errors from a wrapped route and logs them',async()=>{
 const log=vi.spyOn(console,'error').mockImplementation(()=>{});
 const busy=Object.assign(new Error('database is locked'),{code:'SQLITE_BUSY_SNAPSHOT'});
 const response=await withAuth(async()=>{throw busy;},true)(new Request('http://localhost/api/admin/users'),undefined);
 expect(response.status).toBe(503);expect(response.headers.get('Retry-After')).toBe('1');
 const body=await response.json();expect(body).toEqual({error:'The database is busy. Try again in a moment.',requestId:expect.any(String)});
 expect(log).toHaveBeenCalledWith(expect.objectContaining({event:'api_request_failed',requestId:body.requestId,code:'SQLITE_BUSY_SNAPSHOT'}));
});

it('keeps known access errors unlogged with their own status',async()=>{
 const log=vi.spyOn(console,'error').mockImplementation(()=>{});
 const response=authError(new AccessError('User not found',404));
 expect(response.status).toBe(404);expect(await response.json()).toEqual({error:'User not found'});expect(log).not.toHaveBeenCalled();
});
