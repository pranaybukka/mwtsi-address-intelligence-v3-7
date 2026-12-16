import http from 'node:http';
import https from 'node:https';

export const PEER_ADDRESS_HEADER = 'x-mwtsi-peer-address';
const hook = Symbol.for('mwtsi.peer-address-hook');

// Stamps each request with the TCP peer address, replacing any client-sent value.
export function installPeerAddressHook() {
  if (globalThis[hook]) return;
  for (const Server of [http.Server, https.Server]) {
    const emit = Server.prototype.emit;
    Server.prototype.emit = function (event, request, ...rest) {
      if (event === 'request' && request?.headers) {
        delete request.headers[PEER_ADDRESS_HEADER];
        const address = request.socket?.remoteAddress;
        if (address) request.headers[PEER_ADDRESS_HEADER] = address;
      }
      return emit.call(this, event, request, ...rest);
    };
  }
  globalThis[hook] = true;
}
