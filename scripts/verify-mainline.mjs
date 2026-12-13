import assert from 'node:assert/strict';
import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {execFileSync} from 'node:child_process';
import {chromium} from '@playwright/test';
const origin=process.env.WORKBENCH_ORIGIN??'https://workbench-local.awsdev.renorzr.top';
const token=(await readFile('data/access-token','utf8')).trim(),out='artifacts/acceptance-mainline-live';await mkdir(out,{recursive:true});
const browser=await chromium.launch({executablePath:process.env.CHROMIUM_PATH??'/usr/bin/chromium-browser',args:['--no-sandbox']});
try{
 const page=await browser.newPage({viewport:{width:1440,height:1000}}),errors=[];page.on('pageerror',e=>errors.push(e.message));
 const home=await page.goto(origin+'/#access='+encodeURIComponent(token));assert.equal(home.status(),200);await page.getByRole('heading',{name:'每个想法，都有下一步。'}).waitFor();
 const summaries=await page.evaluate(async()=>{
  const projects=await fetch('/api/projects').then(r=>r.json()),result=[];
  for(const project of projects.filter(p=>p.status==='ACTIVE')){
   const response=await fetch('/api/projects/'+project.id+'/mainline');if(!response.ok)throw Error('Mainline API '+response.status);
   const detail=await response.json();result.push({projectId:project.id,name:project.name,head:detail.head,items:detail.items.map(i=>({ticketId:i.ticketId,state:i.state,resultId:i.resultId,containsMain:i.containsMain}))});
  }
  return result;
 });
 const project=summaries.find(p=>p.items.some(i=>i.state!=='INCLUDED'))??summaries[0];assert.ok(project);
 await page.goto(origin+'/projects/'+project.projectId+'/settings');const panel=page.getByRole('region',{name:'主分支成果整合'});await panel.waitFor();await panel.getByText('验收成功后自动合入',{exact:false}).waitFor();
 await page.screenshot({path:out+'/project-settings-desktop.png',fullPage:true});await page.setViewportSize({width:390,height:844});assert.ok(await page.evaluate(()=>document.documentElement.scrollWidth<=innerWidth));await page.screenshot({path:out+'/project-settings-mobile.png',fullPage:true});
 const composer=summaries.find(p=>p.items.some(i=>i.ticketId.startsWith('fb5e8384')));assert.ok(composer);
 await page.setViewportSize({width:1440,height:1000});await page.goto(origin+'/projects/'+composer.projectId+'/tickets/fb5e8384-c68e-4bb6-9a42-673fbbbe8387');await page.getByRole('region',{name:'验收与 Git 提交'}).getByText('默认分支已包含此提交',{exact:true}).waitFor();
 await page.screenshot({path:out+'/ticket-acceptance.png',fullPage:true});
 const upgrade=JSON.parse(await readFile('artifacts/acceptance-mainline-upgrade.json','utf8'));
 for(const [repository,head] of Object.entries(upgrade.projectHeads))assert.equal(execFileSync('git',['-C',repository,'rev-parse','main'],{encoding:'utf8'}).trim(),head,'Read-only verification must not merge production projects');
 assert.deepEqual(errors,[]);assert.equal(await page.evaluate(()=>location.hash),'');
 const record={verifiedAt:new Date().toISOString(),origin,https:true,mainlineApi:true,settingsPanel:true,ticketPanel:true,mobileNoOverflow:true,noProjectWrites:true,projects:summaries,pageErrors:errors,serverSha256:createHash('sha256').update(await readFile('dist/server/index.js')).digest('hex')};
 await writeFile(out+'/verification.json',JSON.stringify(record,null,2));console.log(JSON.stringify({ok:true,projects:summaries.length,settingsPanel:true,ticketPanel:true,mobile:true,noProjectWrites:true,pageErrors:errors}));
}finally{await browser.close();}
