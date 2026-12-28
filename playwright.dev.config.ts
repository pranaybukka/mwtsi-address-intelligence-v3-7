import {defineConfig} from '@playwright/test';
import path from 'node:path';
import base from './playwright.config';
// Opt-in: React Strict Mode double-mounts effects only under `npm run dev`, so the decision-save specs also run against a dev server.
// `predev` installs reference data on a fresh checkout, which can exceed the default 60-second web server timeout.
const port=process.env.DEV_E2E_PORT||'3102',baseURL=process.env.BASE_URL||`http://localhost:${port}`;
export default defineConfig({...base,testMatch:/\/(pass-fail|decision-advance|failed-record-recovery|v3-dual-address|workflow|review-canvas|hybrid-selection|status-selection)\.spec\.ts$/,use:{...base.use,baseURL},
 webServer:process.env.BASE_URL?undefined:{command:'npm run dev',url:baseURL,reuseExistingServer:false,timeout:20*60_000,env:{PORT:port,ADDRESS_DB_PATH:path.join(process.cwd(),'work','browser-tests-dev.db')}}});
