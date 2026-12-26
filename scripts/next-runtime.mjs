import {registerRuntime} from './patch-runtime.mjs';
import {installPeerAddressHook} from './peer-address.mjs';
installPeerAddressHook();
await registerRuntime(process.cwd(), 'web server');
