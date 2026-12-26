/**
 * The reaper sidecar (PLAN §3.6.3, R-PM6, OQ-13, TC-CLN-021..026). A detached child of the same
 * Node binary, in its own process group, with no run marker in its environment (premortem m2),
 * that holds a pipe to wouldfail. wouldfail streams it the run marker's name, every run root
 * (live or renamed to a trash name) and every pid the sampler recorded. On EOF:
 *
 * - after `x` (a normal exit, cleanup already done) it exits at once, killing and deleting nothing;
 * - otherwise (wouldfail died, or was signalled) it SIGKILLs every process carrying the marker and
 *   every recorded pid that is still the same process, then deletes the roots with an
 *   `lstat`-based walk that never follows a symlink, and only roots named `tmp-*` directly under
 *   the system temp dir.
 *
 * The script is ES2015 and short on purpose: it must run on any Node that runs wouldfail.
 */
import type { ChildHandle, SpawnPort } from "../core/ports.ts";

export const REAPER_SCRIPT = `'use strict';
var fs=require('fs'),cp=require('child_process'),os=require('os'),path=require('path');
var marker=null,roots=[],pids=[],done=false,buf='';
process.stdin.on('data',function(d){buf+=d;var l=buf.split('\\n');buf=l.pop();l.forEach(take);});
process.stdin.on('error',function(){});
process.stdin.on('end',function(){if(buf)take(buf);if(!done)reap();process.exit(0);});
function take(l){var c=l.charAt(0),v=l.slice(2);
  if(c==='x')done=true;else if(c==='m')marker=v;else if(c==='r')roots.push(v);
  else if(c==='p'){var i=v.indexOf(' ');pids.push([v.slice(0,i),v.slice(i+1)]);}}
function scan(){var out={};
  if(fs.existsSync('/proc/self/stat')){fs.readdirSync('/proc').forEach(function(p){
    if(!/^\\d+$/.test(p))return;try{var s=fs.readFileSync('/proc/'+p+'/stat','latin1'),e='';
    try{e=fs.readFileSync('/proc/'+p+'/environ','latin1');}catch(x){}
    out[p]={start:s.slice(s.lastIndexOf(')')+2).trim().split(/\\s+/)[19],
      mark:marker!==null&&('\\0'+e).indexOf('\\0'+marker+'=')>=0};}catch(x){}});}
  else{var o={encoding:'latin1',maxBuffer:256<<20},ps=fs.existsSync('/bin/ps')?'/bin/ps':'/usr/bin/ps';
    cp.execFileSync(ps,['-axww','-o','pid=,lstart='],o).split('\\n').forEach(function(l){
      var m=/^\\s*(\\d+)\\s+(.+?)\\s*$/.exec(l);if(m)out[m[1]]={start:m[2],mark:false};});
    if(marker!==null)cp.execFileSync(ps,['-axww','-E','-o','pid=,command='],o).split('\\n')
      .forEach(function(l){var m=/^\\s*(\\d+)\\s(.*)$/.exec(l);
        if(m&&out[m[1]]&&m[2].indexOf(' '+marker+'=')>=0)out[m[1]].mark=true;});}
  delete out[String(process.pid)];return out;}
function kill(p){try{process.kill(Number(p),'SIGKILL');}catch(x){}}
function rm(p){var s;try{s=fs.lstatSync(p);}catch(x){return;}
  if(s.isDirectory()){fs.readdirSync(p).forEach(function(n){rm(path.join(p,n));});
    try{fs.rmdirSync(p);}catch(x){}}else{try{fs.unlinkSync(p);}catch(x){}}}
function reap(){var t={};try{t=scan();}catch(x){}
  Object.keys(t).forEach(function(p){if(t[p].mark)kill(p);});
  pids.forEach(function(e){if(t[e[0]]&&t[e[0]].start===e[1])kill(e[0]);});
  var tmp=fs.realpathSync(os.tmpdir());
  roots.forEach(function(r){if(path.dirname(r)===tmp&&/^tmp-[A-Za-z0-9]+$/.test(path.basename(r)))rm(r);});}
`;

export interface Reaper {
  readonly pid: number | null;
  readonly runId: string;
  marker(name: string): void;
  root(path: string): void;
  record(pid: number, start: string): void;
  /** A normal exit: cleanup is done, so the reaper must do nothing. */
  release(): void;
  /** A signal or a crash: close the pipe without `x`, so the reaper kills and deletes. */
  abandon(): void;
}

/**
 * P8-W7: the reaper is a Node process wouldfail starts with its own Node (`process.execPath`), so
 * it gets `--disable-sigusr1` when this Node has the flag: a test that finds it with `ps` cannot
 * open its inspector.
 */
export const NO_SIGUSR1: readonly string[] = process.allowedNodeEnvironmentFlags.has(
  "--disable-sigusr1",
)
  ? Object.freeze(["--disable-sigusr1"])
  : Object.freeze([]);

/**
 * Starts the reaper. Its argv is `node -e <script> <runId>`: neutral, and the run id lets a
 * test (or a person) tell which run it belongs to.
 */
export function startReaper(
  port: SpawnPort,
  nodePath: string,
  runId: string,
  tmpdir: string,
): Reaper {
  const child: ChildHandle = port.spawn(nodePath, [...NO_SIGUSR1, "-e", REAPER_SCRIPT, runId], {
    cwd: tmpdir,
    // The system temp dir is passed so the reaper's `os.tmpdir()` names the same directory.
    env: { PATH: "/usr/bin:/bin", TMPDIR: tmpdir },
    tailBytes: 0,
    stdin: "pipe",
    detached: true,
  });
  child.unref();
  let open = true;
  const send = (line: string) => {
    if (open && !line.includes("\n")) {
      child.write(`${line}\n`);
    }
  };
  return {
    pid: child.pid,
    runId,
    marker: (name) => send(`m ${name}`),
    root: (path) => send(`r ${path}`),
    record: (pid, start) => send(`p ${pid} ${start}`),
    release: () => {
      send("x");
      open = false;
      child.closeStdin();
    },
    abandon: () => {
      open = false;
      child.closeStdin();
    },
  };
}
