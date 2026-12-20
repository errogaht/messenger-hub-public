import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {id,key,HubError} from './contracts.mjs';
import {hash} from './store.mjs';

export const channelId=z.string().regex(/^-100[0-9]{10}$/);
const messageId=z.string().regex(/^[1-9]\d{0,9}$/).refine(v=>Number(v)<=2147483647);
const route=z.object({connectionId:id,conversationId:channelId,expectedUsername:z.string().regex(/^@?[a-zA-Z0-9_]{1,32}$/).optional()}).strict();
const write=route.extend({requestId:id});
export const channelInputs={
 channel_profile:route.extend({messageId:messageId.optional()}),
 channel_set_avatar:write.extend({localPath:z.string().min(1).max(4000)}),
 channel_set_description:write.extend({description:z.string().min(1).max(255)}),
 channel_pin:write.extend({messageId,silent:z.literal(true)})
};
const profile=z.object({conversationId:channelId,username:z.string().nullable(),title:z.string(),description:z.string(),
 photoId:z.string().nullable(),creator:z.boolean(),canChangeInfo:z.boolean(),canPin:z.boolean(),
 messageId:messageId.nullable(),pinned:z.boolean().nullable(),topPinnedId:z.string().nullable()});

/** Management requires a listed peer or the verified owner creation journal. Only the bridge sees the account and checks current Telegram rights. */
export class Channels {
 constructor(hub){
  this.hub=hub;
  this.db=hub.store.db;
  this.db.exec('CREATE TABLE IF NOT EXISTS channel_actions(identity TEXT PRIMARY KEY,digest TEXT NOT NULL,receipt TEXT NOT NULL)');
 }
 eligible(scope,connectionId,method){
  const grant=this.hub.config.scopes[scope]?.connections[connectionId];
  return !!grant?.read&&!!(grant.manageChannels?.length||grant.ownerChannelCreation)&&(method==='channel_profile'||grant.send)
   &&(method!=='channel_set_avatar'||!!this.hub.outbound)
   &&this.hub.config.connections[connectionId]?.plugin==='telegram'&&!!this.hub.instances.get(connectionId)?.channel;
 }
 async call(scope,method,input){
  const v=channelInputs[method].parse(input);
  const writing=method!=='channel_profile';
  const {instance,scope:grant}=this.hub.access(scope,v.connectionId,v.conversationId,writing);
  if(!this.eligible(scope,v.connectionId,method)||!(grant.manageChannels?.includes(v.conversationId)||this.hub.provision.owns(scope,v)))throw new HubError('not_authorized');
  const identity=key(scope,v.connectionId,v.requestId),digest=hash({method,...v});
  const prior=()=>{
   const row=this.db.prepare('SELECT * FROM channel_actions WHERE identity=?').get(identity);
   if(row&&row.digest!==digest)throw new HubError('idempotency_conflict');
   return row&&JSON.parse(row.receipt);
  };
  if(writing){
   const saved=prior();
   if(saved)return saved;
  }
  let image,sha256;
  if(method==='channel_set_avatar'){
   const staged=await this.hub.outbound.stage(scope,{connectionId:v.connectionId,conversationId:v.conversationId,localPath:v.localPath,type:'image'});
   if(!['image/png','image/jpeg'].includes(staged.mimeType)||staged.size>5*1024*1024)throw new HubError('channel_avatar_invalid');
   image=await readFile(staged.path);
   sha256=createHash('sha256').update(image).digest('hex');
   if(sha256!==staged.sha256)throw new HubError('channel_avatar_changed');
  }
  // Persist uncertainty BEFORE I/O. Concurrent retries and process restarts
  // return this receipt without uploading or submitting a second mutation.
  const base={connectionId:v.connectionId,conversationId:v.conversationId,requestId:v.requestId,method,sha256};
  const unknown={...base,status:'unknown'};
  if(writing&&!this.db.prepare('INSERT OR IGNORE INTO channel_actions VALUES(?,?,?)').run(identity,digest,JSON.stringify(unknown)).changes)return prior();
  let receipt;
  try{
   const result=await instance.channel(method,v,image);
   if(result?.status==='blocked'&&/^[a-z_]{1,60}$/.test(result.reason)){
    receipt={...base,status:'blocked',reason:result.reason};
   }else{
    const p=profile.parse(result.profile);
    if(p.conversationId!==v.conversationId||p.messageId!==(v.messageId??null)||
       (v.expectedUsername&&p.username?.toLowerCase()!==v.expectedUsername.replace(/^@/,'').toLowerCase()))throw new HubError('channel_route_mismatch');
    const verified=result.status==='verified'&&
     (method!=='channel_pin'||p.pinned===true)&&
     (method!=='channel_set_description'||p.description===v.description)&&
     (method!=='channel_set_avatar'||!!p.photoId&&p.photoId===result.appliedPhotoId);
    receipt={...base,status:verified?'verified':'unknown',profile:p};
   }
  }catch(error){
   if(!writing)throw error;
   receipt=unknown;
  }
  // Keep the journal free of description bodies and paths. Fresh state is
  // available through channel_profile, separately from historical receipts.
  if(writing){
   const {profile:observed,...metadata}=receipt;
   const evidence={...metadata,photoId:observed?.photoId,messageId:observed?.messageId,pinned:observed?.pinned};
   this.db.prepare('UPDATE channel_actions SET receipt=? WHERE identity=?').run(JSON.stringify(evidence),identity);
  }
  return receipt;
 }
}
