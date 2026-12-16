'use strict';
const http = require('http');
const net = require('net');
const crypto = require('crypto');

const PORT = Number(process.env.PORT || process.env.APP_PORT || 3000);
const KEY_HEX = (process.env.APP_KEY_HEX || '87e86aa6-6100-4761-bf4f-d19052e06f7b').toLowerCase();
const ROUTE_TARGET = process.env.ROUTE_SLOT || '/29b8e4a40221777f1dac';
const VIEW_HEADING = 'Welcome';

function escapeHtml(val) {
  return String(val)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

async function renderView() {
  const tickStamp = new Date().toISOString();
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${VIEW_HEADING}</title><style>body{font:16px system-ui;background:#f5f7fa;color:#263244;padding:32px 16px;margin:0}.wrap{max-width:720px;margin:0 auto}.card{background:white;padding:28px 32px;border:1px solid #e5eaf0;border-radius:14px;margin-bottom:20px}h1{font-size:22px;margin:0 0 8px}h2{font-size:17px;margin:0 0 10px}p{color:#687386;margin:0 0 12px}pre{background:#f1f5f9;padding:14px;border-radius:8px;overflow-x:auto;font-size:13px;color:#1e293b;margin:10px 0 0}</style></head><body><div class="wrap"><main class="card"><h1>${VIEW_HEADING}</h1><p>The service is running normally.</p></main><section class="card"><h2>Runtime Status</h2><pre id="status-output">Status: online\nTimestamp: ${escapeHtml(tickStamp)}</pre></section></div></body></html>`;
}
function parseKeyBytes(s) { return Buffer.from(s.replace(/-/g, ''), 'hex'); }
const keyDigest = parseKeyBytes(KEY_HEX);
if (keyDigest.length !== 16) throw new Error('APP_KEY_HEX must be a valid KEY_HEX');

function packChunk(data, opcode=2) {
  if (!Buffer.isBuffer(data)) data = Buffer.from(data);
  let head;
  if (data.length < 126) { head=Buffer.from([0x80|opcode,data.length]); }
  else if (data.length < 65536) { head=Buffer.alloc(4); head[0]=0x80|opcode; head[1]=126; head.writeUInt16BE(data.length,2); }
  else { head=Buffer.alloc(10); head[0]=0x80|opcode; head[1]=127; head.writeBigUInt64BE(BigInt(data.length),2); }
  return Buffer.concat([head,data]);
}
function unpackChunks(state, chunk) {
  state.buffer = Buffer.concat([state.buffer, chunk]);
  const out=[];
  while (state.buffer.length >= 2) {
    const b0=state.buffer[0], b1=state.buffer[1], masked=!!(b1&0x80);
    let len=b1&0x7f, off=2;
    if (len===126) { if(state.buffer.length<4) break; len=state.buffer.readUInt16BE(2); off=4; }
    else if(len===127) { if(state.buffer.length<10) break; const n=state.buffer.readBigUInt64BE(2); if(n>BigInt(16*1024*1024)) throw Error('frame too large'); len=Number(n); off=10; }
    const xorSpan=masked?4:0;
    if(state.buffer.length<off+xorSpan+len) break;
    let payload=Buffer.from(state.buffer.subarray(off+xorSpan,off+xorSpan+len));
    if(masked) { const m=state.buffer.subarray(off,off+4); for(let i=0;i<payload.length;i++) payload[i]^=m[i%4]; }
    state.buffer=state.buffer.subarray(off+xorSpan+len);
    out.push({opcode:b0&15,payload});
  }
  return out;
}
function fail(socket, code=1002) {
  if (!socket.destroyed) { try { socket.write(Buffer.from([0x88,0x02,(code>>8)&255,code&255])); } catch(_){} socket.end(); }
}
function bindChannel(req, socket, head) {
  if (req.url.split('?')[0] !== ROUTE_TARGET || req.headers.upgrade?.toLowerCase() !== 'websocket' || !req.headers['sec-websocket-key']) {
    socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n'); return;
  }
  const accept=crypto.createHash('sha1').update(req.headers['sec-websocket-key']+'258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
  socket.write('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: '+accept+'\r\n\r\n');
  const state={buffer:Buffer.alloc(0),tcp:null,ready:false,closed:false,stashBuf:Buffer.alloc(0)};
  function close(){ if(state.closed)return; state.closed=true; if(state.tcp&&!state.tcp.destroyed)state.tcp.destroy(); if(!socket.destroyed)socket.end(); }
  function send(data){ if(!socket.destroyed) socket.write(packChunk(data)); }
  function feedPayload(data) {
    if(state.ready) { if(data.length) state.tcp.write(data); return; }
    state.stashBuf=Buffer.concat([state.stashBuf,data]);
    if(state.stashBuf.length< MIN_SPAN) return;
    const b=state.stashBuf;
    if(b[0]!==0 || !b.subarray(1,17).equals(keyDigest)) { close(); return; }
    const extSpan=b[17];
    if(b.length<18+extSpan+4) return;
    const cmd=b[18+extSpan], port=b.readUInt16BE(19+extSpan), atyp=b[21+extSpan];
    let p=22+extSpan, host;
    if(cmd!==1) { close(); return; }
    if(atyp===1) { if(b.length<p+4)return; host=[...b.subarray(p,p+4)].join('.'); p+=4; }
    else if(atyp===2) { if(b.length<p+1)return; const n=b[p++]; if(b.length<p+n)return; host=b.subarray(p,p+n).toString(); p+=n; }
    else if(atyp===3) { if(b.length<p+16)return; const a=[]; for(let i=0;i<16;i+=2)a.push(b.readUInt16BE(p+i).toString(16)); host=a.join(':'); p+=16; }
    else { close(); return; }
    const rest=b.subarray(p);
    state.ready=true;
    state.tcp=net.createConnection({host,port});
    state.tcp.setNoDelay(true);
    state.tcp.once('connect',()=>{ send(Buffer.from([0,0])); if(rest.length)state.tcp.write(rest); });
    state.tcp.on('data',d=>send(d));
    state.tcp.on('error',close);
    state.tcp.on('close',()=>{ if(!socket.destroyed)socket.end(); });
  }
  const MIN_SPAN=22;
  socket.on('data',chunk=>{
    let frames;
    try { frames=unpackChunks(state,chunk); } catch(_) { fail(socket); return; }
    for(const f of frames) {
      if(f.opcode===8) { close(); return; }
      if(f.opcode===9) { socket.write(packChunk(f.payload,10)); continue; }
      if(f.opcode===1 || f.opcode===2 || f.opcode===0) feedPayload(f.payload);
    }
  });
  socket.on('error',close);
  socket.on('close',close);
  if(head&&head.length) socket.emit('data',head);
}
const listener=http.createServer(async (req,res)=>{
  if(req.url==='/health') { res.writeHead(200,{'content-type':'text/plain'}); res.end('ok'); return; }
  if(req.url.split('?')[0]===ROUTE_TARGET) { res.writeHead(426,{'content-type':'text/plain','upgrade':'websocket'}); res.end('Upgrade Required'); return; }
  const html = await renderView();
  res.writeHead(200,{'content-type':'text/html; charset=utf-8','cache-control':'no-store'});
  res.end(html);
});
listener.on('upgrade',bindChannel);
listener.listen(PORT,'0.0.0.0',()=>console.log('Service ready on '+PORT));
listener.on('error',e=>{console.error(e);process.exit(1);});
