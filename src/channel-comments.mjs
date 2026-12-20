import {z} from 'zod';
import {id,key} from './contracts.mjs';
import {hash} from './store.mjs';
import {channelId} from './channels.mjs';

const route=z.object({connectionId:id,conversationId:channelId}).strict();
const named=route.extend({expectedUsername:z.string().regex(/^@?[a-z][a-z0-9_]{3,30}[a-z0-9]$/i)});
export const commentsInputs={
 channel_comments_get:named,
 channel_comments_set:named.extend({requestId:id,enabled:z.boolean(),discussionId:channelId.nullish()}),
 channel_comments_result:route.extend({requestId:id})
};

export const botMethods=new Set(['health','schema','connections','channel_ensure','channel_result',...Object.keys(commentsInputs)]);

/** A request may only name a group already bound by this scope's creation
 * journal. Never discover a replacement from the caller or Telegram titles. */
export class ChannelComments {
 constructor(hub){
  this.hub=hub;
  this.db=hub.store.db;
  this.db.exec('CREATE TABLE IF NOT EXISTS channel_comments(identity TEXT PRIMARY KEY,digest TEXT NOT NULL,body TEXT NOT NULL)');
 }
 async call(scope,method,input){
  const v=commentsInputs[method].parse(input);
  const {requestId,connectionId,conversationId}=v;
  const grant=this.hub.config.scopes[scope].connections[connectionId];
  const connection=this.hub.config.connections[connectionId];
  const provider=this.hub.instances.get(connectionId);
  const base={conversationId,requestId,commentsEnabled:null,discussionId:null};
  const blocked=reason=>({...base,status:'blocked',reason});
  if(!grant?.read||!(grant.ownerChannelCreation||grant.createChannels?.length||grant.channelBotLimit)||connection?.plugin!=='telegram'||!provider?.provisionChannel)return blocked('channel_creation_disabled');
  const row=this.db.prepare(`SELECT identity,body FROM channel_provision
   WHERE json_extract(identity,'$[0]')=? AND json_extract(identity,'$[1]')=? AND json_extract(body,'$.conversationId')=?`).get(scope,connectionId,conversationId);
  if(!row)return blocked('channel_not_provisioned');
  const op=JSON.parse(row.body);
  if(op.owner!==String(connection.settings.selfId)||op.status!=='verified'||
     (!grant.ownerChannelCreation&&!grant.channelBotLimit&&!grant.createChannels.some(name=>name.toLowerCase()===op.username))||
     (v.expectedUsername&&v.expectedUsername.replace(/^@/,'').toLowerCase()!==op.username))return blocked('channel_identity_mismatch');
  base.discussionId=op.discussionId??null;
  if(v.discussionId&&v.discussionId!==base.discussionId)return blocked('discussion_mismatch');
  const writing=method==='channel_comments_set';
  const identity=key(scope,connectionId,requestId);
  const prior=requestId&&this.db.prepare('SELECT * FROM channel_comments WHERE identity=?').get(identity);
  const saved=prior&&JSON.parse(prior.body);
  if(saved&&(saved.conversationId!==conversationId||writing&&prior.digest!==hash(v)))return blocked('idempotency_conflict');
  if(method==='channel_comments_result'&&!saved)return {...base,status:'failed',reason:'request_not_found'};
  if(saved&&saved.status!=='unknown')return saved;
  const step=action=>provider.provisionChannel(action,op);
  const unknown=reason=>({...base,status:'unknown',reason});
  const read=async()=>{
   const p=await step('comments_read');
   if(p?.status==='blocked')return blocked('native_pair_mismatch');
   if(p?.status!=='verified'||p.conversationId!==conversationId||p.username!==op.username||
      p.discussionId!==base.discussionId||typeof p.commentsEnabled!=='boolean'||(p.commentsEnabled&&!base.discussionId))return unknown('readback_unconfirmed');
   return {...base,status:'verified',commentsEnabled:p.commentsEnabled};
  };
  // Serialize mutations across workers via a durable compare-and-swap. A
  // lost group creation response is fenced across restarts and request IDs.
  let snapshot=row.body;
  const persist=()=>{
   const next=JSON.stringify(op);
   const changed=this.db.prepare('UPDATE channel_provision SET body=? WHERE identity=? AND body=?').run(next,row.identity,snapshot).changes;
   if(!changed)throw Error('channel_state_changed');
   snapshot=next;
  };
  // Finalizing a receipt and releasing the channel must commit together.
  // Concurrent result polling cannot overwrite a later toggle.
  const finish=result=>{
   if(result.status==='unknown')return result;
   delete op.pendingComments;
   delete op.submittedComments;
   if(result.status==='verified')op.commentsEnabled=result.commentsEnabled;
   this.db.exec('BEGIN IMMEDIATE');
   try{
    persist();
    this.db.prepare('UPDATE channel_comments SET body=? WHERE identity=?').run(JSON.stringify(result),identity);
    this.db.exec('COMMIT');
   }catch(error){this.db.exec('ROLLBACK');throw error;}
   return result;
  };
  try{
   if(!writing||prior){
    if(op.creatingDiscussion)return unknown('discussion_creation_uncertain');
    const fact=await read();
    if(!prior)return fact;
    if(fact.status!=='verified'||fact.commentsEnabled!==saved.enabled)return unknown('awaiting_readback');
    // Reconcile only the exact pending action, never an old request against
    // the state of a later toggle. Do not overwrite another worker's state.
    if(op.pendingComments!==requestId||!op.submittedComments)return unknown('in_progress');
    return finish(fact);
   }
   if(op.pendingComments)return unknown('channel_busy');
   op.pendingComments=requestId;
   delete op.submittedComments;
   this.db.exec('BEGIN IMMEDIATE');
   try{
    persist();
    this.db.prepare('INSERT INTO channel_comments VALUES(?,?,?)').run(identity,hash(v),JSON.stringify({...unknown('pending'),enabled:v.enabled}));
    this.db.exec('COMMIT');
   }catch(error){this.db.exec('ROLLBACK');throw error;}
   const fact=await read().catch(()=>unknown('preflight_failed'));
   if(fact.status==='unknown')return finish({...fact,status:'failed'});
   if(fact.status!=='verified'||fact.commentsEnabled===v.enabled)return finish(fact);
   if(v.enabled&&!op.discussionId){
    op.creatingDiscussion=true;
    persist();
    const created=await step('comments_create');
    if(created?.status==='blocked'){
     delete op.creatingDiscussion;
     return finish(blocked('discussion_denied'));
    }
    if(created?.status!=='ok'||!channelId.safeParse(created.id).success||created.id===conversationId)return unknown('discussion_creation_uncertain');
    op.discussionId=base.discussionId=created.id;
    delete op.creatingDiscussion;
    persist();
   }
   op.submittedComments=true;
   persist();
   const change=await step(v.enabled?'comments_link':'comments_unlink');
   if(change?.status==='blocked')return finish(blocked('native_pair_mismatch'));
   const after=await read();
   if(after.status!=='verified'||after.commentsEnabled!==v.enabled)return unknown('awaiting_readback');
   op.commentsEnabled=v.enabled;
   return finish(after);
  }catch{
   return unknown('provider_unavailable');
  }
 }
}
