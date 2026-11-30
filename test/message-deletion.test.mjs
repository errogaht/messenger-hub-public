import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Hub} from '../src/hub.mjs';
import {createMcp} from '../src/mcp.mjs';
import {Store} from '../src/store.mjs';

const route={connectionId:'tg',conversationId:'21'};
const intent={...route,requestId:'remove-1',messageIds:['6','7'],revokeForBoth:true};
const messages=[{id:'8',text:'unrelated synthetic text'},{id:'7',text:'long synthetic sensitive text '.repeat(100)},{id:'6',text:'synthetic secret'}].map(m=>({...m,conversationId:'21',kind:'message',direction:'outbound',senderId:'9',isSelf:true,at:'2026-11-28T12:00:00Z',attachments:[]}));
function setup(deleteMessages,store=new Store(':memory:')){
 const plugin={id:'telegram',contractVersion:1,create:()=>({capabilities:{history:true,send:false,attachments:false,changes:false,kinds:['message']},deleteMessages,
  conversations:async()=>({items:[],next:null}),history:async()=>({items:messages,next:null,complete:true,order:'numeric'})})};
 return new Hub({version:1,store:':memory:',plugins:{telegram:'/unused'},connections:{tg:{plugin:'telegram',label:'fixture',settings:{}}},
  scopes:{owner:{token:'x'.repeat(40),connections:{tg:{conversations:'*',deleteConversations:['21']}}},
   reader:{token:'y'.repeat(40),connections:{tg:{conversations:'*',send:true}}}}},{telegram:plugin},store);
}

test('exact delete grant, live receipt and previously issued history cursors',async()=>{
 // An owner deletes two specified rows. A send-enabled reader and other chats
 // cannot invoke the action, and a pre-existing cursor cannot reveal old text.
 let calls=0;const h=setup(async(v,apply)=>{calls++;assert.equal(apply,true);assert.deepEqual(v.messageIds,['6','7']);return {state:'completed',items:v.messageIds.map(messageId=>({messageId,status:'deleted'}))};});
 try{
  await assert.rejects(h.call('reader','message_delete',intent),{code:'not_authorized'});
  await assert.rejects(h.call('owner','message_delete',{...intent,conversationId:'22'}),{code:'not_authorized'});
  await assert.rejects(h.call('owner','message_delete',{...intent,revokeForBoth:false}));
  await assert.rejects(h.call('owner','message_delete',{...intent,messageIds:['6','6']}));
  const read={...route,limit:3,readMode:'refresh',mode:'full',maxResponseChars:2000};
  const prior=await h.call('owner','history',read);
  assert.ok(prior.next);
  const result=await h.call('owner','message_delete',intent);
  assert.deepEqual(result.items,[{messageId:'6',status:'deleted'},{messageId:'7',status:'deleted'}]);
  assert.deepEqual(await h.call('owner','message_delete',intent),result);
  assert.equal(calls,1);
  await assert.rejects(h.call('owner','message_delete',{...intent,messageIds:['8']}),{code:'idempotency_conflict'});
  const continued=await h.call('owner','history',{...read,cursor:prior.next});
  assert.deepEqual(continued.items,[]);
  for(const mode of ['cached','refresh']){
   const page=await h.call('owner','history',{...route,readMode:mode});
   assert.deepEqual(page.items.map(x=>x.id),['8']);
   await assert.rejects(h.call('owner','message_get',{...route,messageId:'7',readMode:mode}));
  }
  for(const [scope,expected] of [['owner',true],['reader',false]]){
   const server=createMcp(h,scope);
   try{assert.equal((await h.call(scope,'schema')).tools.some(t=>t.name==='messenger_message_delete'),expected);}
   finally{await server.close();}
  }
 }finally{await h.close();}
});

test('unknown write stays fenced and the original request can only read back',async()=>{
 // The provider dropped its reply after a possible write. A fresh request
 // cannot replay overlapping IDs. Evidence of absence only is not a receipt.
 let writes=0,reads=0;
 const h=setup(async(v,apply)=>{
  if(apply){writes++;throw new Error('synthetic transport loss');}
  reads++;return {state:'readback',items:v.messageIds.map(messageId=>({messageId,status:'absent'}))};
 });
 try{
  assert.equal((await h.call('owner','message_delete',intent)).state,'unknown');
  await assert.rejects(h.call('owner','message_delete',{...intent,requestId:'other'}),{code:'delete_target_in_flight'});
  const r=await h.call('owner','message_delete_result',{connectionId:'tg',requestId:intent.requestId});
  assert.equal(r.state,'absence_verified');assert.equal(writes,1);assert.equal(reads,1);
  assert.deepEqual(await h.call('owner','message_delete',intent),r);
 }finally{await h.close();}
});


test('group deletion requires an independent exact negative-peer grant and survives restart',async()=>{
 // A private deletion grant and ordinary read/send access cannot grant group
 // deletion. Reopening the same durable intent can only read back, never apply.
 let writes=0,reads=0;const store=new Store(':memory:');const group='-1000000000101';
 const h=setup(async(v,apply)=>{assert.equal(v.conversationId,group);if(apply){writes++;throw Error('lost');}reads++;return {state:'readback',permissions:{canDeleteOthers:false},items:v.messageIds.map(messageId=>({messageId,status:'absent'}))};},store);
 try{
  const v={...intent,conversationId:group};
  await assert.rejects(h.call('owner','message_delete',v),{code:'not_authorized'});assert.equal(writes,0);
  h.config.scopes.owner.connections.tg.deleteGroupConversations=[group];
  assert.equal((await h.call('owner','message_delete',v)).state,'unknown');
  const {MessageDeletion}=await import('../src/message-deletion.mjs');h.deletion=new MessageDeletion(h);
  assert.equal((await h.call('owner','message_delete',v)).state,'absence_verified');assert.equal(writes,1);assert.equal(reads,1);
  await assert.rejects(h.call('owner','message_delete',{...v,conversationId:'-1000000000102',requestId:'other'}),{code:'not_authorized'});
  await assert.rejects(h.call('owner','message_delete',{...v,messageIds:['8']}),{code:'idempotency_conflict'});
  await assert.rejects(h.call('reader','message_delete',v),{code:'not_authorized'});
 }finally{await h.close();}
});

test('group-only scope publishes tools but cannot delete a private dialog or an alias',async()=>{
 // No wildcard, ambiguous title or private peer is accepted by the group grant.
 let calls=0;const h=setup(async()=>{calls++;return {state:'blocked',reason:'delete_permission_denied',items:[]};});
 try{
  delete h.config.scopes.owner.connections.tg.deleteConversations;
  h.config.scopes.owner.connections.tg.deleteGroupConversations=['-101'];
  const server=createMcp(h,'owner');try{assert.ok((await h.call('owner','schema')).tools.some(t=>t.name==='messenger_message_delete'));}finally{await server.close();}
  await assert.rejects(h.call('owner','message_delete',intent),{code:'not_authorized'});
  await assert.rejects(h.call('owner','message_delete',{...intent,conversationId:'@synthetic'}));
  const r=await h.call('owner','message_delete',{...intent,conversationId:'-101'});
  assert.equal(r.state,'blocked');assert.equal(r.reason,'delete_permission_denied');assert.equal(calls,1);
  assert.ok(r.items.every(x=>x.status==='unverified'));
  const {configSchema}=await import('../src/hub.mjs');
  const config=structuredClone(h.config);config.scopes.owner.connections.tg.deleteGroupConversations=['*'];assert.equal(configSchema.safeParse(config).success,false);
  config.scopes.owner.connections.tg.deleteGroupConversations=['21'];assert.equal(configSchema.safeParse(config).success,false);
 }finally{await h.close();}
});
