import {it,expect,vi,afterEach} from 'vitest';
import {createElement,StrictMode,act} from 'react';
import {createRoot} from 'react-dom/client';
import {db} from '../src/db/connection';import {ensureSeed} from '../src/db/seed';import {createBatch} from '../src/db/batches';
import {reservation} from '../src/db/reservations';
import type {RecordResult} from '../src/lib/domain';
import {PATCH as saveDecision} from '../src/app/api/records/[id]/route';
import * as reservationRoute from '../src/app/api/records/[id]/reservation/route';
import {useRecordReservation} from '../src/components/useRecordReservation';

afterEach(()=>{vi.unstubAllGlobals();});
(globalThis as {IS_REACT_ACT_ENVIRONMENT?:boolean}).IS_REACT_ACT_ENVIRONMENT=true;
// The hook renders nothing, so React only needs a minimal element container (and a window stub) to mount it without a DOM library.
const container=()=>({nodeType:1,nodeName:'DIV',tagName:'DIV',namespaceURI:'http://www.w3.org/1999/xhtml',textContent:'',addEventListener(){},removeEventListener(){},ownerDocument:{addEventListener(){},removeEventListener(){}}}) as unknown as Element;
const settle=()=>act(async()=>{await new Promise(resolve=>setTimeout(resolve,50));});

it('StrictMode double mount with a late first reserve response keeps the reservation and the decision saves',async()=>{
 ensureSeed();db().exec('DELETE FROM records;DELETE FROM batches;');
 const record=createBatch('strict-mode.xlsx',[{Name:'FICTIONAL CUSTOMER',Address1:'100 EXAMPLE ROAD',Address2:'',Address3:'',Bank_Country:'US',Group:'A'}]).records[0] as RecordResult;
 const requests:string[]=[];let releaseFirstClaim!:()=>void;const firstClaimHeld=new Promise<void>(resolve=>{releaseFirstClaim=resolve;});let claims=0;
 // Routes reservation calls to the real handlers; the first reserve response reaches the browser only after the second mount's reserve finished.
 vi.stubGlobal('fetch',async(url:string,init:RequestInit={})=>{
  const method=init.method||'GET',handler=(reservationRoute as unknown as Record<string,(request:Request,context:unknown)=>Promise<Response>>)[method];
  if(!url.endsWith('/reservation')||!handler)throw Error('Unexpected request '+method+' '+url);
  requests.push(method);const response=await handler(new Request('http://localhost'+url,{method,headers:init.headers,body:init.body}),{params:Promise.resolve({id:record.id})});
  if(method==='POST'&&++claims===1)await firstClaimHeld;else if(method==='POST')setTimeout(releaseFirstClaim,10);
  return response;
 });
 let hook!:ReturnType<typeof useRecordReservation>;
 function Probe(){hook=useRecordReservation(record);return null;}
 vi.stubGlobal('window',{HTMLIFrameElement:class {}});const root=createRoot(container());
 await act(async()=>{root.render(createElement(StrictMode,null,createElement(Probe)));});
 await settle();await settle();
 expect(claims).toBe(2);
 expect(requests).toEqual(['POST','POST']);
 expect(hook.state).toBe('owned');expect(hook.editable).toBe(true);expect(reservation(record.id)).toBeDefined();
 const saved=await saveDecision(new Request('http://localhost/api/records/'+record.id,{method:'PATCH',headers:{'Content-Type':'application/json'},body:JSON.stringify({action:'PASS',version:record.version,reservationToken:hook.token})}),{params:Promise.resolve({id:record.id})});
 expect(saved.status).toBe(200);expect((await saved.json()).reviewState).not.toBe('PENDING');
 await act(async()=>{root.unmount();});
});
