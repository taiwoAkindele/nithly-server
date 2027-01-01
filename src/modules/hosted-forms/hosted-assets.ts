import { createHash } from 'node:crypto';

/**
 * The hosted form page's own stylesheet and script, and the script a website adds beside an
 * embedded form. They are small enough to keep here, which keeps them in the build without a
 * bundler; their sizes are measured by the tests.
 *
 * The page works without the script. With it, the page moves focus to the problems or the
 * confirmation after a post, stops a second submit while the first is sending, and, inside an
 * iframe, tells the website how tall it is (only a number: never an answer).
 *
 * An embedded form that is being sent asks its page which visit it belongs to, if the page's
 * tracking script has said that it answers. The page reads the visitor's consent at that moment.
 * Without an answer in time the response goes without one: it never waits for analytics.
 * A form on its own page has nobody to ask, and takes nothing from its address.
 *
 * What the script focuses (the heading, the problems, the notice) isn't in the Tab order, so it
 * shows no ring, as on the dashboard; every control keeps its own.
 */

const stylesheet = `
:root{color-scheme:light;--text:#1d2433;--muted:#5b6475;--line:#d5dae3;--field:#767f92;--accent:#1f4fd1;--danger:#b42318;--surface:#fff;--page:#f4f6f9;font-family:system-ui,-apple-system,"Segoe UI",Roboto,sans-serif;line-height:1.5;color:var(--text)}
*{box-sizing:border-box}
body{margin:0;background:var(--page)}
body.embedded{background:transparent}
.page{max-width:40rem;margin:0 auto;padding:2rem 1rem}
.embedded .page{padding:.5rem}
.card{background:var(--surface);border:1px solid var(--line);border-radius:.5rem;padding:1.5rem}
h1{font-size:1.5rem;line-height:1.25;margin:0 0 .5rem}
h2{font-size:1.125rem;margin:0 0 .5rem}
p{margin:0}
.intro,.hint,.privacy{color:var(--muted)}
.intro{margin-bottom:1.5rem;white-space:pre-line}
form{display:grid;gap:1.5rem}
.field{display:grid;gap:.5rem;border:0;margin:0;padding:0;min-width:0}
label,legend{font-weight:600}
legend{padding:0;margin-bottom:.5rem}
.optional{font-weight:400;color:var(--muted)}
.hint{font-size:.9375rem}
input[type=text],input[type=email],input[type=tel],textarea{width:100%;font:inherit;color:inherit;background:var(--surface);border:1px solid var(--field);border-radius:.375rem;padding:.625rem .75rem;min-height:2.75rem}
textarea{min-height:8rem;resize:vertical}
.choice{display:flex;gap:.75rem;align-items:flex-start;font-weight:400;padding:.25rem 0}
.choice input{width:1.25rem;height:1.25rem;margin:.125rem 0 0;flex:none;accent-color:var(--accent)}
.invalid input[type=text],.invalid input[type=email],.invalid input[type=tel],.invalid textarea{border-color:var(--danger);border-width:2px}
.error{color:var(--danger);font-weight:600}
:focus-visible{outline:3px solid var(--accent);outline-offset:2px}
[data-focus]:focus-visible{outline:none}
.summary,.notice{border:2px solid var(--danger);border-radius:.5rem;padding:1rem;margin-bottom:1.5rem}
.notice{border-color:var(--accent)}
.summary ul{margin:.5rem 0 0;padding-left:1.25rem}
.summary a{color:var(--danger);font-weight:600}
a{color:var(--accent)}
.privacy{font-size:.875rem;white-space:pre-line;margin-top:-.75rem}
button{font:inherit;font-weight:600;color:#fff;background:var(--accent);border:0;border-radius:.375rem;padding:.75rem 1.5rem;min-height:2.75rem;cursor:pointer;justify-self:start}
button[aria-disabled=true]{opacity:.7;cursor:progress}
.trap{position:absolute;left:-10000px;width:1px;height:1px;overflow:hidden}
.visually-hidden{position:absolute;width:1px;height:1px;overflow:hidden;clip:rect(0 0 0 0);white-space:nowrap}
@media (prefers-reduced-motion:reduce){*{scroll-behavior:auto!important;transition:none!important}}
@media (forced-colors:active){button{border:1px solid}}
`.trim();

/** How long a form that is being sent waits for its page. The page's script answers at once. */
export const visitAnswerMs = 400;

const script = `
(function(){
var form=document.querySelector('form[data-form]');
var embedded=window.parent!==window,answers=false,asked=0,waiting=false;
var visit=form&&form.querySelector('[data-session]');
var send=function(id,session){
if(!waiting||id!==asked)return;
waiting=false;visit.value=session;
HTMLFormElement.prototype.submit.call(form);
};
if(form){
form.addEventListener('submit',function(event){
if(form.getAttribute('data-sending')){event.preventDefault();return}
form.setAttribute('data-sending','true');
var button=form.querySelector('button[type=submit]');
if(button){button.setAttribute('aria-disabled','true');button.textContent='Sending…'}
if(!visit)return;
visit.value='';
if(!embedded||!answers)return;
event.preventDefault();
var id=++asked;
waiting=true;
setTimeout(function(){send(id,'')},${String(visitAnswerMs)});
window.parent.postMessage({type:'nithly:form-sending',id:id},'*');
});
window.addEventListener('pageshow',function(){
form.removeAttribute('data-sending');
var button=form.querySelector('button[type=submit]');
if(button){button.removeAttribute('aria-disabled');button.textContent=button.getAttribute('data-label')||button.textContent}
});
}
var target=document.querySelector('[data-focus]');
if(target){target.focus()}
if(/(?:^#|&)nithly_s=/.test(location.hash))history.replaceState(null,'',location.pathname+location.search);
if(embedded&&form){
window.addEventListener('message',function(event){
if(event.source!==window.parent||!event.data)return;
var data=event.data;
if(data.type==='nithly:answers')answers=true;
if(data.type==='nithly:session')send(data.id,/^[A-Za-z0-9_-]{22}$/.test(data.session||'')?data.session:'');
});
var ready=function(){window.parent.postMessage({type:'nithly:form-ready'},'*')};
ready();
/* The page's script may have come after the form. */
form.addEventListener('focusin',function(){if(!answers)ready()});
}
if(embedded&&typeof ResizeObserver==='function'){
var last=0;
var report=function(){
var height=Math.ceil(document.documentElement.getBoundingClientRect().height);
if(height!==last){last=height;window.parent.postMessage({type:'nithly:form-height',height:height},'*')}
};
new ResizeObserver(report).observe(document.documentElement);
report();
}
})();
`.trim();

/**
 * Sizes embedded forms to fit. A message is used only if it comes from the forms origin and from
 * the window of one of the page's form frames, and only as a bounded number.
 */
const embedScript = (formsOrigin: string) =>
  `
(function(){
if(window.__nithlyFormsEmbed)return;
window.__nithlyFormsEmbed=true;
var origin=${JSON.stringify(formsOrigin)};
window.addEventListener('message',function(event){
if(event.origin!==origin)return;
var data=event.data;
if(!data||data.type!=='nithly:form-height'||typeof data.height!=='number'||!isFinite(data.height))return;
var frames=document.querySelectorAll('iframe[data-nithly-form]');
for(var index=0;index<frames.length;index++){
if(frames[index].contentWindow===event.source){
frames[index].style.height=Math.min(Math.max(Math.round(data.height),120),20000)+'px';
}
}
});
})();
`.trim();

const hash = (content: string) =>
  createHash('sha256').update(content).digest('base64url').slice(0, 12);

/** Where the hosted page for a form lives on the public host. */
export const formPagePath = (publicId: string) => `/f/${encodeURIComponent(publicId)}`;
/** The embed script's address stays the same, so the code websites paste keeps working. */
export const embedScriptPath = '/assets/forms/embed.js';

export type Asset = {
  path: string;
  contentType: string;
  body: string;
  /** Versioned assets never change at their address; the embed script can. */
  cacheControl: string;
  /** Read by other sites' pages: only the embed script. */
  crossOrigin: boolean;
};

export const hostedAssets = (formsOrigin: string) => {
  const immutable = 'public, max-age=31536000, immutable';
  const style: Asset = {
    path: `/assets/forms/form.${hash(stylesheet)}.css`,
    contentType: 'text/css; charset=utf-8',
    body: stylesheet,
    cacheControl: immutable,
    crossOrigin: false,
  };
  const behaviour: Asset = {
    path: `/assets/forms/form.${hash(script)}.js`,
    contentType: 'text/javascript; charset=utf-8',
    body: script,
    cacheControl: immutable,
    crossOrigin: false,
  };
  const embed: Asset = {
    path: embedScriptPath,
    contentType: 'text/javascript; charset=utf-8',
    body: embedScript(formsOrigin),
    cacheControl: 'public, max-age=3600',
    crossOrigin: true,
  };
  return { style, script: behaviour, embed, all: [style, behaviour, embed] };
};

export type HostedAssets = ReturnType<typeof hostedAssets>;
