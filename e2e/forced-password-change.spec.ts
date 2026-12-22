import {test,expect,type Browser,type Page,type APIRequestContext} from '@playwright/test';
import {ADMIN_PASSWORD} from './fixtures';
const TEMPORARY='Temporary-forced-2026',CHANGED='Changed-forced-password-2026',CHANGE_FIRST='Change your password before continuing';
const PAGES=['/','/dashboard','/results','/review','/live','/compare','/bulk','/upload','/export','/payments','/users'];
const PROTECTED_APIS:[string,'GET'|'POST',unknown?][]=[['/api/batches','GET'],['/api/dashboard','GET'],['/api/settings','GET'],['/api/exports','GET'],['/api/jobs','GET'],['/api/reference/manage','GET'],['/api/admin/users','GET'],['/api/admin/groups','GET'],['/api/admin/users','POST',{username:'blocked-probe',role:'User',group:null,password:'Blocked-probe-2026',active:true}]];
async function asAdmin(api:APIRequestContext){expect((await api.post('/api/auth/login',{data:{username:'admin',password:ADMIN_PASSWORD}})).status()).toBe(200);}
async function account(api:APIRequestContext,role:'User'|'Admin'){
 await asAdmin(api);const stamp=Date.now(),group=`Forced Group ${stamp}`,username=`forced-${role.toLowerCase()}-${stamp}`;
 if(role==='User')expect((await api.post('/api/admin/groups',{data:{name:group}})).status()).toBe(201);
 expect((await api.post('/api/admin/users',{data:{username,password:TEMPORARY,role,group:role==='User'?group:null,active:true}})).status()).toBe(201);
 return username;
}
async function signIn(page:Page,username:string){await page.goto('/login');await page.getByLabel('Username',{exact:true}).fill(username);await page.getByLabel('Password',{exact:true}).fill(TEMPORARY);await page.getByRole('button',{name:'Sign in',exact:true}).click();}
async function expectOnlyPasswordChange(page:Page){
 await expect(page).toHaveURL(/\/change-password$/);await expect(page.getByRole('heading',{name:'Change password',exact:true})).toBeVisible();
 await expect(page.getByLabel('Current password',{exact:true})).toBeVisible();await expect(page.getByLabel('New password',{exact:true})).toBeVisible();await expect(page.getByLabel('Confirm new password',{exact:true})).toBeVisible();
 await expect(page.getByRole('navigation',{name:'Workspace navigation'})).toHaveCount(0);
 for(const label of ['Dashboard','Batches','Review records','Upload addresses','Export results','Users and groups'])await expect(page.getByText(label,{exact:true})).toHaveCount(0);
}
async function forcedChange(browser:Browser,admin:APIRequestContext,role:'User'|'Admin'){
 const username=await account(admin,role),context=await browser.newContext(),page=await context.newPage();
 await signIn(page,username);await expectOnlyPasswordChange(page);
 for(const path of PAGES){await page.goto(path);await expectOnlyPasswordChange(page);}
 for(const [path,method,data] of PROTECTED_APIS){const response=await page.request.fetch(path,{method,data});expect(response.status(),`${method} ${path}`).toBe(403);expect((await response.json()).error,`${method} ${path}`).toBe(CHANGE_FIRST);}
 const me=await page.request.get('/api/auth/me');expect(me.status()).toBe(200);expect((await me.json()).user).toMatchObject({username,mustChangePassword:true});
 await page.goto('/change-password');await page.getByLabel('Current password',{exact:true}).fill(TEMPORARY);await page.getByLabel('New password',{exact:true}).fill(CHANGED);await page.getByLabel('Confirm new password',{exact:true}).fill(CHANGED);await page.getByRole('button',{name:'Save new password'}).click();
 await expect(page).toHaveURL(/\/dashboard$/);await expect(page.getByRole('navigation',{name:'Workspace navigation'})).toBeVisible();
 for(const path of ['/api/batches','/api/dashboard','/api/settings'])expect((await page.request.get(path)).status(),path).toBe(200);
 await page.goto('/review');await expect(page).toHaveURL(/\/review$/);
 return {page,context};
}
test('an Admin-created User sees only the password-change screen and is blocked from pages and APIs until the change',async({browser,page})=>{
 const {page:user,context}=await forcedChange(browser,page.request,'User');
 const admin=await user.request.get('/api/admin/users');expect(admin.status()).toBe(403);expect((await admin.json()).error).toBe('Administrator access required');
 await user.screenshot({path:test.info().outputPath('forced-user-after-change.png')});await context.close();
});
test('an Admin-created Admin is blocked from user administration and reference management until the change',async({browser,page})=>{
 const {page:admin,context}=await forcedChange(browser,page.request,'Admin');
 for(const path of ['/api/admin/users','/api/reference/manage','/api/exports'])expect((await admin.request.get(path)).status(),path).toBe(200);
 await admin.goto('/users');await expect(admin).toHaveURL(/\/users$/);await context.close();
});
