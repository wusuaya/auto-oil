/* All windows end at the current candle. No lookahead or external services. */
(function (root) {
  'use strict';

  const defaults = {
    ma: [5, 10, 20, 60],
    boll: [20, 2],
    ema: [12, 50],
    macd: [12, 26, 9],
    kdj: [9, 3, 3],
    rsi: [6, 12, 24],
    wr: [14],
    cci: [14],
  };

  function sma(values, period) {
    let sum = 0;
    return values.map((value, i) => {
      sum += value;
      if (i >= period) sum -= values[i - period];
      return i >= period - 1 ? sum / period : null;
    });
  }

  function ema(values, period) {
    let last = values[0];
    return values.map((value, i) => {
      if (i) last += (value - last) * 2 / (period + 1);
      return last;
    });
  }

  function cnSma(values, period, seed) {
    let last = seed ?? values[0] ?? 0;
    return values.map(value => {
      last = (value + (period - 1) * last) / period;
      return last;
    });
  }

  function bollinger(close, [period, factor]) {
    const MID = sma(close, period);
    const width = MID.map((mean, i) => {
      if (mean === null) return null;
      let squares = 0;
      for (let j = i - period + 1; j <= i; j++) squares += (close[j] - mean) ** 2;
      return factor * Math.sqrt(squares / period);
    });
    return {
      MID,
      UPPER: MID.map((mean, i) => mean === null ? null : mean + width[i]),
      LOWER: MID.map((mean, i) => mean === null ? null : mean - width[i]),
    };
  }

  function macd(close, [short, long, signal]) {
    const fast = ema(close, short);
    const slow = ema(close, long);
    const DIF = fast.map((value, i) => value - slow[i]);
    const DEA = ema(DIF, signal);
    const MACD = DIF.map((value, i) => 2 * (value - DEA[i]));
    return { DIF, DEA, MACD };
  }

  function priceRange(rows, i, period) {
    let high = -Infinity;
    let low = Infinity;
    for (let j = Math.max(0, i - period + 1); j <= i; j++) {
      high = Math.max(high, rows[j].h);
      low = Math.min(low, rows[j].l);
    }
    return { high, low };
  }

  function kdj(rows, [period, smoothK, smoothD]) {
    const rsv = rows.map((row, i) => {
      const { high, low } = priceRange(rows, i, period);
      return high === low ? 50 : 100 * (row.c - low) / (high - low);
    });
    const K = cnSma(rsv, smoothK, 50);
    const D = cnSma(K, smoothD, 50);
    return { K, D, J: K.map((value, i) => 3 * value - 2 * D[i]) };
  }

  function rsi(close, periods) {
    const result = {};
    const delta = close.map((value, i) => i ? value - close[i - 1] : 0);
    const gains = delta.map(value => Math.max(value, 0));
    const moves = delta.map(Math.abs);
    for (const period of periods) {
      const up = cnSma(gains, period, 0);
      const total = cnSma(moves, period, 0);
      result['RSI' + period] = up.map((value, i) => total[i] ? 100 * value / total[i] : 50);
    }
    return result;
  }

  function williams(rows, period) {
    return rows.map((row, i) => {
      if (i < period - 1) return null;
      const { high, low } = priceRange(rows, i, period);
      return high === low ? 50 : 100 * (high - row.c) / (high - low);
    });
  }

  function cci(rows, period) {
    const typical = rows.map(row => (row.h + row.l + row.c) / 3);
    const average = sma(typical, period);
    return typical.map((value, i) => {
      if (average[i] === null) return null;
      let sum = 0;
      for (let j = i - period + 1; j <= i; j++) sum += Math.abs(typical[j] - average[i]);
      const deviation = sum / period;
      return deviation ? (value - average[i]) / (0.015 * deviation) : 0;
    });
  }

  // Omit selection for the complete indicator set. The chart supplies the
  // visible pair to avoid calculating unused series on every replay step.
  function calculate(rows, p = defaults, selection) {
    const out = {};
    const { main, sub } = selection ?? {};
    const all = selection == null;
    const close = rows.map(row => row.c);
    if (all || main === 'MA') {
      for (const period of p.ma) out['MA' + period] = sma(close, period);
    }
    if (all || main === 'EXPMA') {
      for (const period of p.ema) out['EMA' + period] = ema(close, period);
    }
    if (all || main === 'BOLL') Object.assign(out, bollinger(close, p.boll));
    if (all || sub === 'MACD') Object.assign(out, macd(close, p.macd));
    if (all || sub === 'KDJ') Object.assign(out, kdj(rows, p.kdj));
    if (all || sub === 'RSI') Object.assign(out, rsi(close, p.rsi));
    if (all || sub === 'WR') out.WR = williams(rows, p.wr[0]);
    if (all || sub === 'CCI') out.CCI = cci(rows, p.cci[0]);
    if (all || sub === 'VOL') {
      out.VOL = rows.map(row => row.v);
      out.VMA5 = sma(out.VOL, 5);
      out.VMA10 = sma(out.VOL, 10);
    }
    return out;
  }

  const api = { defaults, sma, ema, cnSma, calculate };
  if (typeof module !== 'undefined') module.exports = api;
  else root.OilIndicators = api;
})(typeof window === 'undefined' ? this : window);
