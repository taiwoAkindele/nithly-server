import { createHash } from 'node:crypto';
import express, { type Router } from 'express';
import type { Config } from '../../config/config.js';

/**
 * The tracking script businesses add to their websites, and its address on the public host. It
 * is written by hand, without a build step or dependencies, like the embed script; its size is
 * measured by the tests (budget 10 kB gzip).
 *
 * Installed with one tag that carries the tracking ID (`data-tracking-id`), so it needs no inline
 * code; the `nithly('init', id)` queue snippet still works, and the first valid ID wins.
 *
 * Until the business's consent tool calls `nithly('consent', 'granted')` (or
 * `nithly('consent', { analytics: true })`, for tools with consent categories), it sends nothing and
 * stores nothing. Global Privacy Control and automated browsers count as no consent. It notes how
 * the visitor arrived (landing path, outside referrer, campaign tags) in page memory only, so a visit
 * that starts when consent comes later in the same page keeps its campaign.
 *
 * One visit covers all tabs. It is kept once per website in the browser's local storage, and that
 * record is the consent: each tab reads it before every event, message and form, and stops when it
 * is gone. A browser that keeps nothing gives each page a visit of its own, and its forms none.
 *
 * Withdrawal clears the record, the queue and the note, in every tab, and ends the visit on the
 * server. If the server can't be told, only the reference to end stays, in `…:w`, and is sent again
 * until the server confirms. Withdrawal deletes nothing.
 *
 * A form gets a reference only when it is sent, made at that moment (`visit-references.ts`), and
 * only on a page of the website: embedded, or through the business's own server. Consent is read
 * again a moment later, before the reference is given: see `sure`.
 *
 * Deletion is separate: `nithly('forget')` deletes this browser's past visits, before or after
 * withdrawal. It uses a restricted deletion credential, not a tracking identifier: a random key
 * per visitor, made only after consent. Two kinds of message carry it, and no other: the one that
 * registers a visit (`register`), and a deletion. A registration holds the visit's first event and
 * nothing else. It is sent again until the server confirms it, a few times at most, in all tabs and
 * on later pages together; the events after it wait, and never carry the key. Withdrawal clears
 * what waits, and keeps the key in `nithly:v1:d` for deletion only; it can't identify, restore or link visits. It is
 * dropped once the server confirms, or its visits can no longer be kept.
 *
 * Without a connection: what waits for the server is tried again, less and less often, a bounded
 * number of times, and dropped after 20 hours. The browser's word that it is offline saves those
 * attempts; but it can be wrong either way, so the first is always made, an answer counts for more
 * than that word, and a browser that only thinks it is online gets there with the later ones. What
 * was sent twice has the same references, and the server keeps it once. Only a visit's first event
 * waits on the device; later ones wait in the page and are gone with it.
 *
 * It never reads forms, page content, cookies, or any address part but the path and the five
 * campaign tags. A page the website names itself loses its query and fragment before it is sent. While analytics is off it collects nothing, and still withdraws and deletes.
 */
export const trackerPath = '/assets/analytics/v1.js';

const trackerScript = (formsOrigin: string, collects: boolean) =>
  `
(function(){
'use strict';
var w=window,d=document,n=navigator;
if(w.__nithlyAnalytics)return;
var origin=${JSON.stringify(formsOrigin)},collects=${String(collects)};
var OLD='nithly:v1',DKEY='nithly:v1:d',KEEP=65664000000,IDLE=1800000,VISITOR=15811200000,CLOSED=172800000,BATCH=20,SENDS=50,TRIES=5,HELD=72000000,RECHECK=60000,DRIFT=5000,LOOK=50;
/* After attempt 1, 2, 3 and 4: when the next one comes by itself, and how soon a form or a new page
   (1), or the browser's word that it is online again (2), may bring it forward. So nothing uses up
   all of them in a moment. */
var WAIT=[5000,20000,80000,1800000],FORWARD=[2000,2000,15000,300000],BACK=[2000,2000,5000,15000];
var DIGITS='ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_';
var s={id:null,choice:null,consent:false,spa:true,queue:[],sends:0,visitor:null,shared:false,own:null,path:null,timer:0,arrival:null,tags:'',keys:[],notes:[],wait:0,again:0,busy:0,more:false,clock:0,steady:0,retry:0,due:0,held:false,air:null,fails:0,next:0,at:0,copied:null,left:[],lies:false};
var tag=d.currentScript||d.querySelector('script[data-tracking-id][src$="${trackerPath}"]');
var blocked=function(){return n.globalPrivacyControl===true||n.webdriver===true};
var ref=function(size){size=size||16;var b=new Uint8Array(size),t='';crypto.getRandomValues(b);for(var i=0;i<size;i++)t+=String.fromCharCode(b[i]);return btoa(t).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
var valid=function(v,size){return typeof v==='string'&&v.length===size&&/^[A-Za-z0-9_-]+$/.test(v)};
var read=function(key){try{var v=w.localStorage.getItem(key);return v?JSON.parse(v):null}catch(e){return null}};
var save=function(key,value){try{w.localStorage.setItem(key,JSON.stringify(value));return true}catch(e){return false}};
var drop=function(key){try{w.localStorage.removeItem(key)}catch(e){}};
var KEY=function(){return 'nithly:v2:'+s.id};
/* The browser says that it is offline, and nothing has shown that to be wrong. */
var offline=function(){return n.onLine===false&&!s.lies};
var steady=function(){return w.performance&&performance.now?performance.now():0};

/* Deletion credentials of this browser: k the key, i the website, p asked for and not confirmed. */
var stored=function(){var l=read(DKEY);return Array.isArray(l)?l.filter(function(e){return e&&valid(e.k,43)&&Date.now()-e.seen<KEEP}):[]};
var keys=function(){var l=stored();return l.concat(s.keys.filter(function(m){return !l.some(function(e){return e.k===m.k})}))};
var keep=function(l){
while(l.length>10){var i=0;while(i<l.length&&l[i].p)i++;l.splice(i<l.length?i:0,1)}
if(!l.length){drop(DKEY);s.keys=[];return}
s.keys=save(DKEY,l)?[]:l;
};
var retire=function(v,id){if(!v||!valid(v.key,43))return;var l=keys().filter(function(e){return e.k!==v.key}),e={k:v.key,seen:v.seen||Date.now()};if(id)e.i=id;l.push(e);keep(l)};
var former=function(){var v=read(OLD);if(v){retire(v);drop(OLD)}try{w.sessionStorage.removeItem('nithly:v1:s')}catch(e){}};

/* How the visitor arrived. */
var tags=function(){var q=new URLSearchParams(location.search),t={},k=0;['source','medium','campaign','content','term'].forEach(function(name){var v=q.get('utm_'+name);if(v){t[name]=v.slice(0,200);k++}});return k?t:null};
var referrer=function(){try{if(!d.referrer)return null;var h=new URL(d.referrer).hostname;return h===location.hostname?null:h}catch(e){return null}};
var here=function(){return {path:location.pathname.slice(0,2048),referrer:referrer(),utm:tags()}};
var device=function(){var x=Math.min(screen.width||0,w.innerWidth||screen.width||0);return x<768?'mobile':x<1024?'tablet':'desktop'};
var begin=function(a,now){
var start={landingPath:a.path,device:device()};
if(a.referrer)start.referrer=a.referrer;if(a.utm)start.utm=a.utm;
s.clock=now;s.steady=steady();
return {r:ref(),c:a.utm?JSON.stringify(a.utm):'',b:now,l:now,n:0,a:start};
};

/* Ends collection in this tab. */
var stop=function(){
s.consent=false;s.queue=[];s.air=null;s.fails=s.next=0;s.left=[];s.held=false;clearTimeout(s.timer);clearTimeout(s.retry);s.timer=s.retry=0;s.visitor=null;s.shared=false;s.own=null;s.arrival=null;s.path=null;
};
/* The record as it is now, if consent still stands: the one thing every use of it asks first. */
var held=function(){
if(!s.consent||!s.id)return null;
if(blocked()){deny();return null}
if(!s.shared)return s.own;
var v=read(KEY());
if(!v||!valid(v.visitor,22)){stop();return null}
if(v.visitor!==s.visitor){s.visitor=v.visitor;s.own=null;s.queue=[]}
return s.own||v;
};
var put=function(v){
if(!s.shared){s.own=v;return}
/* Full storage can still be read: consent is there, and the visit goes on in this tab. */
s.own=save(KEY(),v)?null:v;
};
var visit=function(){
var v=held();if(!v)return null;
var now=Date.now(),x=v.visit,a=s.arrival||here(),campaign=a.utm?JSON.stringify(a.utm):'';
/* A campaign link begins a visit when it is opened, not again in every tab that still shows it. */
var opened=campaign&&campaign!==s.tags;
s.arrival=null;s.tags=campaign;
if(!x||!valid(x.r,22)||now-x.l>IDLE||(opened&&campaign!==x.c)){
/* The visit before was never registered: its first event goes after this one's, as it was. */
if(x&&x.p&&valid(x.r,22)){s.queue.unshift({x:x,e:x.p});s.left.push(x.r)}
x=v.visit=begin(a,now);
}
if(Math.abs((now-s.clock)-(steady()-s.steady))>DRIFT||now<x.b)x.u=1;
x.l=now;v.seen=now;put(v);
return v;
};

var url=function(path){return origin+'/api/v1/public/analytics/'+encodeURIComponent(s.id)+path};
var message=function(x,events){
var m={v:2,visitor:s.visitor,session:x.r,start:x.a,sent:Math.max(0,Date.now()-x.b),at:Date.now(),events:events};
if(x.u)m.unsure=true;
s.sends++;
return m;
};
var post=function(body){
try{if(n.sendBeacon&&n.sendBeacon(url('/events'),body))return}catch(e){}
try{fetch(url('/events'),{method:'POST',body:body,keepalive:true,mode:'no-cors',credentials:'omit',headers:{'Content-Type':'text/plain'}}).catch(function(){})}catch(e){}
};
/* Registers the visit: its first event (p) with the deletion key, which no other event ever has.
   Until the server confirms (k), the same again: TRIES times at most (q, last at w), less and less
   often. While the browser says it is offline only the first is made, and a second if a form asks.
   Only the answer to a registration can be read. */
var retry=function(ms,soon){
var at=Date.now()+ms;
if(s.retry&&s.due<=at)return;
clearTimeout(s.retry);s.due=at;s.retry=setTimeout(function(){s.retry=0;register(soon)},ms);
};
var register=function(soon){
var v=held(),x=v&&v.visit;
if(!x||x.k||!x.p||x.q>=TRIES||s.sends>=SENDS)return;
var now=Date.now(),since=x.q?now-x.w:-1,wait=x.q?(soon===2?BACK:soon?FORWARD:WAIT)[x.q-1]:0;
if(now-x.b>HELD){delete x.p;x.q=TRIES;put(v);return}
if(offline()&&x.q>=(soon?2:1)){retry(RECHECK);return}
if(since>=0&&since<wait){retry(wait-since,soon);return}
clearTimeout(s.retry);s.retry=0;
x.q=(x.q||0)+1;x.w=now;put(v);
var m=message(x,[x.p]);m.deletionKey=v.key;
try{
fetch(url('/events'),{method:'POST',body:JSON.stringify(m),keepalive:true,credentials:'omit',headers:{'Content-Type':'text/plain'}})
.then(function(r){if(r.ok)registered(x.r)},function(){});
}catch(e){}
if(x.q<TRIES)retry(WAIT[x.q-1]);
};
var registered=function(r){
if(offline())s.lies=true;
var v=held(),x=v&&v.visit;
if(!x||x.r!==r||x.k)return;
x.k=1;delete x.p;delete x.q;delete x.w;put(v);
if(s.held)flush();
};
var rest=function(ms){s.held=true;clearTimeout(s.timer);s.timer=setTimeout(flush,ms)};
/* The next events of one visit, taken from the list. */
var take=function(v,q){
var x=q[0].x,l=[];
while(q.length&&q[0].x.r===x.r&&l.length<BATCH)l.push(q.shift());
return {l:l,body:JSON.stringify(message(v.visit&&v.visit.r===x.r?v.visit:x,l.map(function(i){return i.e})))};
};
/* One message at a time. Whether it arrived is all that can be known: if not, its events go back to
   where they were, unless consent ended meanwhile (stop makes a new queue). */
var send=function(v,q){
var t=take(v,q);
s.air=t.l;s.at=steady();
var done=function(ok){
if(s.air!==t.l)return;
s.air=null;
if(s.queue!==q)return;
if(ok){s.fails=s.next=0;if(q.length)flush();return}
s.fails++;s.next=steady()+Math.min(5000*Math.pow(4,s.fails-1),320000);
q.unshift.apply(q,t.l);if(q.length>200)q.splice(0,q.length-200);
rest(s.next-steady());
};
try{fetch(url('/events'),{method:'POST',body:t.body,keepalive:true,mode:'no-cors',credentials:'omit',headers:{'Content-Type':'text/plain'}}).then(function(){done(true)},function(){done(false)})}catch(e){done(false)}
};
/* Sends what waits. leaving: 1 the page is hidden and may go on, 2 it closes. */
var flush=function(leaving){
clearTimeout(s.timer);s.timer=0;s.held=false;
var v=held(),q=s.queue;
if(!v)return;
while(q.length&&Date.now()-q[0].x.b-q[0].e.t>HELD)q.shift();
if(!q.length)return;
if(s.sends>=SENDS){s.queue=[];return}
/* Later events wait until the visitor's visit is registered: before, the server may not know them. */
var x=v.visit,waits=x&&!x.k&&x.p&&!(x.q>=TRIES);
if(!leaving){
if(waits){rest(5000);register();return}
if(s.air){s.held=true;return}
var ms=s.next-steady();
if(offline()||ms>0){rest(offline()?RECHECK:ms);return}
send(v,q);return;
}
/* As the page closes they go without an answer and without the key: the server keeps them if it
   knows the visitor. Where that is doubtful and the page may go on, a copy goes, once. */
var doubt=waits||offline()||s.fails>0,last=q[q.length-1].e.id,all=q.slice();
for(var i=0;i<q.length;i++)if(q[i].e.id===s.copied)all=q.slice(i+1);
if(leaving===1&&(offline()||!all.length)){rest(5000);return}
while(all.length&&s.sends<SENDS)post(take(v,all).body);
if(doubt){s.copied=last;rest(5000)}else s.queue=[];
};
var push=function(path){
var v=visit();if(!v)return;
var x=v.visit;x.n++;
var e={id:ref(),kind:'page',path:String(path||location.pathname).slice(0,2048),n:x.n,t:Math.max(0,x.l-x.b)};
/* The first event goes at once: a form can be tied only to a visit the server knows. */
if(x.n===1){x.p=e;put(v);register();if(s.queue.length&&!s.timer)rest(5000);return}
put(v);
if(s.queue.length>=200)s.queue.shift();
s.queue.push({x:x,e:e});
if(!x.k)register();
if(s.queue.length>=BATCH)flush();else if(!s.timer)s.timer=setTimeout(flush,5000);
};
var page=function(path){if(!s.consent)return;var p=path||location.pathname;if(p===s.path)return;s.path=p;push(p)};

/* Withdrawals and deletions are sent until the server confirms them, on later pages too. */
var notes=function(){var l=read(KEY()+':w');return (Array.isArray(l)?l:[]).concat(s.notes).filter(function(r,i,all){return valid(r,22)&&all.indexOf(r)===i}).slice(-20)};
var note=function(l){s.notes=l.length?(save(KEY()+':w',l)?[]:l):(drop(KEY()+':w'),[])};
var ask=function(path,body,done){
var end=function(ok){
s.busy--;if(ok)done();else later();
if(!s.busy&&s.more){s.more=false;settle()}
};
s.busy++;
try{
fetch(url(path),{method:'POST',body:JSON.stringify(body),keepalive:true,credentials:'omit',headers:{'Content-Type':'text/plain'}})
.then(function(r){end(r.ok)},function(){end(false)});
}catch(e){end(false)}
};
var later=function(){s.wait=Math.min(s.wait?s.wait*4:10000,600000);clearTimeout(s.again);s.again=setTimeout(settle,s.wait)};
var settle=function(){
if(!s.id)return;
if(s.busy){s.more=true;return}
clearTimeout(s.again);
var l=notes(),k=keys().filter(function(e){return e.p&&(!e.i||e.i===s.id)}).map(function(e){return e.k});
if(l.length)ask('/withdraw',{v:2,sessions:l},function(){note(notes().filter(function(r){return l.indexOf(r)<0}))});
if(k.length)ask('/forget',{v:2,keys:k},function(){keep(keys().filter(function(e){return k.indexOf(e.k)<0}))});
};

var grant=function(){
if(blocked()){deny();return}
if(s.consent||!s.id||!collects)return;
former();
var now=Date.now(),v=read(KEY());
if(!v||!valid(v.visitor,22)||!valid(v.key,43)||now-v.seen>VISITOR){retire(v,s.id);v={visitor:ref(),key:ref(32)}}
v.seen=now;s.visitor=v.visitor;s.consent=true;s.clock=now;s.steady=steady();
var saved=save(KEY(),v),there=read(KEY());
s.shared=!!there&&there.visitor===v.visitor;s.own=saved&&s.shared?null:v;
var x=v.visit;
/* This page was loaded, so there is a connection again. */
if(x&&x.p&&!x.k&&now-x.l<=IDLE)register(1);
s.path=null;page();
};
var end=function(){
if(!s.id)return;
var v=s.own||read(KEY()),x=v&&v.visit;
var others=s.left.concat(s.queue.concat(s.air||[]).map(function(i){return i.x.r})).filter(function(r){return !x||r!==x.r});
former();retire(v,s.id);stop();drop(KEY());
if(others.length)note(notes().concat(others));
if(x&&valid(x.r,22)&&Date.now()-x.l<CLOSED)note(notes().concat(x.r));
s.wait=0;
};
var deny=function(){end();settle()};
var forget=function(){
end();
if(!s.id)return;
var l=keys();
l.forEach(function(e){if(!e.i||e.i===s.id)e.p=1});
keep(l);settle();
};
/* For a form that is being sent now: which visit, when, and which one, in 22 characters. */
var session=function(){
if(!s.consent)return null;
var v=visit();if(!v||!s.shared)return null;
if(!v.visit.n){push();v=held();if(!v)return null}
register(1);flush();
var x=v.visit,t=Math.floor(Math.max(0,Date.now()-x.b)/100),made='';
for(var i=0;i<5;i++){made=DIGITS.charAt(t%64)+made;t=Math.floor(t/64)}
return x.r.slice(0,12)+made+ref().slice(0,5);
};
/* Another tab can withdraw at this very moment, and browsers take a little to tell this one. So the
   reference is given a moment later, if consent still stands then. */
var sure=function(done){
var r=session(),who=s.visitor;
if(!r){done(null);return}
setTimeout(function(){done(held()&&s.visitor===who?r:null)},LOOK);
};
var choose=function(granted){s.choice=granted;if(granted)grant();else deny()};
var call=function(command,value){
if(command==='init'){if(typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value)&&!s.id){s.id=value.toLowerCase();if(s.choice!==null)choose(s.choice);if(s.choice!==false)settle()}}
else if(command==='consent'){var choice=value&&typeof value==='object'?value.analytics:value;if(choice==='granted'||choice===true)choose(true);else if(choice==='denied'||choice===false)choose(false)}
else if(command==='page'){if(s.consent){s.path=null;page(typeof value==='string'?value.split(/[?#]/)[0]:null)}}
else if(command==='spa'){s.spa=value!==false}
else if(command==='session'){if(typeof value!=='function')return session();sure(value)}
else if(command==='forget')forget();
};
['pushState','replaceState'].forEach(function(name){
var original=history[name];
history[name]=function(){var result=original.apply(this,arguments);if(s.spa)setTimeout(function(){page()},0);return result};
});
w.addEventListener('popstate',function(){if(s.spa)page()});
w.addEventListener('storage',function(event){
if(!s.consent||!s.shared||(event.key!==null&&event.key!==KEY()))return;
var v=read(KEY());
if(event.newValue===null||!v){
/* This tab may have written the record back at the very moment another one cleared it. */
if(v&&v.visitor===s.visitor)drop(KEY());
stop();
}
});
w.addEventListener('online',function(){
s.lies=false;s.wait=0;settle();register(2);
if(s.fails)s.next=Math.min(s.next,s.at+BACK[Math.min(s.fails,4)-1]);
flush();
});
w.addEventListener('offline',function(){s.lies=false});
d.addEventListener('visibilitychange',function(){if(d.visibilityState==='hidden')flush(1)});
w.addEventListener('pagehide',function(){flush(2)});
w.addEventListener('message',function(event){
var data=event.data;
if(event.origin!==origin||!data||(data.type!=='nithly:form-ready'&&data.type!=='nithly:form-sending'))return;
var frames=d.querySelectorAll('iframe[data-nithly-form]');
for(var i=0;i<frames.length;i++){
if(frames[i].contentWindow===event.source){
var form=event.source;
if(data.type==='nithly:form-ready')form.postMessage({type:'nithly:answers'},origin);
else sure(function(r){form.postMessage({type:'nithly:session',id:data.id,session:r},origin)});
return;
}
}
});
w.__nithlyAnalytics={session:session};
s.arrival=here();
var queued=(w.nithly&&w.nithly.q)||[];
w.nithly=function(){return call.apply(null,arguments)};
if(tag)call('init',tag.getAttribute('data-tracking-id'));
for(var i=0;i<queued.length;i++)call.apply(null,queued[i]);
})();
`.trim();

export const trackerAsset = (formsOrigin: string, collects = true) => {
  const body = trackerScript(formsOrigin, collects);
  return {
    path: trackerPath,
    body,
    etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`,
  };
};

/**
 * The script's route on the public host. The address stays the same for the snippets businesses
 * paste; a day's caching lets fixes reach their visitors soon. The one served while analytics is
 * off collects nothing, and is kept for minutes, so turning analytics on is noticed.
 */
export const trackerRoutes = (config: Config): Router => {
  const router = express.Router();
  if (!config.surfaces.public) {
    return router;
  }
  const { enabled } = config.analytics;
  const asset = trackerAsset(config.surfaces.public.origin, enabled);
  router.get(trackerPath, (_request, response) => {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.setHeader('Cache-Control', `public, max-age=${enabled ? 86_400 : 300}`);
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    response.setHeader('ETag', asset.etag);
    response.send(asset.body);
  });
  return router;
};
