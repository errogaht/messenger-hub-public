import {z} from 'zod';
import {readFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {id,key,HubError} from './contracts.mjs';
import {hash} from './store.mjs';

export const channelId=z.string().regex(/^-100[0-9]{10}$/);
const messageId=z.string().regex(/^[1-9]\d{0,9}$/).refine(v=>Number(v)<=2147483647);
const route=z.object({connectionId:id,conversationId:channelId,expectedUsername:z.string().regex(/^@?[a-zA-Z0-9_]{1,32}$/).optional()}).strict();
const write=route.extend({requestId:id});
const photoQuery=write.omit({expectedUsername:true});
export const channelInputs={
 channel_post_photo_result:photoQuery,
 channel_post_photo_set:photoQuery.extend({messageId,localPath:z.string().min(1).max(4000),expectedCaption:z.string().max(4096)}),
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
   &&(!['channel_set_avatar','channel_post_photo_set'].includes(method)||!!this.hub.outbound)
   &&this.hub.config.connections[connectionId]?.plugin==='telegram'&&!!this.hub.instances.get(connectionId)?.channel;
 }
 async call(scope,method,input){
  const v=channelInputs[method].parse(input);
  if(method.startsWith('channel_post_photo_')){
   const {requestId}=v;
   try{
    return await this.execute(scope,method,v);
   }catch(error){
    // No provider retry on storage or transport uncertainty.
    if(['ENOENT','EACCES','ENOTDIR'].includes(error.code))return {requestId,status:'failed',reason:'file_unavailable'};
    if(error instanceof HubError)return {requestId,status:'blocked',reason:error.code};
    return {requestId,status:'unknown'};
   }
  }
  return this.execute(scope,method,v);
 }
 async execute(scope,method,v){
  const writing=method!=='channel_profile';
  const {instance,scope:grant}=this.hub.access(scope,v.connectionId,v.conversationId,writing);
  if(!this.eligible(scope,v.connectionId,method)||!(grant.manageChannels?.includes(v.conversationId)||this.hub.provision.owns(scope,v)))throw new HubError('not_authorized');
  const identity=key(scope,v.connectionId,v.requestId),digest=hash({method,...v});
  // Read only a matching receipt. A different peer or operation cannot
  // reveal the original post, even when both share one management grant.
  if(method==='channel_post_photo_result'){
   const row=this.db.prepare('SELECT receipt FROM channel_actions WHERE identity=?').get(identity);
   const receipt=row&&JSON.parse(row.receipt);
   if(receipt?.method!=='channel_post_photo_set'||receipt.conversationId!==v.conversationId)
    return {status:'failed',requestId:v.requestId,reason:'request_not_found'};
   return this.photoResult(receipt);
  }
  const photo=method==='channel_post_photo_set';
  const prior=()=>{
   const row=this.db.prepare('SELECT * FROM channel_actions WHERE identity=?').get(identity);
   if(row&&row.digest!==digest)throw new HubError('idempotency_conflict');
   return row&&(photo?this.photoResult(JSON.parse(row.receipt)):JSON.parse(row.receipt));
  };
  if(writing){
   const saved=prior();
   if(saved)return saved;
  }
  let image,sha256;
  if(photo||method==='channel_set_avatar'){
   const staged=await this.hub.outbound.stage(scope,{connectionId:v.connectionId,conversationId:v.conversationId,localPath:v.localPath,type:'image'});
   if(!['image/png','image/jpeg'].includes(staged.mimeType)||staged.size>5*1024*1024)throw new HubError('channel_avatar_invalid');
   image=await readFile(staged.path);
   sha256=createHash('sha256').update(image).digest('hex');
   if(sha256!==staged.sha256)throw new HubError('channel_avatar_changed');
  }
  // Persist uncertainty BEFORE I/O. Concurrent retries and process restarts
  // return this receipt without uploading or submitting a second mutation.
  const base={connectionId:v.connectionId,conversationId:v.conversationId,requestId:v.requestId,method,sha256};
  const unknown={...base,messageId:v.messageId,status:'unknown'};
  if(writing&&!this.db.prepare('INSERT OR IGNORE INTO channel_actions VALUES(?,?,?)').run(identity,digest,JSON.stringify(unknown)).changes)return prior();
  let receipt;
  try{
   const result=await instance.channel(method,v,image);
   if(photo){
    const samePost=result?.conversationId===v.conversationId&&result.messageId===v.messageId;
    if(result?.status==='updated'&&samePost)receipt={...unknown,status:'updated'};
    else if(['blocked','failed'].includes(result?.status)&&/^[a-z_]{1,60}$/.test(result.reason))
     receipt={...unknown,status:result.status,reason:result.reason};
    else receipt=unknown;
   }else if(result?.status==='blocked'&&/^[a-z_]{1,60}$/.test(result.reason)){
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
   const evidence={...metadata,photoId:observed?.photoId,messageId:observed?.messageId??metadata.messageId,pinned:observed?.pinned};
   this.db.prepare('UPDATE channel_actions SET receipt=? WHERE identity=?').run(JSON.stringify(evidence),identity);
  }
  return photo?this.photoResult(receipt):receipt;
 }
 photoResult({status,requestId,messageId,reason}){
  return {status,requestId,messageId,...(reason?{reason}:{})};
 }
}
