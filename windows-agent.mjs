import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { WebSocket } from 'ws';

const source = path.dirname(fileURLToPath(import.meta.url));
export const home = path.join(process.env.LOCALAPPDATA, 'GeminiLocalMCP', 'agent');
const pairFile = path.join(home, 'pair.json');
const extension = path.join(home, 'extension');
const profile = path.join(home, 'browser-data');
const pidFile = path.join(home, 'browser.pid');
const loginFlag = path.join(home, 'interactive-login');
const targetAccount = (process.env.GEMINI_BRIDGE_ACCOUNT || '').trim().toLowerCase();
const port = 18085;
const url = 'ws://127.0.0.1:' + port;
export const env = {GEMINI_BRIDGE_PORT: String(port), GEMINI_AGENT_PAIR_FILE: pairFile,
  GEMINI_BRIDGE_LOG: path.join(home, 'bridge.log')};

export function install() {
  fs.mkdirSync(home, {recursive:true});
  if (!fs.existsSync(pairFile)) fs.writeFileSync(pairFile, JSON.stringify({
    instance: crypto.randomUUID(), key: crypto.randomBytes(32).toString('hex'), protocol: 1, url,
    ...(targetAccount ? {account: targetAccount} : {}),
  }), {flag:'wx'});
  let pair = JSON.parse(fs.readFileSync(pairFile));
  if (targetAccount && pair.account !== targetAccount) {
    pair = {...pair, account: targetAccount};
    fs.writeFileSync(pairFile, JSON.stringify(pair));
  }
  const extensionSource=path.join(source,'chrome-extension');
  const digest=crypto.createHash('sha256');
  for(const name of fs.readdirSync(extensionSource).sort()) digest.update(fs.readFileSync(path.join(extensionSource,name)));
  const fingerprint=digest.digest('hex');
  const previousFile=path.join(home,'installed-build.json');
  const previous=fs.existsSync(previousFile) ? JSON.parse(fs.readFileSync(previousFile)) : {};
  const revision=previous.fingerprint===fingerprint ? previous.revision : (previous.revision || 0)+1;
  fs.cpSync(extensionSource, extension, {recursive:true});
  const manifestFile = path.join(extension, 'manifest.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile));
  manifest.name = 'Gemini Web Agent (dedicated)';
  manifest.version='1.5.'+revision;
  manifest.background.service_worker = 'agent-worker-'+revision+'.js';
  fs.writeFileSync(manifestFile, JSON.stringify(manifest, null, 2));
  fs.writeFileSync(path.join(extension,manifest.background.service_worker), 'globalThis.GEMINI_AGENT=' + JSON.stringify(pair) + ";\nimportScripts('background.js');\n");
  fs.writeFileSync(previousFile,JSON.stringify({fingerprint,revision}));
}

export function status() {
  return new Promise((resolve,reject) => {
    const ws = new WebSocket(url);
    // buildStatus checks account (2s) and mode (2.5s) sequentially.
    const timer = setTimeout(() => {
      reject(Error('agent status timed out after 7s'));
      ws.terminate();
    }, 7000);
    ws.on('open', () => {
      ws.send(JSON.stringify({action:'identify',role:'mcp',sessionId:'agent-health',key:JSON.parse(fs.readFileSync(pairFile)).key}));
      ws.send(JSON.stringify({action:'status',sessionId:'agent-health',requestId:crypto.randomUUID()}));
    });
    ws.on('message', raw => {
      const response = JSON.parse(raw);
      resolve(response.ok ? JSON.parse(response.text) : {extensionConnected:false, reason:response.text});
      ws.close();
    });
    ws.on('error',reject);
    ws.on('close', () => {clearTimeout(timer); reject(Error('agent endpoint closed'));});
  });
}

function start(exe,args,extra={},visible=false) {
  const child = spawn(exe,args,{detached:true,stdio:'ignore',windowsHide:!visible,env:{...process.env,...extra}});
  child.unref();
  return child.pid;
}
function browserRunning() {
  if (!fs.existsSync(pidFile)) return false;
  try { process.kill(Number(fs.readFileSync(pidFile)),0); return true; } catch { return false; }
}
export async function ensure(login=false) {
  if (!fs.existsSync(pairFile)) throw Error('Dedicated browser is not installed');
  const pair = JSON.parse(fs.readFileSync(pairFile));
  if (!login && fs.existsSync(loginFlag)) {
    if (browserRunning()) throw Object.assign(Error('Complete sign-in and close the dedicated login window before dispatch'),{code:'login_required'});
    fs.rmSync(loginFlag,{force:true});
  }
  let state = await status().catch(() => null);
  if (!state) start(process.execPath,[path.join(source,'server.js')],{...env,GEMINI_BRIDGE_DAEMON:'1'});
  if (!state?.extensionConnected && !browserRunning()) {
    const cache = path.join(process.env.LOCALAPPDATA,'ms-playwright');
    const executable = process.env.GEMINI_AGENT_CHROME || fs.readdirSync(cache)
      .filter(x=>/^chromium-\d+$/.test(x)).sort((a,b)=>Number(b.slice(9))-Number(a.slice(9)))
      .map(x=>path.join(cache,x,'chrome-win64','chrome.exe')).find(x=>fs.existsSync(x));
    if (!executable) throw Error('Set GEMINI_AGENT_CHROME to the Chrome for Testing executable');
    const args = ['--user-data-dir='+profile,'--disable-extensions-except='+extension,'--load-extension='+extension,
      '--no-first-run','--no-default-browser-check','--disable-session-crashed-bubble'];
    if (!login) args.push('--window-size=1440,1000','--disable-background-timer-throttling','--disable-renderer-backgrounding','--disable-backgrounding-occluded-windows');
    if (login) args.push('--new-window', targetAccount
      ? `https://gemini.google.com/app?authuser=${encodeURIComponent(targetAccount)}`
      : 'https://gemini.google.com/app');
    else args.push('--headless=new','about:blank');
    if (login) fs.writeFileSync(loginFlag,'login');
    fs.writeFileSync(pidFile,String(start(executable,args,{},login)));
  }
  for(let i=0;i<60;i++) {
    state = await status().catch(()=>null);
    if(state?.instance===pair.instance && state.protocol===1) return state;
    if (state?.reason === 'protocol_incompatible') throw Error('Upgrade dedicated bridge and extension together');
    if (state?.extensionConnected) throw Error('Dedicated instance mismatch');
    await new Promise(r=>setTimeout(r,500));
  }
  throw Error(state?.reason || 'Dedicated extension did not connect');
}
if (process.argv[1] && path.resolve(process.argv[1])===fileURLToPath(import.meta.url)) {
  const command=process.argv[2];
  if(command==='report') {
    const jobsDir=path.join(home,'jobs');
    const jobs=fs.existsSync(jobsDir)?fs.readdirSync(jobsDir).filter(n=>n.endsWith('.json')).map(n=>JSON.parse(fs.readFileSync(path.join(jobsDir,n)))):[];
    const byState={};
    for(const j of jobs) byState[j.state]=(byState[j.state] || 0)+1;
    console.log(JSON.stringify({total:jobs.length,byState,firstRecord:jobs.map(j=>j.createdAt || j.updatedAt).sort()[0],
      unresolved:jobs.filter(j=>!j.answer && !['cancelled','before_submit_failed'].includes(j.state)).map(j=>({project:j.project,bindingId:j.bindingId,state:j.state,phase:j.phase,conversationUrl:j.conversationUrl,updatedAt:j.updatedAt})),
      latestVerified:jobs.filter(j=>j.bindingVerified).map(j=>j.updatedAt).sort().at(-1)},null,2));
  } else if(command==='login' && process.env.GEMINI_AGENT_INTERACTIVE_LOGIN !== '1') {
    const result=spawnSync('pwsh',['-NoProfile','-File',path.join(source,'scripts','open-agent-login.ps1')],{stdio:'inherit',windowsHide:true});
    process.exitCode=result.status ?? 1;
  } else if(command==='install') install();
  else if (['login','start','status'].includes(command)) {
    const s=command==='status'?await status():await ensure(command==='login');
    const busy=!!s.inFlight || !!s.sessions?.some(t=>t.busy)||!!s.asks?.some(t=>!['completed','failed','result_unconfirmed'].includes(t.phase));
    console.log(JSON.stringify({instance:s.instance,connected:s.extensionConnected,extension:s.extensionVersion,
      protocol:s.protocol,account:s.accountStatus,busy,reason:s.reason || s.lastDispatchIssue?.code}));
  } else throw Error('Use install, login, start, status or report');
}
