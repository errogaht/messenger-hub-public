import {z} from 'zod';
import {open,realpath} from 'node:fs/promises';
import {constants} from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {crc32} from 'node:zlib';
import {id,key} from './contracts.mjs';
import {hash} from './store.mjs';

export const publicName=z.string().regex(/^[a-z][a-z0-9_]{3,30}[a-z0-9]$/i);
const title=z.string().trim().min(1).max(128);
export const provisionResult=z.object({connectionId:id,requestId:id}).strict();
export const provisionInput=provisionResult.extend({title,username:z.string().regex(/^@?[a-z][a-z0-9_]{3,30}[a-z0-9]$/i),
 description:z.string().max(255),localPath:z.string().min(1).max(4000),discussionTitle:title,commentsEnabled:z.boolean().optional()});
const marked=/^-100\d{10}$/;

/** Reject malformed PNG containers before the first irreversible create.
 * Check chunk boundaries and CRCs without decompressing untrusted pixels. */
function validPng(bytes){
 if(bytes.subarray(0,16).toString('hex')!=='89504e470d0a1a0a0000000d49484452'||!bytes.readUInt32BE(16)||!bytes.readUInt32BE(20))return false;
 let data=false;
 for(let offset=8;offset+12<=bytes.length;){
  const length=bytes.readUInt32BE(offset);
  const end=offset+8+length;
  if(end+4>bytes.length||crc32(bytes.subarray(offset+4,end))!==bytes.readUInt32BE(end))return false;
  const type=bytes.toString('ascii',offset+4,offset+8);
  if(type==='IDAT'&&length)data=true;
  if(type==='IEND')return data&&length===0&&end+4===bytes.length;
  offset=end+4;
 }
 return false;
}

/** There is no conversation to stage against yet. Limit reads to a regular
 * file under this scope, freeze the bytes once and never send a path upstream. */
async function avatar(root,filename){
 const actual=await realpath(filename);
 if(!actual.startsWith(await realpath(root)+path.sep))throw Error('outside_upload_root');
 const file=await open(actual,constants.O_RDONLY|constants.O_NOFOLLOW|constants.O_NONBLOCK);
 try{
  const stat=await file.stat();
  if(!stat.isFile()||stat.size<45||stat.size>5*1024*1024)throw Error('invalid_size');
  const bytes=Buffer.alloc(stat.size);
  let offset=0;
  while(offset<bytes.length){
   const {bytesRead}=await file.read(bytes,offset,bytes.length-offset,offset);
   if(!bytesRead)throw Error('changed');
   offset+=bytesRead;
  }
  if(!validPng(bytes))throw Error('invalid_png');
  return bytes;
 }finally{await file.close();}
}

function outcome(op){
 const {status,requestId,username,conversationId,discussionId,reason}=op;
 return {status,requestId,username,conversationId,discussionId:discussionId??null,commentsEnabled:status==='verified'?(op.commentsEnabled??true):null,reason};
}

/** Persist the intent before the first RPC and each returned ID before the
 * next mutation. Replays can only inspect known IDs, never adopt by title or
 * repeat a create, even after a crash or a lost transport response. */
export class ChannelProvision {
 constructor(hub){
  this.hub=hub;
  this.db=hub.store.db;
  this.db.exec('CREATE TABLE IF NOT EXISTS channel_provision(identity TEXT PRIMARY KEY,target TEXT UNIQUE,digest TEXT NOT NULL,body TEXT NOT NULL)');
 }
 /** Only verified broadcasts from this exact scope/account qualify for
  * automatic settings access. Discussion IDs and unverified peers do not. */
 owns(scope,{connectionId,conversationId}){
  const grant=this.hub.config.scopes[scope]?.connections[connectionId];
  if(!grant?.ownerChannelCreation||!marked.test(conversationId))return false;
  const owner=String(this.hub.config.connections[connectionId].settings.selfId);
  return !!this.db.prepare(`SELECT 1 FROM channel_provision
   WHERE json_extract(identity,'$[0]')=? AND json_extract(identity,'$[1]')=?
   AND json_extract(body,'$.owner')=? AND json_extract(body,'$.conversationId')=?
   AND json_extract(body,'$.status')='verified'`).get(scope,connectionId,owner,conversationId);
 }
 async call(scope,method,input){
  const ensure=method==='channel_ensure';
  const v=(ensure?provisionInput:provisionResult).parse(input);
  const {requestId,connectionId}=v;
  const grant=this.hub.config.scopes[scope].connections[connectionId];
  const connection=this.hub.config.connections[connectionId];
  const provider=this.hub.instances.get(connectionId);
  const blocked=reason=>({status:'blocked',requestId,reason});
  if(!grant?.read||!(grant.ownerChannelCreation||grant.createChannels?.length||grant.channelBotLimit)||connection?.plugin!=='telegram'||!provider?.provisionChannel)return blocked('channel_creation_disabled');
  const identity=key(scope,connectionId,requestId);
  const lookup=()=>this.db.prepare('SELECT * FROM channel_provision WHERE identity=?').get(identity);
  const row=lookup();
  const saved=row&&JSON.parse(row.body);
  const username=ensure?v.username.replace(/^@/,'').toLowerCase():saved?.username;
  if(!username)return {status:'failed',requestId,reason:'request_not_found'};
  if(!grant.ownerChannelCreation&&!grant.channelBotLimit&&!grant.createChannels.some(name=>name.toLowerCase()===username))return blocked('username_not_granted');
  const digest=hash({...v,username});
  if(ensure&&row&&row.digest!==digest)return blocked('idempotency_conflict');
  const owner=String(connection.settings.selfId);
  if(saved&&saved.owner!==owner)return blocked('account_changed');
  // Keep description text out of the metadata journal. Only the initial
  // broadcast creation needs it, subsequent proof uses its UTF-8 digest.
  const step=(action,op,image)=>provider.provisionChannel(action,action==='broadcast'?{...op,description:v.description}:op,image);
  // A concurrent result lookup can already have verified publication.
  // Never overwrite that snapshot or a subsequent comments operation.
  const save=op=>this.db.prepare("UPDATE channel_provision SET body=? WHERE identity=? AND json_extract(body,'$.status')='unknown'").run(JSON.stringify(op),identity);
  const verify=async op=>{
   if(!op.conversationId||(!op.discussionId&&op.commentsEnabled!==false)||!op.photoId)return outcome(op);
   const proof=await step('verify',op);
   const enabled=proof?.broadcastLinked;
   const valid=typeof enabled==='boolean'&&proof?.status==='verified'&&proof.conversationId===op.conversationId&&proof.discussionId===(op.discussionId??null)&&
    proof.username===op.username&&proof.photoId===op.photoId&&proof.discussionLinked===enabled&&(!enabled||!!op.discussionId)&&(op.status==='verified'||enabled===(op.commentsEnabled??true))&&proof.signaturesOff===true;
   return outcome({...op,commentsEnabled:enabled,status:valid?'verified':'unknown',reason:valid?undefined:'readback_unconfirmed'});
  };
  if(saved){
   try{
    const observed=await verify(saved);
    // A lost publish response may be resolved later. Promote only the exact
    // pending snapshot, without overwriting concurrent comments changes.
    if(saved.status==='unknown'&&observed.status==='verified'){
     this.db.prepare('UPDATE channel_provision SET body=? WHERE identity=? AND body=?').run(JSON.stringify({...saved,...observed}),identity,row.body);
    }
    return observed;
   }catch{return outcome({...saved,status:'unknown',reason:'readback_unavailable'});}
  }
  if(!this.hub.outbound)return blocked('media_disabled');
  let bytes;
  try{bytes=await avatar(this.hub.outbound.uploadRoot(scope),v.localPath);}
  catch{return {requestId,status:'failed',reason:'invalid_upload_png'};}
  const op={owner,requestId,username,commentsEnabled:v.commentsEnabled??true,discussionId:null,title:v.title,discussionTitle:v.discussionTitle,descriptionHash:createHash('sha256').update(v.description).digest('hex'),
   sha256:createHash('sha256').update(bytes).digest('hex'),status:'unknown',reason:'pending'};
  const target=key(owner,username);
  // The limit and reservation share one SQLite statement, including races
  // between distinct names. Unknown creations continue to consume capacity.
  const reservation=this.db.prepare(`INSERT OR IGNORE INTO channel_provision
   SELECT ?,?,?,? WHERE (SELECT COUNT(*) FROM channel_provision
   WHERE json_extract(identity,'$[0]')=? AND json_extract(identity,'$[1]')=?) < ?`);
  if(!reservation.run(identity,target,digest,JSON.stringify(op),scope,connectionId,grant.channelBotLimit??Number.MAX_SAFE_INTEGER).changes){
   if(grant.channelBotLimit&&!lookup()&&!this.db.prepare('SELECT 1 FROM channel_provision WHERE target=?').get(target))return blocked('channel_limit_reached');
   const winner=lookup();
   return winner?.digest===digest?outcome(JSON.parse(winner.body)):blocked(winner?'idempotency_conflict':'username_reserved');
  }
  try{
   for(const action of ['check','broadcast',...(op.commentsEnabled?['discussion']:[]),'photo','link','publish']){
    op.reason=action+'_unconfirmed';
    save(op);
    const result=await step(action,op,action==='photo'?bytes:undefined);
    if(result?.status==='blocked'){
     op.status='blocked';
     op.reason=/^[a-z_]{1,60}$/.test(result.reason)?result.reason:'provider_denied';
     save(op);
     return outcome(op);
    }
    if(result?.status!=='ok')return outcome(op);
    if(action==='broadcast'||action==='discussion'){
     if(!marked.test(result.id)||result.id===op.conversationId)return outcome(op);
     op[action==='broadcast'?'conversationId':'discussionId']=result.id;
    }
    if(action==='photo'){
     if(!/^[1-9]\d*$/.test(result.photoId))return outcome(op);
     op.photoId=result.photoId;
    }
    save(op);
   }
   Object.assign(op,await verify(op));
   save(op);
  }catch{ /* The durable stage records the uncertain boundary. Never retry a write. */ }
  return outcome(op);
 }
}
