/* Replay chart. All pointer interactions and indicator changes stay local. */
(() => {
  'use strict';

  const $ = id => document.getElementById(id);
  const canvas = $('chart');
  const ctx = canvas.getContext('2d');
  const UP = '#eb3d43', DOWN = '#009c70', INK = '#364153', AXIS = '#778397';
  const COLORS = ['#4657ce', '#ca7700', '#ab46b0', '#008da8'];
  const FONT = 'Arial, "PingFang SC", "Microsoft YaHei", sans-serif';
  const clamp = (value, lo, hi) => Math.max(lo, Math.min(hi, value));
  const valueText = (value, digits = 2) => Number.isFinite(value) ? value.toFixed(digits) : '—';
  const volumeText = v => v >= 10000 ? valueText(v / 10000, 1) + '万' : valueText(v, 0);
  const prefKey = 'oil-chart-prefs-v1';
  const defaults = OilIndicators.defaults;

  function invalidParams(params) {
    for (const [key, values] of Object.entries(defaults)) {
      const list = params?.[key];
      if (!Array.isArray(list) || list.length !== values.length || list.some((v, i) =>
        !Number.isFinite(v) || v < 1 || v > 250 || (!(key === 'boll' && i === 1) && !Number.isInteger(v))
      )) return key.toUpperCase() + ' 请填写 ' + values.length + ' 个 1–250 的参数';
    }
    return params.macd[0] >= params.macd[1] ? 'MACD 短周期必须小于长周期' : '';
  }

  const prefs = { main: 'MA', sub: 'MACD', levels: true, hollow: true, params: defaults };
  try {
    const saved = JSON.parse(localStorage.getItem(prefKey) || '{}');
    for (const key of ['main', 'sub', 'hollow', 'levels']) {
      if (typeof saved[key] === typeof prefs[key]) prefs[key] = saved[key];
    }
    if (!invalidParams(saved.params)) prefs.params = saved.params;
  } catch { /* Some embedded browsers disable storage. */ }

  let rows = [], markers = [], levels = [], indicators = {};
  let width = 0, height = 0, ratio = 1, period, viewKey;
  let count = 48, right = 0, follow = true, cursor = null;
  let raf = 0;
  const isHistory = () => !!cursor || !follow;
  const maxBars = () => Math.max(rows.length, 12);
  const defaultBars = () => Math.round((width - 55) / 7);
  const chartRight = () => width - 48;
  const plotWidth = () => Math.max(1, chartRight() - 14);
  const dateLabel = row => period === 1440 ? row.d || row.t.slice(0, 10) : row.t;

  function locate(time) {
    let lo = 0, hi = rows.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (rows[mid].t <= time) lo = mid + 1;
      else hi = mid;
    }
    return Math.max(0, lo - 1);
  }

  function saveView() {
    const time = rows[Math.ceil(right) - 1]?.t;
    if (!time) return;
    try {
      sessionStorage.setItem(viewKey, JSON.stringify({ count, follow, time }));
    } catch { /* Keep the viewport in memory. */ }
  }

  // The chart uses continuous bar coordinates. Each bar centre is at i + 0.5.
  function viewport() {
    const start = right - count;
    const dx = plotWidth() / count;
    const first = Math.max(0, Math.ceil(start - 0.5));
    const last = Math.min(rows.length - 1, Math.floor(right - 0.5));
    const x = i => 6 + (i + 0.5 - start) * dx;
    const atX = px => clamp(Math.floor(start + (px - 6) / dx), first, last);
    return { first, last, x, atX, dx };
  }

  function scheduleDraw() {
    if (!raf) raf = requestAnimationFrame(() => {
      raf = 0;
      draw();
    });
  }

  function setView(size, end) {
    count = clamp(Math.round(size), 12, maxBars());
    right = clamp(end, Math.min(count, rows.length), rows.length);
    const wasFollowing = follow;
    follow = right >= rows.length;
    if (wasFollowing && !follow) window.pauseReplay?.();
    scheduleDraw();
  }

  function latest() {
    cursor = null;
    setView(count, rows.length);
    saveView();
  }

  function zoom(factor, anchor = follow ? 1 : 0.5) {
    const size = clamp(Math.round(count * factor), 12, maxBars());
    cursor = null;
    setView(size, right + (size - count) * (1 - anchor));
    saveView();
  }

  function resize() {
    const dpr = window.devicePixelRatio || 1;
    if (width === canvas.clientWidth && height === canvas.clientHeight && ratio === dpr) return;
    width = canvas.clientWidth;
    height = canvas.clientHeight;
    ratio = dpr;
    canvas.width = Math.round(width * ratio);
    canvas.height = Math.round(height * ratio);
    ctx.setTransform(ratio, 0, 0, ratio, 0, 0);
    ctx.textBaseline = 'middle';
    scheduleDraw();
  }

  function line(x1, y1, x2, y2, color, dash = []) {
    ctx.strokeStyle = color;
    ctx.setLineDash(dash);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    if (dash.length) ctx.setLineDash([]);
  }

  function label(text, x, y, color = AXIS, align = 'left', maxWidth = width) {
    ctx.fillStyle = color;
    ctx.textAlign = align;
    ctx.fillText(text, x, y, maxWidth);
  }

  function tag(text, x, y, bg, fg = '#fff', w = ctx.measureText(text).width + 8) {
    ctx.fillStyle = bg;
    ctx.fillRect(x, y - 8, w, 16);
    label(text, x + w / 2, y, fg, 'center', w - 4);
  }

  function series(main) {
    const p = prefs.params;
    switch (main ? prefs.main : prefs.sub) {
      case 'MA': return p.ma.map(n => 'MA' + n);
      case 'EXPMA': return p.ema.map(n => 'EMA' + n);
      case 'BOLL': return ['MID', 'UPPER', 'LOWER'];
      case 'MACD': return ['DIF', 'DEA'];
      case 'KDJ': return ['K', 'D', 'J'];
      case 'RSI': return p.rsi.map(n => 'RSI' + n);
      case 'WR': return ['WR'];
      case 'CCI': return ['CCI'];
      case 'VOL': return ['VMA5', 'VMA10'];
      default: return [];
    }
  }

  function legend(pane, index) {
    const parts = pane.keys.map((key, i) => ({
      text: key + ' ' + valueText(indicators[key][index], pane.volume ? 0 : 2),
      color: COLORS[i],
    }));
    if (pane.volume) parts.unshift({ text: 'VOL ' + volumeText(rows[index].v), color: INK });
    if (pane.macd) {
      const hist = indicators.MACD[index];
      parts.unshift({ text: 'MACD ' + valueText(hist), color: hist >= 0 ? UP : DOWN });
    }
    if (!parts.length) return;
    const gap = width < 360 ? 7 : 11;
    const available = width - 18 - (parts.length - 1) * gap;
    ctx.font = '12px ' + FONT;
    const sum = () => parts.reduce((a, item) => a + ctx.measureText(item.text).width, 0);
    if (sum() > available) ctx.font = '11px ' + FONT;
    const scale = Math.min(1, available / sum());
    let x = 9;
    for (const item of parts) {
      const w = ctx.measureText(item.text).width * scale;
      label(item.text, x, pane.top + (height < 175 ? 8 : 12), item.color, 'left', w);
      x += w + gap;
    }
    ctx.font = '11px ' + FONT;
  }

  function makePane(main, top, bottom, view) {
    const keys = series(main);
    const volume = !main && prefs.sub === 'VOL';
    const macd = !main && prefs.sub === 'MACD';
    let lo = Infinity, hi = -Infinity, lowIndex = view.first, highIndex = view.first;
    if (volume || macd) lo = hi = 0;
    if (!main && ['KDJ', 'RSI', 'WR'].includes(prefs.sub)) { lo = 0; hi = 100; }
    function include(value) {
      if (!Number.isFinite(value)) return;
      lo = Math.min(lo, value);
      hi = Math.max(hi, value);
    }
    for (let i = view.first; i <= view.last; i++) {
      if (main) {
        if (rows[i].h > rows[highIndex].h) highIndex = i;
        if (rows[i].l < rows[lowIndex].l) lowIndex = i;
        include(rows[i].h);
        include(rows[i].l);
      }
      if (volume) include(rows[i].v);
      if (macd) include(indicators.MACD[i]);
      for (const key of keys) include(indicators[key][i]);
    }
    if (!Number.isFinite(lo)) { lo = 0; hi = 1; }
    if (hi === lo) {
      lo -= volume ? 0 : 0.5;
      hi += volume ? 1 : 0.5;
    }
    const pad = (hi - lo) * (main ? 0.11 : 0.035);
    if (!volume) lo -= pad;
    hi += pad;
    const compact = height < 175;
    const y0 = top + (main && !keys.length ? 8 : compact ? 16 : 25);
    const y1 = Math.max(y0 + 1, bottom - (compact ? 4 : 8));
    const y = v => y1 - (v - lo) / (hi - lo) * (y1 - y0);
    const value = py => lo + (y1 - py) / (y1 - y0) * (hi - lo);
    return { main, keys, volume, macd, lowIndex, highIndex, top, bottom, y0, y1, y, value };
  }

  function grid(pane, latestY) {
    const { y0, y1, value, main, volume } = pane;
    const ticks = clamp(Math.floor((y1 - y0) / (main ? 42 : 27)), 1, main ? 5 : 2);
    for (let i = 0; i <= ticks; i++) {
      const py = y0 + (y1 - y0) * i / ticks;
      line(0, py, chartRight(), py, '#edf0f5');
      if (Math.abs(py - latestY) < 16 || (i && y1 - y0 < 16)) continue;
      const price = value(py);
      const digits = main ? 1 : 2;
      label(volume ? volumeText(price) : valueText(price, digits), width - 6, py, AXIS, 'right', 42);
    }
    if (pane.macd) line(0, pane.y(0), chartRight(), pane.y(0), '#cbd2df');
    line(0, pane.bottom, width, pane.bottom, '#e0e5ee');
  }

  function plot(pane, view) {
    const { first, last, x, dx } = view;
    const { y, main, volume, macd } = pane;
    ctx.save();
    ctx.beginPath();
    ctx.rect(0, pane.y0 - 1, chartRight(), pane.y1 - pane.y0 + 2);
    ctx.clip();
    const bodyWidth = Math.max(1, dx * 0.71);
    const snap = v => (Math.round(v * ratio - 0.5) + 0.5) / ratio;
    for (let i = first; i <= last; i++) {
      const r = rows[i], px = snap(x(i)), up = r.c >= r.o;
      const color = up ? UP : DOWN;
      if (main) {
        const py = Math.min(y(r.o), y(r.c));
        const bodyHeight = Math.max(1, Math.abs(y(r.o) - y(r.c)));
        if (dx > 1) line(px, y(r.h), px, y(r.l), color);
        ctx.fillStyle = color;
        if (up && prefs.hollow && bodyHeight > 1.7 && bodyWidth > 2) {
          ctx.fillStyle = '#fff';
          ctx.fillRect(px - bodyWidth / 2, py, bodyWidth, bodyHeight);
          ctx.strokeRect(px - bodyWidth / 2, py, bodyWidth, bodyHeight);
        } else if (dx <= 1) {
          ctx.fillRect(px, y(r.h), 1, Math.max(1, y(r.l) - y(r.h)));
        } else {
          ctx.fillRect(px - bodyWidth / 2, py, bodyWidth, bodyHeight);
        }
      } else if (volume || macd) {
        const v = volume ? r.v : indicators.MACD[i];
        if (!v) continue;
        ctx.fillStyle = volume ? color : v > 0 ? UP : DOWN;
        const w = volume ? bodyWidth : clamp(dx * 0.36, 1, 4);
        ctx.fillRect(px - w / 2, Math.min(y(v), y(0)), w, Math.max(1, Math.abs(y(v) - y(0))));
      }
    }
    ctx.lineWidth = main ? 1.35 : 1.2;
    ctx.lineJoin = 'round';
    pane.keys.forEach((key, j) => {
      ctx.strokeStyle = COLORS[j];
      ctx.beginPath();
      let started = false;
      for (let i = first; i <= last; i++) {
        const v = indicators[key][i];
        if (!Number.isFinite(v)) { started = false; continue; }
        if (started) ctx.lineTo(x(i), y(v));
        else ctx.moveTo(x(i), y(v));
        started = true;
      }
      ctx.stroke();
    });
    ctx.restore();
  }

  function annotations(pane, view) {
    const { x, first, last } = view;
    const { y, y0, y1, highIndex, lowIndex } = pane;
    const taken = [];
    function reserve(left, center, w) {
      if (center < y0 + 4 || center > y1 - 4 || left < 1 || left + w > chartRight()) return false;
      if (taken.some(a => Math.abs(center - a.center) < 16 && left < a.right && left + w > a.left)) return false;
      taken.push({ left, center, right: left + w });
      return true;
    }

    if (prefs.levels && follow) {
      const drawn = new Set();
      for (const level of levels) {
        const py = y(level.price);
        if (!Number.isFinite(py) || py < y0 || py > y1) continue;
        const color = level.side === 'buy' ? UP : DOWN;
        const text = level.label + ' ' + valueText(level.price, 1);
        if (drawn.has(text)) continue;
        drawn.add(text);
        const w = ctx.measureText(text).width + 8;
        const ty = clamp(py - 8, y0 + 5, y1 - 5);
        if (!reserve(5, ty, w)) continue;
        line(5, py, chartRight(), py, color + 'a0', [5, 5]);
        tag(text, 5, ty, '#fffffff0', color, w);
      }
    }
    // Prefer the most recent trade when multiple fills fall on the same bar.
    for (let j = markers.length - 1; j >= 0; j--) {
      const mark = markers[j];
      if (mark.t < rows[first].t) continue;
      const i = locate(mark.t);
      if (i < first || i > last) continue;
      const buy = mark.side === 'buy';
      const color = buy ? UP : DOWN;
      const px = x(i), py = y(buy ? rows[i].l : rows[i].h);
      const text = mark.label || (buy ? '买' : '卖');
      const w = ctx.measureText(text).width + 7;
      const left = clamp(px - w / 2, 2, chartRight() - w);
      const ty = py + (buy ? 15 : -15);
      const center = clamp(ty, y0 + 6, y1 - 6);
      if (Math.abs(py - center) > 8 && reserve(left, center, w)) {
        line(px, py, px, center, color);
        tag(text, left, center, color, '#fff', w);
      } else {
        ctx.beginPath();
        ctx.arc(px, clamp(y(mark.price), y0, y1), 3.2, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.strokeStyle = 'white';
        ctx.stroke();
      }
    }

    function extreme(i, v, high) {
      const text = valueText(v, 1), w = ctx.measureText(text).width + 4;
      const px = x(i), py = y(v), left = px > chartRight() / 2;
      const ty = py + (high ? -7 : 7);
      const tx = left ? px - 13 - w : px + 13;
      if (!reserve(tx, ty, w)) return;
      line(px, py, px + (left ? -12 : 12), ty, '#8794a6');
      tag(text, tx, ty, '#ffffffea', INK, w);
    }
    if (y1 - y0 > 110) {
      extreme(highIndex, rows[highIndex].h, true);
      extreme(lowIndex, rows[lowIndex].l, false);
    }
  }

  function timeAxis(view, selected) {
    const { first, last, x } = view;
    const py = height - 10;
    if (cursor) {
      const text = dateLabel(rows[selected]);
      const w = ctx.measureText(text).width + 16;
      tag(text, clamp(x(selected) - w / 2, 2, width - w - 2), py, INK, '#fff', w);
      return;
    }
    const sameDate = rows[first].t.slice(0, 10) === rows[last].t.slice(0, 10);
    const time = i => dateLabel(rows[i]).slice(period === 1440 ? 0 : sameDate ? 11 : 5);
    const end = Math.min(width - 3, x(last) + 10);
    label(time(last), end, py, AXIS, 'right');
    const start = Math.max(6, x(first) - 8);
    const span = ctx.measureText(time(first)).width;
    if (end - start < 2 * span + 12) return;
    label(time(first), start, py);
    const middle = Math.round((first + last) / 2);
    if (Math.min(x(middle) - start, end - x(middle)) > 1.5 * span + 10) {
      label(time(middle), x(middle), py, AXIS, 'center');
    }
  }

  function draw() {
    if (!rows.length || width < 100 || height < 45) return;
    const view = viewport();
    const selected = cursor ? view.atX(cursor.x) : view.last;
    const bottom = height - 20;
    const split = height < 110 ? bottom : bottom - Math.max(40, Math.round(height * 0.26));
    const main = makePane(true, 0, split, view);
    const panes = [main];
    if (split < bottom) panes.push(makePane(false, split, bottom, view));

    ctx.fillStyle = '#fff';
    ctx.fillRect(0, 0, width, height);
    ctx.font = '11px ' + FONT;
    const last = rows[rows.length - 1], lastY = main.y(last.c);
    const latestColor = last.c >= last.o ? UP : DOWN;
    for (const pane of panes) {
      grid(pane, pane.main && follow ? lastY : NaN);
      if (pane.main && follow) line(0, lastY, chartRight(), lastY, latestColor + '95', [3, 4]);
      plot(pane, view);
      if (pane.main) annotations(pane, view);
      legend(pane, selected);
    }
    if (follow && (!cursor || Math.abs(cursor.y - lastY) >= 17)) {
      tag(valueText(last.c, 1), chartRight(), lastY, latestColor, '#fff', 48);
    }
    if (cursor) {
      const px = view.x(selected);
      for (const pane of panes) line(px, pane.y0, px, pane.bottom, INK, [3, 3]);
      const pane = panes.find(p => cursor.y <= p.bottom) || panes[panes.length - 1];
      const py = clamp(cursor.y, pane.y0, pane.y1);
      line(0, py, chartRight(), py, INK, [3, 3]);
      const value = pane.value(py);
      const text = pane.volume ? volumeText(value) : valueText(value, pane.main ? 1 : 2);
      tag(text, chartRight(), py, INK, '#fff', 48);
    }
    timeAxis(view, selected);
    canvas.dataset.visibleCount = String(view.last - view.first + 1);
    canvas.dataset.rightTime = rows[view.last].t;
    canvas.dataset.follow = String(follow);
    window.showQuote?.(rows[selected], rows[selected - 1], { history: isHistory(), inspect: !!cursor, follow });
  }

  function render(args) {
    resize();
    const nextKey = 'oil-view-' + args.session_id + '-' + args.period;
    const oldTime = rows[Math.ceil(right) - 1]?.t;
    const changed = rows !== args.rows;
    rows = args.rows;
    markers = args.markers || [];
    levels = args.levels || [];
    period = args.period;
    if (viewKey !== nextKey) {
      viewKey = nextKey;
      let saved;
      try { saved = JSON.parse(sessionStorage.getItem(viewKey)); } catch {}
      count = clamp(saved?.count || defaultBars(), 12, maxBars());
      follow = saved?.follow ?? true;
      right = follow || !saved?.time ? rows.length : locate(saved.time) + 1;
      cursor = null;
      clearGesture();
    } else if (changed) {
      right = follow || !oldTime ? rows.length : locate(oldTime) + 1;
    }
    if (changed) indicators = OilIndicators.calculate(rows, prefs.params, prefs);
    right = clamp(right, Math.min(rows.length, count), rows.length);
    if (changed) saveView();
    if (raf) cancelAnimationFrame(raf);
    raf = 0;
    draw();
  }

  function syncButtons() {
    for (const key of ['main', 'sub']) {
      document.querySelectorAll('[data-' + key + ']').forEach(button => {
        const active = button.dataset[key] === prefs[key];
        button.classList.toggle('active', active);
        button.setAttribute('aria-pressed', String(active));
        button.onclick = () => {
          if (prefs[key] === button.dataset[key]) return;
          prefs[key] = button.dataset[key];
          indicators = OilIndicators.calculate(rows, prefs.params, prefs);
          savePrefs();
        };
      });
    }
    $('levels').checked = prefs.levels;
    $('style').textContent = prefs.hollow ? '空心阳线' : '实心阳线';
  }

  function savePrefs() {
    try { localStorage.setItem(prefKey, JSON.stringify(prefs)); } catch {}
    syncButtons();
    scheduleDraw();
  }

  function reset() {
    count = defaultBars();
    latest();
    $('options').close();
  }

  function fillForm(params) {
    for (const [key, list] of Object.entries(params)) $('form').elements[key].value = list.join(',');
    $('error').textContent = '';
  }

  $('params').onclick = () => {
    $('options').close();
    fillForm(prefs.params);
    $('dialog').showModal();
  };
  $('cancel').onclick = () => $('dialog').close();
  $('defaultparams').onclick = () => fillForm(defaults);
  $('form').onsubmit = event => {
    event.preventDefault();
    const params = {};
    for (const key of Object.keys(defaults)) {
      params[key] = $('form').elements[key].value.split(/[,，\s]+/).filter(Boolean).map(Number);
    }
    const error = invalidParams(params);
    if (error) {
      $('error').textContent = error;
      return;
    }
    prefs.params = params;
    indicators = OilIndicators.calculate(rows, params, prefs);
    savePrefs();
    $('dialog').close();
  };

  $('zin').onclick = () => zoom(0.8);
  $('zout').onclick = () => zoom(1.25);
  $('latest').onclick = latest;
  $('reset').onclick = reset;
  $('levels').onchange = event => { prefs.levels = event.target.checked; savePrefs(); };
  $('style').onclick = () => { prefs.hollow = !prefs.hollow; savePrefs(); };

  const pointers = new Map();
  let drag, pinch, timer, lastTap;

  function clearGesture() {
    clearTimeout(timer);
    pointers.clear();
    drag = pinch = lastTap = null;
  }

  function point(event) {
    const box = canvas.getBoundingClientRect();
    return { x: event.clientX - box.left, y: event.clientY - box.top };
  }

  function twoFingers() {
    const [a, b] = pointers.values();
    return {
      distance: Math.max(1, Math.hypot(a.x - b.x, a.y - b.y)),
      fraction: clamp(((a.x + b.x) / 2 - 6) / plotWidth(), 0, 1),
    };
  }

  canvas.oncontextmenu = event => event.preventDefault();
  canvas.addEventListener('wheel', event => {
    event.preventDefault();
    zoom(event.deltaY < 0 ? 0.85 : 1 / 0.85, clamp((point(event).x - 6) / plotWidth(), 0, 1));
  }, { passive: false });

  canvas.addEventListener('pointerdown', event => {
    if (!rows.length || event.button !== 0 || pointers.size >= 2) return;
    canvas.focus({ preventScroll: true });
    canvas.setPointerCapture(event.pointerId);
    const pos = point(event);
    pointers.set(event.pointerId, pos);
    clearTimeout(timer);
    if (pointers.size === 2) {
      const { distance, fraction } = twoFingers();
      pinch = { distance, count, anchor: right - count * (1 - fraction) };
      lastTap = drag = cursor = null;
      scheduleDraw();
      return;
    }
    drag = { ...pos, right, locked: !!cursor && event.pointerType !== 'mouse' };
    timer = setTimeout(() => {
      drag.held = true;
      cursor = pos;
      window.pauseReplay?.();
      scheduleDraw();
    }, 350);
  });

  canvas.addEventListener('pointermove', event => {
    if (!rows.length) return;
    const pos = point(event);
    if (!pointers.has(event.pointerId)) {
      if (event.pointerType === 'mouse' && !pointers.size && !pinch) {
        cursor = pos;
        scheduleDraw();
      }
      return;
    }
    pointers.set(event.pointerId, pos);
    if (pinch) {
      if (pointers.size < 2) return;
      const { distance, fraction } = twoFingers();
      const size = clamp(Math.round(pinch.count * pinch.distance / distance), 12, maxBars());
      setView(size, pinch.anchor + size * (1 - fraction));
      return;
    }
    if (!drag) return;
    if (!drag.moved && Math.hypot(pos.x - drag.x, pos.y - drag.y) < 5) return;
    drag.moved = true;
    clearTimeout(timer);
    if (drag.held || drag.locked) {
      cursor = pos;
      scheduleDraw();
      return;
    }
    cursor = null;
    setView(count, drag.right - (pos.x - drag.x) / viewport().dx);
  });

  function release(event) {
    if (!pointers.delete(event.pointerId)) return;
    clearTimeout(timer);
    if (pointers.size) return;
    if (event.type === 'pointerup' && drag && !drag.moved && !drag.held) {
      const pos = point(event);
      if (lastTap && event.timeStamp - lastTap.at < 300 && Math.hypot(pos.x - lastTap.x, pos.y - lastTap.y) < 20) {
        reset();
        lastTap = null;
      } else {
        lastTap = { ...pos, at: event.timeStamp };
        cursor = null;
      }
    } else lastTap = null;
    pinch = drag = null;
    right = Math.round(right);
    follow = right >= rows.length;
    saveView();
    scheduleDraw();
  }

  for (const type of ['pointerup', 'pointercancel', 'lostpointercapture']) canvas.addEventListener(type, release);
  canvas.addEventListener('pointerleave', event => {
    if (event.pointerType !== 'mouse' || pointers.size) return;
    cursor = null;
    scheduleDraw();
  });
  canvas.addEventListener('keydown', event => {
    if (!rows.length) return;
    switch (event.key) {
      case 'ArrowUp': case '+': case '=': zoom(0.8); break;
      case 'ArrowDown': case '-': zoom(1.25); break;
      case 'End': latest(); break;
      case 'Escape': cursor = null; break;
      case 'Home': cursor = null; setView(count, count); break;
      case 'ArrowLeft': case 'ArrowRight': {
        const direction = event.key === 'ArrowLeft' ? -1 : 1;
        if (event.ctrlKey) {
          cursor = null;
          setView(count, right + direction * Math.round(count / 4));
          break;
        }
        const view = viewport();
        const i = clamp((cursor ? view.atX(cursor.x) : view.last) + direction, 0, rows.length - 1);
        if (i < view.first || i > view.last) setView(count, right + direction);
        if (!cursor) window.pauseReplay?.();
        cursor = { x: viewport().x(i), y: cursor?.y ?? height / 2 };
        break;
      }
      default: return;
    }
    event.preventDefault();
    saveView();
    scheduleDraw();
  });

  new ResizeObserver(resize).observe(canvas);
  syncButtons();
  window.OilChart = { render, latest, isHistory };
})();
