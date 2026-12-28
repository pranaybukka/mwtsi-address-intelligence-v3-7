import {afterAll,expect,it} from 'vitest';
import http from 'node:http';
import type {AddressInfo} from 'node:net';
import {installPeerAddressHook,PEER_ADDRESS_HEADER} from '../scripts/peer-address.mjs';
afterAll(()=>{delete (globalThis as Record<symbol,unknown>)[Symbol.for('mwtsi.peer-address-hook')];});
it('replaces any client-sent peer address header with the TCP peer address',async()=>{
 installPeerAddressHook();
 const server=http.createServer((request,response)=>response.end(JSON.stringify(request.headers[PEER_ADDRESS_HEADER]??null)));
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 try{
  const {port}=server.address() as AddressInfo;
  const seen=await(await fetch(`http://127.0.0.1:${port}/`,{headers:{'X-MWTSI-Peer-Address':'203.0.113.9','X-Forwarded-For':'203.0.113.9'}})).json();
  expect(seen).toBe('127.0.0.1');
 }finally{server.close();}
});
