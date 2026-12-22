import { WebSocketServer, WebSocket } from 'ws';
import fs from 'node:fs';
import { env, ensure } from './windows-agent.mjs';

// Retain native MCP clients that were already attached when production switches ports.
export function startLegacyEndpoint() {
  const server = new WebSocketServer({host:'127.0.0.1',port:8085,maxPayload:128*1024*1024});
  server.on('connection',(client,request)=>{
    if(request.headers.origin) {client.close(1008,'Dedicated browser only'); return;}
    client.once('message',async raw=>{
      let hello;
      try {hello=JSON.parse(raw);} catch {client.close(1008,'Invalid handshake');return;}
      if(hello.action!=='identify' || hello.role!=='mcp') {client.close(1008,'Dedicated browser only');return;}
      client.pause();
      try {
        await ensure();
        if(client.readyState!==WebSocket.OPEN) return;
        const pair=JSON.parse(fs.readFileSync(env.GEMINI_AGENT_PAIR_FILE));
        const upstream=new WebSocket(pair.url,{maxPayload:128*1024*1024});
        upstream.once('open',()=>{
          if(client.readyState!==WebSocket.OPEN){upstream.close();return;}
          upstream.send(JSON.stringify({...hello,key:pair.key}));
          client.on('message',data=>{if(upstream.readyState===WebSocket.OPEN) upstream.send(data.toString());});
          client.resume();
        });
        upstream.on('message',data=>{if(client.readyState===WebSocket.OPEN) client.send(data.toString());});
        client.once('close',()=>upstream.close());
        upstream.once('close',()=>client.close());
        upstream.on('error',()=>client.close());
      } catch {client.close(1011,'Dedicated browser unavailable');}
    });
  });
  server.on('error',error=>{console.error(error.message);process.exitCode=1;});
}
