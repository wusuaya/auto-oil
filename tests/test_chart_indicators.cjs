const assert = require('node:assert/strict');
const I = require('../src/auto_oil/chart_frontend/indicators.js');
const flat = Array.from({length:100},(_,i)=>({t:String(i),o:100,h:100,l:100,c:100,v:20}));
const f=I.calculate(flat);
assert.equal(f.MA20[18],null);assert.equal(f.MA20[19],100);
assert.equal(f.MID[99],100);assert.equal(f.UPPER[99],100);assert.equal(f.LOWER[99],100);
assert.equal(f.DIF[99],0);assert.equal(f.DEA[99],0);assert.equal(f.MACD[99],0);
assert.equal(f.K[99],50);assert.equal(f.D[99],50);assert.equal(f.J[99],50);
assert.equal(f.RSI6[99],50);assert.equal(f.CCI[99],0);assert.equal(f.WR[99],50);
const rising=flat.map((r,i)=>({...r,c:100+i,h:101+i,l:99+i}));
const a=I.calculate(rising),prefix=I.calculate(rising.slice(0,60));
for(const k of Object.keys(a))assert.deepEqual(a[k].slice(0,60),prefix[k],k+' must be causal');
assert.equal(a.RSI6[99],100);assert(a.DIF[99]>0);
assert(Math.abs(a.MACD[99]-2*(a.DIF[99]-a.DEA[99]))<1e-12);
assert.deepEqual(I.sma([1,2,3,4],3),[null,null,2,3]);
assert.deepEqual(I.ema([1,3,2],3),[1,2,2]);
const changed=I.calculate(rising,{...I.defaults,ma:[2,3,4,5],boll:[2,2]});
assert.equal(changed.MA2[1],100.5);assert.equal(changed.UPPER[1],101.5);

const mixed = flat.map((row, i) => {
  const c = 500 + 12 * Math.sin(i / 7) + Math.cos(i);
  return { ...row, c, h: c + i % 3, l: c - 0.2, v: i % 15 };
});
const custom = {
  ma: [2, 5, 9, 16], ema: [3, 6], boll: [6, 2.5], macd: [2, 9, 3],
  kdj: [5, 2, 2], rsi: [3, 7, 9], wr: [7], cci: [8],
};
for (const params of [I.defaults, custom]) {
  const mains = {
    MA: params.ma.map(period => 'MA' + period),
    EXPMA: params.ema.map(period => 'EMA' + period),
    BOLL: ['MID', 'UPPER', 'LOWER'],
    NONE: [],
  };
  const subs = {
    MACD: ['DIF', 'DEA', 'MACD'],
    KDJ: ['K', 'D', 'J'],
    RSI: params.rsi.map(period => 'RSI' + period),
    WR: ['WR'],
    CCI: ['CCI'],
    VOL: ['VOL', 'VMA5', 'VMA10'],
  };
  for (const sample of [[], mixed.slice(0, 2), mixed]) {
    const all = I.calculate(sample, params);
    for (const [main, overlays] of Object.entries(mains)) {
      for (const [sub, oscillators] of Object.entries(subs)) {
        const selected = I.calculate(sample, params, { main, sub });
        const expected = Object.fromEntries([...overlays, ...oscillators].map(k => [k, all[k]]));
        assert.deepEqual(selected, expected, main + ' / ' + sub);
      }
    }
  }
}
// A price-only calculation must work without access to other indicator settings
// or fields. This also detects implementations that filter after computing all.
const prices = mixed.map(({ c }) => ({ c }));
const priceParams = { ma: custom.ma, macd: custom.macd };
const chosen = { main: 'MA', sub: 'MACD' };
assert.deepEqual(I.calculate(prices, priceParams, chosen), I.calculate(mixed, custom, chosen));
console.log('Indicators passed: formulas, warmup, causality, 24 chart pairs × 2 parameter sets');
