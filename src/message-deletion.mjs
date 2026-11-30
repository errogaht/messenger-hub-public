import {z} from 'zod';
import {id,key,HubError} from './contracts.mjs';
import {hash} from './store.mjs';

const numericId=max=>z.string().regex(/^[1-9]\d*$/).max(16).refine(value=>Number.isSafeInteger(Number(value))&&Number(value)<=max);
export const deletePeer=numericId(Number.MAX_SAFE_INTEGER);
// Group IDs must already be canonical marked Telegram IDs; aliases/titles never
// select a destructive route. Private and group allowlists remain independent.
export const deleteGroupPeer=z.string().regex(/^-[1-9]\d*$/).max(17).refine(value=>Number.isSafeInteger(Number(value)));
const deletionPeer=z.union([deletePeer,deleteGroupPeer]);
const messageId=numericId(2**31-1);
export const deletionInput=z.object({connectionId:id,conversationId:deletionPeer,
 messageIds:z.array(messageId).min(1).max(40).refine(ids=>new Set(ids).size===ids.length),
 requestId:id,revokeForBoth:z.literal(true)}).strict();
export const deletionResultInput=z.object({connectionId:id,requestId:id}).strict();
const providerResult=z.object({state:z.enum(['completed','unknown','blocked','readback']),
 reason:z.enum(['delete_input_invalid','native_account_mismatch','delete_peer_not_private','provider_route_mismatch','delete_preflight_failed','delete_peer_not_group','delete_permissions_unavailable','delete_permission_denied','not_authorized']).optional(),
 permissions:z.object({canDeleteOthers:z.boolean()}).strict().optional(),
 items:z.array(z.object({messageId,status:z.enum(['deleted','not_found','absent','present','still_present','unverified'])}).strict())}).strict();

/** Scoped write-ahead intent contains IDs only. A failed/unknown request is
 * never replayed; a duplicate still-in-flight target cannot start a new write.
 * Provider absence updates exact active-cache identities separately. */
export class MessageDeletion {
 constructor(hub){
  this.hub=hub;this.db=hub.store.db;this.active=new Set();
  this.db.exec('CREATE TABLE IF NOT EXISTS message_deletion_intents(identity TEXT PRIMARY KEY,digest TEXT NOT NULL,body TEXT NOT NULL); CREATE TABLE IF NOT EXISTS message_deletion_targets(route TEXT PRIMARY KEY,intent TEXT NOT NULL);');
 }
 eligible(scope,connectionId){
  const {read,deleteConversations,deleteGroupConversations}=this.hub.config.scopes[scope]?.connections[connectionId]??{};
  return !!read&&!!(deleteConversations?.length||deleteGroupConversations?.length)&&this.hub.config.connections[connectionId]?.plugin==='telegram'&&!!this.hub.instances.get(connectionId)?.deleteMessages;
 }
 access(scope,v){
  const {scope:grant,instance}=this.hub.access(scope,v.connectionId,v.conversationId);
  const allowlist=v.conversationId.startsWith('-')?grant.deleteGroupConversations:grant.deleteConversations;
  if(!this.eligible(scope,v.connectionId)||!allowlist?.includes(v.conversationId))throw new HubError('not_authorized');
  return instance;
 }
 get(identity){return this.db.prepare('SELECT digest,body FROM message_deletion_intents WHERE identity=?').get(identity);}
 save(identity,r){this.db.prepare('UPDATE message_deletion_intents SET body=? WHERE identity=?').run(JSON.stringify(r),identity);return r;}
 proof(v,raw,verify=false){
  const p=providerResult.parse(raw);
  if(p.state==='blocked'){
   if(!p.reason||p.items.length&&p.items.some(i=>i.status!=='unverified'))throw new HubError('delete_provider_shape');
   return {state:'blocked',reason:p.reason,items:v.messageIds.map(id=>({messageId:id,status:'unverified'}))};
  }
  if((p.state==='readback')!==verify||p.items.length!==v.messageIds.length||p.items.some((x,i)=>x.messageId!==v.messageIds[i]||!(verify?['present','absent']:['deleted','not_found','absent','still_present','unverified']).includes(x.status))||p.state==='completed'&&p.items.some(x=>!['deleted','not_found'].includes(x.status)))throw new HubError('delete_provider_shape');
  return p;
 }
 saveProof(identity,base,p){
  // Suppress even previously frozen output for confirmed exact absences.
  const absent=p.items.filter(x=>['deleted','not_found','absent'].includes(x.status));
  for(const {messageId} of absent)this.hub.cache?.suppressRevoked(base.connectionId,base.conversationId,messageId);
  const result=this.save(identity,{...base,...p});
  // Only an unresolved or still-present target remains fenced across requests.
  const released=p.state==='blocked'?base.messageIds:absent.map(x=>x.messageId);
  for(const messageId of released)this.db.prepare('DELETE FROM message_deletion_targets WHERE route=? AND intent=?').run(key(base.connectionId,base.conversationId,messageId),identity);
  return result;
 }
 async result(scope,input){
  const v=deletionResultInput.parse(input),identity=key(scope,v.connectionId,v.requestId),row=this.get(identity);
  if(!row)throw new HubError('delete_request_not_found');
  const r=JSON.parse(row.body),instance=this.access(scope,r);
  if(r.state!=='unknown'||this.active.has(identity))return r;
  try{
   const p=this.proof(r,await instance.deleteMessages(r,false),true);
   if(p.state!=='readback')return r;
   const items=p.items.map((x,i)=>['deleted','not_found'].includes(r.items[i].status)?r.items[i]:x);
   return this.saveProof(identity,r,{state:items.every(x=>['deleted','not_found','absent'].includes(x.status))?'absence_verified':'unknown',items});
  }catch{return r;}
 }
 async delete(scope,input){
  const v=deletionInput.parse(input),instance=this.access(scope,v),identity=key(scope,v.connectionId,v.requestId),digest=hash(v);
  const row=this.get(identity);
  if(row){
   if(row.digest!==digest)throw new HubError('idempotency_conflict');
   return this.result(scope,{connectionId:v.connectionId,requestId:v.requestId});
  }
  const initial={...v,state:'unknown',items:v.messageIds.map(id=>({messageId:id,status:'unverified'}))};
  this.db.exec('BEGIN IMMEDIATE');
  try{
   const target=this.db.prepare('INSERT OR IGNORE INTO message_deletion_targets VALUES(?,?)');
   for(const messageId of v.messageIds)if(!target.run(key(v.connectionId,v.conversationId,messageId),identity).changes)throw new HubError('delete_target_in_flight');
   this.db.prepare('INSERT INTO message_deletion_intents VALUES(?,?,?)').run(identity,digest,JSON.stringify(initial));
   this.db.exec('COMMIT');
  }catch(e){this.db.exec('ROLLBACK');throw e;}
  this.active.add(identity);
  try{return this.saveProof(identity,initial,this.proof(v,await instance.deleteMessages(v,true)));}
  catch{return initial;}
  finally{this.active.delete(identity);}
 }
}
