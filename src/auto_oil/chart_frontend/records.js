/* Read-only account views. All trading actions still go through the replay controller. */
(() => {
  'use strict';
  const sheet = document.getElementById('recordsSheet');
  const tabs = {positions: '持仓', orders: '委托', fills: '成交', equity: '资金', rules: '说明'};
  let state, active, curve;
  const element = (tag, cls, value) => {
    const el = document.createElement(tag);
    if (cls) el.className = cls;
    if (value != null) el.textContent = value;
    return el;
  };
  const row = (...children) => {
    const el = element('div', 'rec-row');
    el.append(...children);
    return el;
  };
  const note = value => element('div', 'rec-note', value);
  function button(label, action, cls = 'rec-action') {
    const b = element('button', cls, label);
    b.type = 'button';
    b.onclick = action;
    return b;
  }
  const color = n => n > 0 ? 'up' : n < 0 ? 'down' : '';
  const amount = (n, signed = false) => {
    if (!Number.isFinite(n)) return '—';
    const v = Math.round(n * 100) / 100 || 0;
    return (signed && v > 0 ? '+' : '') + v.toLocaleString('zh-CN', {
      minimumFractionDigits: 2, maximumFractionDigits: 2, useGrouping: Math.abs(v) < 10000000,
    });
  };
  const price = p => Number.isFinite(p) ? p.toFixed(1) : '—';
  const pnl = n => element('strong', color(n), amount(n, true));
  const title = element('h2', '', '账户与复盘');
  title.id = 'rec-title';
  const close = button('×', () => sheet.close(), 'rec-close');
  close.setAttribute('aria-label', '关闭账户与复盘');
  const heading = row(title, close);
  heading.classList.add('rec-heading');
  const summary = element('div', 'rec-summary');
  const nav = element('div', 'rec-tabs');
  nav.setAttribute('role', 'tablist');
  nav.setAttribute('aria-label', '账户明细');
  const panel = element('div', 'rec-panel');
  panel.id = 'rec-panel';
  panel.setAttribute('role', 'tabpanel');
  panel.tabIndex = 0;
  const tabButtons = {};
  for (const [key, label] of Object.entries(tabs)) {
    const tab = button(label, () => select(key), 'rec-tab');
    tab.id = 'rec-tab-' + key;
    tab.setAttribute('role', 'tab');
    tab.setAttribute('aria-controls', panel.id);
    tabButtons[key] = tab;
    nav.append(tab);
  }
  nav.onkeydown = event => {
    const keys = Object.keys(tabs);
    const shift = event.key === 'ArrowLeft' ? -1 : event.key === 'ArrowRight' ? 1 : 0;
    if (!shift) return;
    event.preventDefault();
    select(keys[(keys.indexOf(active) + shift + keys.length) % keys.length]);
    tabButtons[active].focus();
  };
  sheet.setAttribute('aria-labelledby', title.id);
  sheet.append(heading, summary, nav, panel);

  function metric(label, value, highlight = false) {
    const cell = element('div');
    const num = highlight ? pnl(value) : element('strong', '', amount(value));
    if (num.textContent.length > 11) num.classList.add('rec-small');
    cell.append(note(label), num);
    return cell;
  }
  function renderSummary() {
    title.textContent = state.finished ? '本局复盘' : '账户与复盘';
    summary.replaceChildren(
      metric('本局净盈亏', state.net_pnl, true), metric('已实现盈亏', state.realized_pnl || 0, true),
      metric('持仓盈亏', state.pnl, true), metric('手续费', state.fees),
      metric('总权益', state.equity), metric('可用资金', state.available), metric('占用保证金', state.margin)
    );
    const orders = tabButtons.orders;
    orders.textContent = '委托';
    if (state.pending_count) orders.append(element('span', 'rec-count', state.pending_count));
  }
  function entry(...children) {
    const item = element('div', 'rec-entry');
    item.append(...children);
    panel.append(item);
  }
  function empty(text) {
    panel.append(element('div', 'rec-empty', text));
  }
  function positions() {
    const groups = new Map();
    for (const lot of state.positions) {
      const key = [lot.contract, lot.side, lot.open_price, lot.trading_day].join('|');
      if (!groups.has(key)) groups.set(key, {...lot, qty: 0});
      groups.get(key).qty++;
    }
    if (!groups.size) {
      empty('暂无持仓');
      if (state.pending_count) panel.append(button('查看待成交委托', () => select('orders')));
      return;
    }
    panel.append(row(note(`可平多 ${state.close_long} 手 · 可平空 ${state.close_short} 手`),
      button('全部平仓', () => window.confirmFlatten())));
    for (const lot of groups.values()) {
      const profit = (state.price - lot.open_price) * lot.side * state.spec.multiplier * lot.qty;
      const direction = lot.side === 1 ? '多' : '空';
      entry(row(element('b', color(lot.side), `${lot.contract}  ${direction} ${lot.qty} 手`), pnl(profit)),
        row(note(`开仓 ${price(lot.open_price)} · 现价 ${price(state.price)}`), note(lot.trading_day)));
    }
    panel.append(note('日期为开仓交易日，持仓盈亏不含手续费。'));
  }
  function orders() {
    if (!state.orders.length) return empty('暂无委托');
    const pending = o => o['状态'] === '待成交';
    const sorted = [...state.orders].reverse().sort((a, b) => Number(pending(b)) - Number(pending(a)));
    panel.append(row(note(`全部 ${sorted.length} 笔 · 待成交 ${state.pending_count} 笔`),
      state.pending_count ? button('全部撤单', () => window.tradeAction('cancel_all')) : ''));
    for (const order of sorted) {
      const detail = order['类型'] === '限价' ? '限价 ' + price(order['委托价']) : '市价';
      const action = order['操作'];
      const id = order['编号'];
      const status = pending(order) ? button('撤单', () => window.tradeAction('cancel', {order_id: id})) :
        element('span', 'rec-status', order['状态']);
      if (pending(order)) status.setAttribute('aria-label', `撤单，委托 ${id}`);
      const lines = [
        row(element('b', action.endsWith('多') ? 'up' : 'down', `${action} ${order['手数']} 手 · ${detail}`), status),
        note(`#${id}  ${order['合约']} · ${order['提交时间']} 提交`),
      ];
      if (order['成交时间']) lines.push(note(`${order['成交时间']}  成交价 ${price(order['成交价'])}`));
      entry(...lines);
    }
  }
  function download(name, columns, data, fields) {
    const cell = v => {
      let text = String(v ?? '');
      if (typeof v === 'string' && /^[\s]*[=+@-]/.test(text)) text = "'" + text;
      return '"' + text.replace(/"/g, '""') + '"';
    };
    const lines = [columns.join(',')];
    for (const record of data) lines.push(fields(record).map(cell).join(','));
    const url = URL.createObjectURL(new Blob(['\uFEFF', lines.join('\r\n')], {type: 'text/csv;charset=utf-8'}));
    const link = element('a');
    link.href = url;
    link.download = name + '.csv';
    sheet.append(link);
    link.click();
    link.remove();
    setTimeout(() => URL.revokeObjectURL(url), 30000);
  }
  function fills() {
    if (!state.fills.length) return empty('暂无成交');
    const exportFills = () => download('原油模拟成交',
      ['时间','交易日','合约','买卖','开平','成交价','手数','手续费','平仓盈亏','备注'],
      state.fills, f => [f.timestamp, f.trading_day, f.contract, f.side === 'buy' ? '买入' : '卖出',
        f.offset, +price(f.price), f.quantity, f.fee, +f.realized_pnl.toFixed(2), f.note]);
    panel.append(row(note(`成交记录 ${state.fills.length} 条`), button('导出成交 CSV', exportFills)));
    for (const f of [...state.fills].reverse()) {
      const opening = f.offset === '开仓';
      const long = (f.side === 'buy') === opening;
      const action = (opening ? '开' : '平') + (long ? '多' : '空');
      const desc = `${action} ${f.quantity} 手 · ${price(f.price)}`;
      entry(row(element('b', long ? 'up' : 'down', desc), opening ? note(f.offset) : row(note(f.offset), pnl(f.realized_pnl))),
        row(note(`${f.timestamp} · ${f.contract}`), note('手续费 ' + amount(f.fee))),
        note(f.note));
    }
  }
  function equity() {
    if (!curve.length) return empty('暂无资金记录');
    panel.append(row(note('初始资金 ' + amount(state.cash)), button('导出资金 CSV', () =>
      download('原油模拟资金', ['时间', '权益'], curve, ([time, value]) => [time, +value.toFixed(2)]))));
    let peak = state.cash, low = peak, drawdown = 0;
    for (const [, value] of curve) {
      peak = Math.max(peak, value);
      low = Math.min(low, value);
      drawdown = Math.max(drawdown, (peak - value) / peak);
    }
    const box = element('div', 'rec-plot');
    const chart = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
    chart.setAttribute('viewBox', '0 0 400 140');
    chart.setAttribute('preserveAspectRatio', 'none');
    chart.setAttribute('aria-label', '按有行情分钟排列的账户权益，虚线为初始资金');
    chart.setAttribute('role', 'img');
    const shape = (tag, attrs) => {
      const obj = document.createElementNS(chart.namespaceURI, tag);
      for (const [key, value] of Object.entries(attrs)) obj.setAttribute(key, value);
      chart.append(obj);
      return obj;
    };
    const last = curve.length - 1;
    const x = i => last ? 3 + 394 * i / last : 200;
    const y = v => peak > low ? 10 + 120 * (peak - v) / (peak - low) : 70;
    shape('line', {x1:0, x2:400, y1:y(state.cash), y2:y(state.cash),
      stroke:'var(--muted)', 'stroke-dasharray':'4 4'});
    // Keep per-pixel extremes in time order, including brief drawdowns in long runs.
    const points = [];
    const bucket = Math.ceil(curve.length / 400);
    for (let i = 0; i <= last; i += bucket) {
      const end = Math.min(last, i + bucket - 1);
      let min = i, max = i;
      for (let j = i + 1; j <= end; j++) {
        if (curve[j][1] < curve[min][1]) min = j;
        if (curve[j][1] > curve[max][1]) max = j;
      }
      const indexes = new Set([i, Math.min(min, max), Math.max(min, max), end]);
      for (const j of indexes) points.push(x(j) + ',' + y(curve[j][1]));
    }
    shape('polyline', {points:points.join(' '), stroke:'currentColor', 'stroke-width':2, fill:'none'});
    const cursor = shape('line', {y1:0, y2:140, stroke:'currentColor', opacity:0.4});
    const dot = shape('circle', {r:4, fill:'currentColor'});
    const time = note('');
    const value = element('strong');
    const picker = element('input', 'rec-picker');
    picker.type = 'range';
    picker.min = 0;
    picker.max = last;
    picker.value = last;
    picker.disabled = !last;
    picker.setAttribute('aria-label', '查看分钟权益');
    picker.oninput = () => {
      const index = Number(picker.value);
      const [date, amountAtTime] = curve[index];
      time.textContent = date;
      value.textContent = amount(amountAtTime);
      picker.setAttribute('aria-valuetext', date + ' 权益 ' + value.textContent);
      cursor.setAttribute('x1', x(index));
      cursor.setAttribute('x2', x(index));
      dot.setAttribute('cx', x(index));
      dot.setAttribute('cy', y(amountAtTime));
    };
    picker.oninput();
    box.append(chart, picker);
    panel.append(row(time, value), box, row(note('权益曲线 · 虚线为初始资金'),
      note(`最大回撤 ${(drawdown * 100).toFixed(2)}%`)));
  }
  function rules() {
    const s = state.spec;
    if (state.events.length) entry(element('b', '', '回放事件'), ...state.events.slice().reverse().map(note));
    entry(element('b', '', '本局区间 · 北京时间'), note(state.range),
      note('SC 主连分钟行情含少量沿用前值的零成交补柱。2026-07-20 起，分钟行情按结束时间对齐。'));
    entry(element('b', '', '开平与撮合'),
      note('每笔 1–3 手，可分笔加仓，多空可并存。平多、平空只平对应仓位，按先开先平处理。'),
      note(`市价按当前已揭示收盘价加减 ${s.slippage_ticks} 跳成交。限价从下一分钟开始，以更优开盘价或委托价撮合，不模拟排队与部分成交。`),
      note('限价平仓会占用可平手数。挂单不冻结资金，成交时检查保证金。'));
    entry(element('b', '', '本局参数'),
      note(`每手 ${s.multiplier} 桶，最小变动 ${s.tick_size} 元。保证金 ${+(s.margin_rate * 100).toFixed(2)}%，多空分别占用。`),
      note(`每手手续费按开仓 ${s.open_fee} 元、平昨 ${s.close_fee} 元、平今 ${s.close_today_fee} 元计算。平今按交易日区分。以上为模拟参数。`),
      note('净盈亏含持仓盈亏，已扣手续费。可用资金为负时，每分钟末模拟强平。遇合约或来源代码切换，按旧合约最后已知价平仓并撤单。SC0、SC_MAIN 为连续行情标识。'));
    entry(element('b', '', '看图与回放'),
      note('双指缩放，单指拖动，长按看价。指标按已载入行情计算，起算点会影响数值。'),
      note('单步、快进按收线推进，先补完当前形成中的 K 线。日线按交易日合并夜盘和日盘。回放结束可按最后价格市价平仓。'),
      note('换局或刷新前，可在成交、资金页签中导出记录。'));
  }
  const views = {positions, orders, fills, equity, rules};
  function select(tab, preserve = false) {
    const scroll = preserve ? panel.scrollTop : 0;
    active = Object.hasOwn(views, tab) ? tab : 'positions';
    for (const [key, control] of Object.entries(tabButtons)) {
      control.setAttribute('aria-selected', String(key === active));
      control.tabIndex = key === active ? 0 : -1;
    }
    panel.setAttribute('aria-labelledby', tabButtons[active].id);
    panel.replaceChildren();
    views[active]();
    panel.scrollTop = scroll;
  }
  window.OilRecords = {
    open(next, tab = 'positions') {
      state = next;
      curve = next.curve || [];
      renderSummary();
      select(tab);
      if (!sheet.open) sheet.showModal();
    },
    update(next) {
      if (!sheet.open) return;
      state = next;
      if (next.curve) curve = next.curve;
      renderSummary();
      select(active, true);
    }
  };
})();
