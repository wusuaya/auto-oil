/* Exercise the shipped controller and chart locally, with stand-ins for DOM and Streamlit. */
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');
const root = path.resolve(__dirname, '../src/auto_oil/chart_frontend');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');
const html = read('index.html');
const noop = () => {};
const ctx = new Proxy({measureText:t => ({width:String(t).length * 6})}, {
  get: (obj, key) => obj[key] || noop,
});
function el() {
  return {
    style:{}, dataset:{}, listeners:{}, value:'', classList:{toggle:noop,add:noop},
    close(){this.open = false;}, showModal(){this.open = true;}, focus:noop,
    getContext:() => ctx, getBoundingClientRect:() => ({left:0,top:0}),
    addEventListener(k, f){this.listeners[k] = f;}, setAttribute:noop, hasAttribute:()=>false,
    append:noop, replaceChildren:noop, setPointerCapture:noop, get valueAsNumber(){return +this.value;},
    checkValidity(){return this.valueAsNumber > 0;},
  };
}
const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map(m => m[1]);
assert.equal(new Set(ids).size, ids.length);
const nodes = Object.fromEntries(ids.map(id => [id, el()]));
const $ = id => {assert(nodes[id], 'missing #' + id); return nodes[id];};
const groups = {};
for (const m of html.matchAll(/data-(period|main|sub|qty)="([^"]+)"/g)) {
  const b = el();
  b.dataset[m[1]] = m[2];
  (groups['[data-' + m[1] + ']'] ??= []).push(b);
}
const dialogs = [...html.matchAll(/<dialog id="([^"]+)"/g)].map(m => $(m[1]));
groups.dialog = dialogs;
const document = Object.assign(el(), {
  getElementById:$, createElement:el, createElementNS:el, hidden:false,
  querySelectorAll:selector => selector === 'dialog[open]' ? dialogs.filter(d => d.open) : groups[selector] || [],
});
const canvas = $('chart');
canvas.clientWidth = 390;
canvas.clientHeight = 361;
$('speed').value = 1;
const messages = [], timers = new Map(), frames = new Map();
let id = 0;
const parent = {postMessage:m => messages.push(m)};
Object.defineProperty(parent, 'visualViewport', {get(){throw Error('cross-origin access');}});
const sandbox = Object.assign(el(), {
  document, parent, innerHeight:844, crypto, performance,
  ResizeObserver:class {observe(){}},
  setTimeout(fn, ms){timers.set(++id, {fn, ms}); return id;},
  clearTimeout:key => timers.delete(key),
  requestAnimationFrame(fn){frames.set(++id, fn); return id;},
  cancelAnimationFrame:key => frames.delete(key),
});
sandbox.window = sandbox;
const env = vm.createContext(sandbox);
for (const name of ['indicators.js','terminal.js','records.js','mobile.js']) {
  vm.runInContext(read(name), env, {filename:name});
}
const draw = () => {for (const [k, fn] of frames) {frames.delete(k); fn();}};
function runTimer(test) {
  const entry = [...timers].find(([,v]) => test(v.ms));
  assert(entry, 'timer missing');
  timers.delete(entry[0]);
  entry[1].fn();
}
for (const height of [844,667,568,600,844]) {
  sandbox.innerHeight = height;
  sandbox.listeners.resize();
  assert.equal(messages.at(-1).height, height);
  const count = messages.length;
  for (let i=0; i<5; i++) sandbox.listeners.resize();
  assert.equal(messages.length, count, 'height feedback loop');
}
assert.equal(messages[0].type, 'streamlit:componentReady');
const sent = () => messages.at(-1).value;
const render = args => sandbox.listeners.message({source:parent, data:{type:'streamlit:render',args}});
const bars = Array.from({length:110}, (_,i) => ({
  t:'2025-01-06 ' + (i<60?'09:':'10:') + String(i%60).padStart(2,'0'),
  o:510,h:512,l:509,c:511,v:i+5,
}));
const initial = {
  version:'s.5.0', period:5, session_id:'s', base:null, rows:bars, size:bars.length,
  state:{cursor:0,ack:null,finished:false,time:bars.at(-1).t,price:511,progress:0,net_pnl:0,pnl:0,returns:0,
    long:0,short:0,close_long:0,close_short:0,spec:{tick_size:0.1,slippage_ticks:1},
    positions:[],orders:[],fills:[],pending_count:0,cash:10000,equity:10000,available:10000,margin:0,fees:0},
};
render(initial);
assert.equal($('nextText').textContent, '补齐本根');
assert.equal($('price').textContent, '511.0');
assert.equal($('longPrice').textContent, '511.1');
assert.equal($('close_long').disabled, true);
const count = +canvas.dataset.visibleCount;
$('zin').onclick();
draw();
assert(+canvas.dataset.visibleCount < count);
for (const main of groups['[data-main]']) {
  main.onclick();
  for (const sub of groups['[data-sub]']) {sub.onclick(); draw();}
}
const patch = (cursor, rows, delta = {}) => ({
  ...initial, version:'s.5.' + cursor,base:sent().version,rows,
  state:{...initial.state,cursor,ack:sent().id,complete:true,...delta},
});
groups['[data-qty]'][2].onclick();
$('open_long').onclick();
assert.equal(sent().qty, 3);
assert.equal(sent().action,'open_long');
const orderId = sent().id;
$('open_long').onclick();
assert.equal(sent().id, orderId, 'double tap must not submit twice');
render(patch(0, [], {long:3,close_long:3}));
assert.equal($('close_long').disabled, false);
$('next').onclick();
const closed = {...bars.at(-1),c:510};
render(patch(1,[closed],{price:510}));
assert.equal($('qc').textContent,'510.0');
assert.equal($('nextText').textContent,'下一根');
$('next').onclick();
const next = {...closed,t:'2025-01-06 11:00',c:512};
render(patch(6,[closed,next],{price:512}));
assert.equal(canvas.dataset.rightTime,next.t);
assert.equal($('diff').textContent,'+2.0');
assert(+canvas.dataset.visibleCount < count);
$('play').onclick();
const pointer = {button:0,pointerId:1,pointerType:'touch',clientX:140,clientY:40};
canvas.listeners.pointerdown(pointer);
runTimer(ms => ms === 350);
canvas.listeners.pointerup({...pointer,type:'pointerup'});
draw();
assert.equal($('playText').textContent,'播放');
assert.equal($('latest').hidden,false);
assert.equal($('open_long').disabled,true);
assert.equal($('price').textContent,'512.0');
$('latest').onclick(); draw();
assert.equal($('open_long').disabled,false);
$('order').onclick();
$('limitMode').onclick();
$('minus').onclick();
$('applyOrder').onclick();
$('open_short').onclick();
assert.equal(sent().limit,511.9);
render(patch(6,[]));
$('play').onclick();
runTimer(ms => ms <= 1000);
assert.equal(sent().action,'tick');
document.hidden = true;
document.listeners.visibilitychange();
assert.equal($('playText').textContent,'播放');
document.hidden = false;
render(patch(6,[]));
$('play').onclick();
runTimer(ms => ms <= 1000);
$('open_short').onclick();
assert.equal(sent().action,'tick','trades must not race a pending tick');
render(patch(8,[next],{price:512}));
assert($('confirmSheet').open);
assert.match($('question').textContent,/开空 3 手/);
$('accept').onclick();
assert.equal(sent().action,'open_short');
assert.equal(sent().cursor,8);
assert.equal(sent().limit,511.9);
render({...patch(9,[next]), base:'missing'});
assert.equal(sent().action,'sync');
render({...initial,state:{...initial.state,ack:sent().id}});
$('records').onclick();
assert.equal(sent().action,'records');
assert($('recordsSheet').open);
render(patch(0,[],{curve:[['09:00',10000]]}));
$('recordsSheet').close();
$('next').onclick();
render(patch(4,[closed],{finished:true}));
assert($('finishSheet').open);
assert($('open_short').disabled);
$('again').onclick();
assert($('confirmSheet').open);
$('accept').onclick();
assert.equal(sent().action,'restart');
render({...initial,session_id:'r',version:'r.5.0',state:{...initial.state,ack:sent().id}});
assert(!$('finishSheet').open);
assert.equal($('orderText').textContent,'市价');
console.log('Controller passed: viewport messages, chart/indicator events, price patches, orders, pause, resync, finish and restart');
