import {mkdtempSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hub} from '../src/hub.mjs';
import {Store} from '../src/store.mjs';
import {createMcp} from '../src/mcp.mjs';

const route={connectionId:'tg',conversationId:'-1001234567890',expectedUsername:'example'};
const pin={...route,requestId:'pin-1',messageId:'6',silent:true};
const profile={conversationId:route.conversationId,title:'Test',username:'example',creator:true,
 canPin:true,canChangeInfo:true,description:'',photoId:null,topPinnedId:'6',messageId:'6',pinned:true};

function fixture(t,channel,media){
 const plugin={id:'telegram',contractVersion:1,create:()=>({channel,conversations:async()=>({items:[]}),history:async()=>({items:[]}),send:async()=>assert.fail(),capabilities:{history:true,send:true,attachments:false,changes:false,kinds:['message']}})};
 const grant={send:true,conversations:'*'};
 const hub=new Hub({version:1,media,store:':memory:',plugins:{telegram:'/unused'},connections:{tg:{plugin:'telegram',label:'test',settings:{}}},
  scopes:{owner:{token:'x'.repeat(40),connections:{tg:{...grant,manageChannels:[route.conversationId]}}},
   other:{token:'y'.repeat(40),connections:{tg:grant}}}},{telegram:plugin},new Store(':memory:'));
 t.after(()=>hub.close());
 return hub;
}

test('broadcast grants gate MCP visibility, route and silent-only writes',async t=>{
 // A regular sender must never reach the bridge or discover management tools.
 let calls=0;
 const hub=fixture(t,async()=>{calls++;return {status:'verified',profile};});
 for(const scope of ['owner','other']){
  const server=createMcp(hub,scope);
  const schema=await hub.call(scope,'schema');
  assert.equal(schema.tools.some(tool=>tool.name==='messenger_channel_pin'),scope==='owner');
  await server.close();
 }
 await assert.rejects(hub.call('other','channel_pin',pin),/not_authorized/);
 await assert.rejects(hub.call('owner','channel_pin',{...pin,conversationId:'-1001234567891'}),/not_authorized/);
 await assert.rejects(hub.call('owner','channel_pin',{...pin,silent:false}));
 assert.equal(calls,0);
 const results=await Promise.all([hub.call('owner','channel_pin',pin),hub.call('owner','channel_pin',pin)]);
 assert.equal(results[0].status,'verified');
 assert.equal((await hub.call('owner','channel_pin',pin)).pinned,true);
 await assert.rejects(hub.call('owner','channel_pin',{...pin,messageId:'7'}),/idempotency_conflict/);
 assert.equal(calls,1);
});

test('unknown or mismatched readback cannot trigger a second channel write',async t=>{
 // A transport failure may hide a successful Telegram action.
 let calls=0;
 const hub=fixture(t,async()=>{calls++;if(calls===1)throw Error('lost');return {status:'verified',profile:{...profile,pinned:false}};});
 for(const requestId of ['one','one','two']){
  assert.equal((await hub.call('owner','channel_pin',{...pin,requestId})).status,'unknown');
 }
 assert.equal(calls,2);
});

test('avatar bytes are scoped and the original receipt survives local file replacement',async t=>{
 // No caller-supplied path reaches Telegram. Retrying after a file edit returns the original digest.
 const root=mkdtempSync(path.join(tmpdir(),'channel-avatar-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const bytes=Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64');
 let calls=0;
 const hub=fixture(t,async(method,v,data)=>{
  calls++;
  assert.deepEqual(data,bytes);
  return {status:'verified',appliedPhotoId:'42',profile:{...profile,messageId:null,pinned:null,photoId:'42'}};
 },{root,keyFile:'/unused',palatine:{keyFile:'/unused'}});
 const dir=hub.outbound.uploadRoot('owner');
 mkdirSync(dir,{recursive:true});
 const request={...route,requestId:'photo-1',localPath:path.join(dir,'avatar.png')};
 writeFileSync(request.localPath,bytes);
 await assert.rejects(hub.call('owner','channel_set_avatar',{...request,localPath:import.meta.filename}),/upload_path_denied/);
 const first=await hub.call('owner','channel_set_avatar',request);
 assert.equal(first.status,'verified');
 writeFileSync(request.localPath,'changed');
 assert.equal((await hub.call('owner','channel_set_avatar',request)).sha256,first.sha256);
 assert.equal(calls,1);
});

function provisioning(t,provider){
 // Only the owner has a separate name grant. Sending and managing existing
 // channels alone must never suffice to create a new public resource.
 const root=mkdtempSync(path.join(tmpdir(),'channel-new-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 const hub=fixture(t,async()=>assert.fail(),{root,keyFile:'/unused',palatine:{keyFile:'/unused'}});
 hub.config.connections.tg.settings.selfId='9';
 hub.config.scopes.owner.connections.tg.createChannels=['example'];
 hub.instances.get('tg').provisionChannel=provider;
 const dir=hub.outbound.uploadRoot('owner');
 mkdirSync(dir,{recursive:true});
 const localPath=path.join(dir,'avatar.png');
 writeFileSync(localPath,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
 const query={connectionId:'tg',requestId:'new-1'};
 return {hub,query,input:{...query,localPath,username:'@Example',title:'News',discussionTitle:'Comments',description:'About'}};
}

test('provision once, verify both directions, recheck with no mutations or local file',async t=>{
 // Race two callers and then lose the local image. Reconciliation only reads.
 const actions=[];
 let linked=true;
 const {hub,input,query}=provisioning(t,async(action,op,image)=>{
  actions.push(action);
  if(action==='verify')return {status:'verified',...query,conversationId:op.conversationId,discussionId:op.discussionId,
   photoId:'42',username:op.username,broadcastLinked:true,discussionLinked:linked,signaturesOff:true};
  if(action==='photo')assert.ok(Buffer.isBuffer(image));
  return {status:'ok',id:action==='broadcast'?'-1001234567890':'-1001234567891',photoId:'42'};
 });
 assert.equal((await hub.call('other','channel_ensure',input)).status,'blocked');
 assert.equal((await hub.call('owner','channel_ensure',{...input,username:'another'})).status,'blocked');
 assert.equal((await hub.call('owner','channel_ensure',{...input,localPath:import.meta.filename})).status,'failed');
 assert.equal(actions.length,0);
 const results=await Promise.all([hub.call('owner','channel_ensure',input),hub.call('owner','channel_ensure',input)]);
 assert.ok(results.some(r=>r.status==='verified'));
 rmSync(input.localPath);
 assert.equal((await hub.call('owner','channel_ensure',input)).status,'verified');
 assert.equal((await hub.call('owner','channel_ensure',{...input,title:'Changed'})).reason,'idempotency_conflict');
 assert.equal((await hub.call('owner','channel_result',query)).discussionId,'-1001234567891');
 linked=false;
 assert.equal((await hub.call('owner','channel_result',query)).status,'unknown');
 assert.deepEqual(actions.filter(a=>a!=='verify'),['check','broadcast','discussion','photo','link','publish']);
});

test('lost creation response fences both request and public username',async t=>{
 // A caller cannot create a replacement by changing requestId after timeout.
 const calls=[];
 const {hub,input,query}=provisioning(t,async action=>{
  calls.push(action);
  if(action==='broadcast')throw Error('response lost');
  return {status:'ok'};
 });
 assert.equal((await hub.call('owner','channel_result',query)).status,'failed');
 for(let i=0;i<2;i++)assert.equal((await hub.call('owner','channel_ensure',input)).status,'unknown');
 assert.equal((await hub.call('owner','channel_result',query)).status,'unknown');
 assert.equal((await hub.call('owner','channel_ensure',{...input,requestId:'new-2'})).status,'blocked');
 assert.deepEqual(calls,['check','broadcast']);
});
