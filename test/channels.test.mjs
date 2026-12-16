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
