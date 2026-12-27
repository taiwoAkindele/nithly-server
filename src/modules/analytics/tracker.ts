import { createHash } from 'node:crypto';
import express, { type Router } from 'express';
import type { Config } from '../../config/config.js';

/**
 * The tracking script businesses add to their websites, and its address on the public host. It
 * is written by hand, without a build step or dependencies, like the embed script; its size is
 * measured by the tests (budget 10 kB gzip).
 *
 * Until the business's consent tool calls `nithly('consent', 'granted')` (or
 * `nithly('consent', { analytics: true })`, for tools with consent categories), it sends nothing and
 * stores nothing. Global Privacy Control and automated browsers count as no consent. Withdrawal
 * clears its storage and queue, stops, and asks the server to delete the browser's visits.
 * It never reads forms, page content, cookies, or any address part but the path and the five
 * campaign tags.
 */
export const trackerPath = '/assets/analytics/v1.js';

const trackerScript = (formsOrigin: string) =>
  `
(function(){
'use strict';
var w=window,d=document,n=navigator;
if(w.__nithlyAnalytics)return;
var origin=${JSON.stringify(formsOrigin)};
var KEY='nithly:v1',SKEY='nithly:v1:s',IDLE=1800000,VISITOR=15811200000,BATCH=20,SENDS=50,DAY=86400000;
var s={id:null,consent:false,spa:true,queue:[],sends:0,visitor:null,session:null,started:0,start:null,path:null,timer:0};
var blocked=function(){return n.globalPrivacyControl===true||n.webdriver===true};
var ref=function(){var b=new Uint8Array(16),t='';crypto.getRandomValues(b);for(var i=0;i<16;i++)t+=String.fromCharCode(b[i]);return btoa(t).replace(/\\+/g,'-').replace(/\\//g,'_').replace(/=+$/,'')};
var read=function(store,key){try{var v=w[store].getItem(key);return v?JSON.parse(v):null}catch(e){return null}};
var save=function(store,key,value){try{w[store].setItem(key,JSON.stringify(value))}catch(e){}};
var clear=function(){try{w.localStorage.removeItem(KEY)}catch(e){}try{w.sessionStorage.removeItem(SKEY)}catch(e){}};
var tags=function(){var q=new URLSearchParams(location.search),t={},k=0;['source','medium','campaign','content','term'].forEach(function(name){var v=q.get('utm_'+name);if(v){t[name]=v.slice(0,200);k++}});return k?t:null};
var referrer=function(){try{if(!d.referrer)return null;var h=new URL(d.referrer).hostname;return h===location.hostname?null:h}catch(e){return null}};
var device=function(){var x=Math.min(screen.width||0,w.innerWidth||screen.width||0);return x<768?'mobile':x<1024?'tablet':'desktop'};
var visit=function(){
var now=Date.now(),v=read('localStorage',KEY);
if(!v||!v.visitor||now-v.seen>VISITOR)v={visitor:ref()};
v.seen=now;save('localStorage',KEY,v);s.visitor=v.visitor;
var t=tags(),campaign=t?JSON.stringify(t):'',x=read('sessionStorage',SKEY);
if(!x||!x.session||now-x.last>IDLE||(campaign&&campaign!==x.campaign)){
x={session:ref(),campaign:campaign,started:now};
s.start={landingPath:location.pathname.slice(0,2048),device:device()};
var r=referrer();if(r)s.start.referrer=r;if(t)s.start.utm=t;
}
x.last=now;save('sessionStorage',SKEY,x);s.session=x.session;s.started=x.started;
};
var post=function(path,body){
var url=origin+'/api/v1/public/analytics/'+encodeURIComponent(s.id)+path;
try{if(n.sendBeacon&&n.sendBeacon(url,body))return}catch(e){}
try{fetch(url,{method:'POST',body:body,keepalive:true,mode:'no-cors',credentials:'omit',headers:{'Content-Type':'text/plain'}})}catch(e){}
};
var flush=function(){
clearTimeout(s.timer);s.timer=0;
while(s.consent&&s.queue.length&&s.sends<SENDS){
var batch={v:1,visitor:s.visitor,session:s.session,events:s.queue.splice(0,BATCH)};
if(s.start){batch.start=s.start;s.start=null}
s.sends++;post('/events',JSON.stringify(batch));
}
};
var push=function(kind,path){
if(!s.consent||!s.id)return;
visit();
s.queue.push({id:ref(),kind:kind,path:String(path||location.pathname).slice(0,2048),t:Math.max(0,Math.min(Date.now()-s.started,DAY))});
if(s.queue.length>=BATCH)flush();else if(!s.timer)s.timer=setTimeout(flush,5000);
};
var page=function(path){var p=path||location.pathname;if(p===s.path)return;s.path=p;push('page',p)};
var grant=function(){if(blocked()){deny();return}if(s.consent)return;s.consent=true;s.path=null;page()};
var deny=function(){
var v=read('localStorage',KEY);
s.consent=false;s.queue=[];clearTimeout(s.timer);s.timer=0;s.start=null;s.session=null;s.visitor=null;
clear();
if(v&&v.visitor&&s.id)post('/forget',JSON.stringify({v:1,visitor:v.visitor}));
};
var session=function(){if(!s.consent||!s.id)return null;visit();return s.session};
var call=function(command,value){
if(command==='init'){if(typeof value==='string'&&/^[0-9a-f-]{36}$/i.test(value)&&!s.id){s.id=value;if(s.consent){s.path=null;page()}}}
else if(command==='consent'){var choice=value&&typeof value==='object'?value.analytics:value;if(choice==='granted'||choice===true)grant();else if(choice==='denied'||choice===false)deny()}
else if(command==='page'){if(s.consent){s.path=null;page(typeof value==='string'?value:null)}}
else if(command==='spa'){s.spa=value!==false}
else if(command==='session'){var r=session();if(typeof value==='function')value(r);return r}
};
['pushState','replaceState'].forEach(function(name){
var original=history[name];
history[name]=function(){var result=original.apply(this,arguments);if(s.spa)setTimeout(function(){page()},0);return result};
});
w.addEventListener('popstate',function(){if(s.spa)page()});
d.addEventListener('visibilitychange',function(){if(d.visibilityState==='hidden')flush()});
w.addEventListener('pagehide',flush);
d.addEventListener('click',function(event){
var a=event.target&&event.target.closest&&event.target.closest('a[href]');
if(!a)return;
try{var url=new URL(a.href);if(url.origin!==origin||url.pathname.indexOf('/f/')!==0)return;var r=session();if(r){url.hash='nithly_s='+r;a.href=url.href}}catch(e){}
},true);
w.addEventListener('message',function(event){
if(event.origin!==origin||!event.data||event.data.type!=='nithly:form-ready')return;
var frames=d.querySelectorAll('iframe[data-nithly-form]');
for(var i=0;i<frames.length;i++){
if(frames[i].contentWindow===event.source){
var r=session();if(r){push('form_view',location.pathname);event.source.postMessage({type:'nithly:session',session:r},origin)}
}
}
});
w.__nithlyAnalytics={session:session};
var queued=(w.nithly&&w.nithly.q)||[];
w.nithly=function(){return call.apply(null,arguments)};
for(var i=0;i<queued.length;i++)call.apply(null,queued[i]);
})();
`.trim();

export const trackerAsset = (formsOrigin: string) => {
  const body = trackerScript(formsOrigin);
  return {
    path: trackerPath,
    body,
    etag: `"${createHash('sha256').update(body).digest('base64url').slice(0, 16)}"`,
  };
};

/**
 * The script's route on the public host. The address stays the same for the snippets businesses
 * paste; a day's caching lets fixes reach their visitors soon.
 */
export const trackerRoutes = (config: Config): Router => {
  const router = express.Router();
  if (!config.analytics.enabled || !config.surfaces.public) {
    return router;
  }
  const asset = trackerAsset(config.surfaces.public.origin);
  router.get(trackerPath, (_request, response) => {
    response.setHeader('Content-Type', 'text/javascript; charset=utf-8');
    response.setHeader('Cache-Control', 'public, max-age=86400');
    response.setHeader('Cross-Origin-Resource-Policy', 'cross-origin');
    response.setHeader('ETag', asset.etag);
    response.send(asset.body);
  });
  return router;
};
