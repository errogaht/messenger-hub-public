import test from 'node:test';
import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import {mkdtemp,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Client} from '@modelcontextprotocol/sdk/client/index.js';
import {StdioClientTransport} from '@modelcontextprotocol/sdk/client/stdio.js';

// Use a synthetic loopback peer only. The optional slow run crosses Undici's
// original 300s boundary with no response headers and checks for duplicate POSTs.
test('scoped stdio forwards a settled wait exactly once through delayed HTTP',async t=>{
 const delay=process.env.HUB_SLOW_WAIT_TEST==='1'?305000:80;
 const dir=await mkdtemp(join(tmpdir(),'hub-wait-'));
 const path=join(dir,'scope.json');
 let calls=0;
 const http=createServer(async(req,res)=>{
  if(req.method!=='POST'){res.writeHead(405).end();return;}
  let raw='';for await(const chunk of req)raw+=chunk;
  const {method,id,params}=JSON.parse(raw);
  if(id===undefined){res.writeHead(202).end();return;}
  let result;
  if(method==='initialize')result={protocolVersion:params.protocolVersion,serverInfo:{name:'fixture',version:'1'},capabilities:{tools:{}}};
  else {
   assert.equal(method,'tools/call');
   assert.equal(params.name,'messenger_wait_for_settled_message');
   assert.equal(req.headers.authorization,'Bearer fixture');
   calls++;
   await new Promise(resolve=>setTimeout(resolve,delay));
   result={content:[{type:'text',text:'settled'}]};
  }
  res.writeHead(200,{'Content-Type':'application/json'}).end(JSON.stringify({jsonrpc:'2.0',id,result}));
 });
 await new Promise(resolve=>http.listen(0,'127.0.0.1',resolve));
 const client=new Client({name:'fixture',version:'1'});
 t.after(async()=>{await client.close();http.closeAllConnections();http.close();await rm(dir,{recursive:true,force:true});});
 await writeFile(path,JSON.stringify({url:'http://127.0.0.1:'+http.address().port+'/mcp',token:'fixture'}),{mode:0o600});
 await client.connect(new StdioClientTransport({command:process.execPath,args:['src/stdio.mjs'],env:{MESSENGER_HUB_CREDENTIAL:path}}));
 const reply=await client.callTool({name:'messenger_wait_for_settled_message',arguments:{maxWaitMs:590000}},undefined,{timeout:330000});
 assert.equal(reply.content[0].text,'settled');
 assert.equal(calls,1);
});
