import {mkdtempSync,readFileSync,rmSync,mkdirSync,writeFileSync} from 'node:fs';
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

test('comments are optional, linked once, retained while off and protected against substitution',async t=>{
 // Use the journal across independent operations, including a lost native reply.
 const conversationId='-1001234567890',discussionId='-1001234567891';
 let enabled=false,created=0,lose=false;
 const actions=[];
 const {hub,input,query}=provisioning(t,async(action,op)=>{
  actions.push(action);
  if(action==='verify')return {status:'verified',conversationId,discussionId:op.discussionId,username:op.username,
   photoId:'42',broadcastLinked:enabled,discussionLinked:enabled,signaturesOff:true};
  if(action==='comments_read')return {status:'verified',conversationId,discussionId:op.discussionId,username:op.username,commentsEnabled:enabled};
  if(action==='comments_create'){created++;return {status:'ok',id:discussionId};}
  if(action==='comments_link'||action==='comments_unlink'){
   assert.equal(op.discussionId,discussionId);
   enabled=action==='comments_link';
   if(lose)throw Error('lost');
  }
  return {status:'ok',id:conversationId,photoId:'42'};
 });
 const result=await hub.call('owner','channel_ensure',{...input,commentsEnabled:false});
 assert.equal(result.status,'verified');
 assert.equal(result.commentsEnabled,false);
 assert.equal(result.discussionId,null);
 assert(!actions.includes('discussion'));
 const target={connectionId:'tg',conversationId,expectedUsername:'example'};
 const set=(requestId,enabled,extra={})=>hub.call('owner','channel_comments_set',{...target,requestId,enabled,...extra});
 assert.equal((await set('spoof',true,{discussionId})).status,'blocked');
 assert.equal((await set('rename',true,{expectedUsername:'other'})).status,'blocked');
 assert.equal((await set('on',true)).discussionId,discussionId);
 assert.equal((await set('on',false)).reason,'idempotency_conflict');
 assert.equal((await set('off',false)).commentsEnabled,false);
 assert.equal((await hub.call('owner','channel_comments_get',target)).discussionId,discussionId);
 assert.equal((await hub.call('owner','channel_result',query)).commentsEnabled,false);
 assert.equal((await set('bad',true,{discussionId:'-1001111111111'})).status,'blocked');
 lose=true;
 assert.equal((await set('again',true)).status,'unknown');
 const receipt=await hub.call('owner','channel_comments_result',{connectionId:'tg',conversationId,requestId:'again'});
 assert.equal(receipt.status,'verified');
 assert.equal(receipt.commentsEnabled,true);
 assert.equal((await set('off',false)).commentsEnabled,false);
 assert.equal(enabled,true);
 assert.equal(created,1);
 assert.equal(actions.filter(a=>a==='comments_link').length,2);
});

test('bot credential is isolated, bounded across usernames and restricted to its own broadcasts',async t=>{
 // No wildcard chat access or admin rights are required for automatic creation.
 const {hub,input}=provisioning(t,async()=>assert.fail());
 const config=structuredClone(hub.config);
 config.scopes.bot={token:'z'.repeat(40),connections:{tg:{read:true,conversations:[],channelBotLimit:1}}};
 const plugin={...hub.plugins.telegram,create:()=>({...hub.plugins.telegram.create(),provisionChannel:async(action,op)=>{
  if(action==='verify')return {status:'verified',conversationId:op.conversationId,discussionId:null,username:op.username,
   photoId:'42',broadcastLinked:false,discussionLinked:false,signaturesOff:true};
  return {status:'ok',id:'-1001234567890',photoId:'42'};
 }})};
 const bot=new Hub(config,{telegram:plugin},new Store(':memory:'));
 t.after(()=>bot.close());
 const server=createMcp(bot,'bot');
 const tools=(await bot.call('bot','schema')).tools.map(tool=>tool.name);
 assert.ok(tools.includes('messenger_channel_comments_set'));
 assert.ok(!tools.includes('messenger_send_raw'));
 await server.close();
 await assert.rejects(bot.call('bot','history',{}),/not_authorized/);
 const dir=bot.outbound.uploadRoot('bot');
 mkdirSync(dir,{recursive:true});
 const localPath=path.join(dir,'avatar.png');
 writeFileSync(localPath,readFileSync(input.localPath));
 const results=await Promise.all(['oneaa','twobb'].map(username=>bot.call('bot','channel_ensure',
  {...input,username,requestId:username,localPath,commentsEnabled:false})));
 assert.equal(results.filter(r=>r.status==='verified').length,1);
 assert.equal(results.filter(r=>r.reason==='channel_limit_reached').length,1);
 assert.equal((await bot.call('owner','channel_comments_get',{connectionId:'tg',conversationId:'-1001234567890',expectedUsername:'oneaa'})).status,'blocked');
 config.scopes.bot.connections.tg.conversations='*';
 assert.throws(()=>new Hub(config,{telegram:plugin},new Store(':memory:')),/channel_bot_scope_invalid/);
});

test('owner can provision an unlisted name, manage its exact broadcast and publish unsigned posts',async t=>{
 // Inject only Telegram I/O. Run the normal Hub configuration, journal,
 // provider adapter, settings checks and send receipt path.
 const {hub:seed,input}=provisioning(t,async()=>assert.fail());
 const config=structuredClone(seed.config);
 const connectionId='telegram-main',conversationId='-1001234567899';
 const target={connectionId,conversationId};
 const ownerGrant={read:true,send:true,conversations:'*',ownerChannelCreation:true};
 config.connections={[connectionId]:{plugin:'telegram',label:'test',settings:{selfId:'9'}}};
 config.scopes={personal:{token:'p'.repeat(40),connections:{[connectionId]:ownerGrant}},
  other:{token:'o'.repeat(40),connections:{[connectionId]:{read:true,send:true,conversations:'*'}}}};
 const telegram=(await import('../src/plugins/telegram.mjs')).default;
 const posts=[];
 const plugin={...telegram,create:settings=>{
  const instance=telegram.create({...settings,upstreamClient:{call:async(method,args)=>{
   assert.equal(args.chat_id,conversationId);
   if(method==='hub_native_history')return {items:posts};
   if(method==='send_message'){
    posts.push({id:'1',conversationId,direction:'outbound',senderId:conversationId,text:args.message,replyTo:null});
    return 'Message sent successfully.';
   }
   assert.fail(method);
  }}});
  instance.close=async()=>{};
  instance.provisionChannel=async(action,op)=>{
   if(action==='verify')return {status:'verified',conversationId,discussionId:null,username:op.username,
    photoId:'42',broadcastLinked:false,discussionLinked:false,signaturesOff:true};
   if(action==='comments_read')return {status:'verified',conversationId,discussionId:null,username:op.username,commentsEnabled:false};
   return {status:'ok',id:conversationId,photoId:'42'};
  };
  instance.channel=async(method,v)=>({status:'verified',profile:{...profile,conversationId,username:'newname',description:v.description,messageId:null,pinned:null}});
  return instance;
 }};
 const hub=new Hub(config,{telegram:plugin},new Store(':memory:'));
 t.after(()=>hub.close());
 const dir=hub.outbound.uploadRoot('personal');
 mkdirSync(dir,{recursive:true});
 const localPath=path.join(dir,'avatar.png');
 writeFileSync(localPath,readFileSync(input.localPath));
 const create={...input,connectionId,username:'newname',localPath,commentsEnabled:false};
 assert.equal((await hub.call('other','channel_ensure',create)).status,'blocked');
 assert.equal((await hub.call('personal','channel_ensure',create)).status,'verified');
 const query={connectionId,requestId:create.requestId};
 assert.equal((await hub.call('personal','channel_result',query)).conversationId,conversationId);
 assert.equal((await hub.call('other','channel_result',query)).status,'blocked');
 const named={...target,expectedUsername:'newname'};
 assert.equal((await hub.call('personal','channel_comments_get',named)).commentsEnabled,false);
 assert.equal((await hub.call('personal','channel_set_description',{...named,requestId:'edit',description:'new'})).status,'verified');
 await assert.rejects(hub.call('other','channel_profile',named),/not_authorized/);
 await assert.rejects(hub.call('personal','channel_profile',{...target,conversationId:'-1001111111111'}),/not_authorized/);
 const post={...target,text:'Example',requestId:'publish'};
 for(let i=0;i<2;i++)assert.equal((await hub.call('personal','send_raw',post)).status,'sent');
 assert.equal(posts.length,1);
 config.scopes.other.connections[connectionId].ownerChannelCreation=true;
 assert.throws(()=>new Hub(config,{telegram:plugin},new Store(':memory:')),/owner_channel_scope_invalid/);
});

test('post photo receipts bind the peer and caption, including lost responses',async t=>{
 // Race two callers against the same staged image. Only one edit may leave Hub.
 const root=mkdtempSync(path.join(tmpdir(),'post-photo-'));
 t.after(()=>rmSync(root,{recursive:true,force:true}));
 let calls=0;
 const hub=fixture(t,async(method,v,data)=>{
  calls++;
  assert.equal(method,'channel_post_photo_set');
  assert.equal(v.expectedCaption,'caption');
  assert.equal(data[0],137);
  if(v.requestId==='lost')throw Error('timeout');
  return {status:'updated',conversationId:v.conversationId,messageId:v.messageId};
 },{root,keyFile:'/unused',palatine:{keyFile:'/unused'}});
 const dir=hub.outbound.uploadRoot('owner');
 mkdirSync(dir,{recursive:true});
 const query={connectionId:'tg',conversationId:route.conversationId,requestId:'edit'};
 const input={...query,messageId:'6',expectedCaption:'caption',localPath:path.join(dir,'post.png')};
 writeFileSync(input.localPath,Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=','base64'));
 const set=v=>hub.call('owner','channel_post_photo_set',v);
 const result=v=>hub.call('owner','channel_post_photo_result',v);
 assert.equal((await result(query)).status,'failed');
 assert.equal((await hub.call('other','channel_post_photo_set',input)).status,'blocked');
 assert.equal((await set({...input,localPath:import.meta.filename})).status,'blocked');
 await Promise.all([set(input),set(input)]);
 assert.deepEqual(await result(query),{status:'updated',requestId:'edit',messageId:'6'});
 assert.equal((await set({...input,expectedCaption:''})).reason,'idempotency_conflict');
 assert.equal((await result({...query,conversationId:'-1001111111111'})).status,'blocked');
 for(let i=0;i<2;i++)assert.equal((await set({...input,requestId:'lost'})).status,'unknown');
 assert.equal((await result({...query,requestId:'lost'})).status,'unknown');
 assert.equal(calls,2);
});
