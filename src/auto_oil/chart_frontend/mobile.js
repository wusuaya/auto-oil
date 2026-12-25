/* The server owns the order book. Local view changes need no Streamlit rerun. */
(() => {
  'use strict';
  const $ = id => document.getElementById(id);
  const all = selector => document.querySelectorAll(selector);
  const trades = ['open_long', 'open_short', 'close_long', 'close_short'];
  const price = n => n.toFixed(1);
  const signed = (n, digits) => (n > 0 ? '+' : '') + n.toFixed(digits);
  const money = (n, sign = false) => (sign && n > 0 ? '+' : '') +
    n.toLocaleString('zh-CN', {minimumFractionDigits: 2, maximumFractionDigits: 2});
  function color(id, value, text) {
    const el = $(id);
    el.textContent = text;
    el.classList.toggle('up', value > 0);
    el.classList.toggle('down', value < 0);
  }
  function toggle(button, active) {
    button.classList.toggle('active', active);
    button.setAttribute('aria-pressed', String(active));
  }
  let session, period, state, version, rows = [], pending, watch, slow;
  let qty = 1, limit = null, editingLimit, history = false;
  let playing = false, timer, lastTick = 0, noticeTimer, lastAck, afterTick;
  function notify(text) {
    if (!text) return;
    const el = $('notice');
    el.textContent = text;
    el.dataset.kind = /失败|无效|不足|错误|未执行|中断|无法/.test(text) ? 'error' : 'success';
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => { el.textContent = ''; }, 2400);
  }

  function pause() {
    clearTimeout(timer);
    playing = false;
    updatePlay();
  }
  window.pauseReplay = pause;
  function updatePlay() {
    toggle($('play'), playing);
    $('playText').textContent = playing ? '暂停' : '播放';
    if (state) refresh();
  }
  function schedule() {
    clearTimeout(timer);
    if (!playing || pending || state.finished || document.hidden) return;
    const delay = Math.max(0, 1000 / +$('speed').value - (performance.now() - lastTick));
    timer = setTimeout(() => {
      if (playing && !pending && !document.hidden) {
        lastTick = performance.now();
        send('tick');
      }
    }, delay);
  }
  document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); });
  $('play').onclick = () => {
    if (playing) return pause();
    if (state.finished) return;
    OilChart.latest();
    playing = true;
    updatePlay();
    lastTick = performance.now();
    schedule();
  };
  $('speed').onchange = schedule;

  function post(type, payload) {
    parent.postMessage({isStreamlitMessage:true, type:'streamlit:' + type, ...payload}, '*');
  }
  function send(action, extra = {}) {
    if (action !== 'tick') pause();
    if (pending) {
      if (pending.action === 'tick' && trades.includes(action) && !afterTick) {
        afterTick = {action, extra};
        notify('已暂停，正在核对最新价');
        return;
      }
      notify(pending.action === 'tick' ? '已暂停，请在行情更新后再操作' : '上一笔操作还在处理中');
      return;
    }
    const id = crypto.randomUUID?.() || Date.now() + '-' + Math.random();
    pending = {id, action};
    slow = setTimeout(() => { if (pending?.id === id) $('status').textContent = '等待响应…'; }, 550);
    watch = setTimeout(() => {
      if (pending?.id !== id) return;
      pause();
      afterTick = null;
      pending = null;
      if (action !== 'sync') {
        notify('响应超时，正在核对账户，请勿重复下单');
        send('sync');
      } else {
        refresh();
        $('status').textContent = '连接中断';
      }
    }, 12000);
    refresh();
    post('setComponentValue', {dataType:'json', value:{id, action, session, version, cursor:state.cursor, ...extra}});
  }
  window.tradeAction = send;

  function displayStatus() {
    if (state.finished) return '本局结束';
    if (history) return '查看历史';
    if (pending?.action === 'tick') return '推进中 · ' + $('speed').value + '×';
    if (playing) return '播放中 · ' + $('speed').value + '×';
    if (state.complete) return '已收线';
    return '本根形成中';
  }
  function refresh() {
    if (!state) return;
    const locked = !!pending && pending.action !== 'tick';
    $('play').disabled = locked || state.finished;
    $('app').setAttribute('aria-busy', String(!!pending));
    $('status').textContent = displayStatus();
    $('app').dataset.playing = String(playing);
    $('app').dataset.speed = $('speed').value;
    $('orderText').textContent = limit ? '限价 ' + price(limit) : '市价';
    $('order').classList.toggle('highlight', !!limit);
    $('pendingCount').textContent = state.pending_count;
    $('orders').classList.toggle('highlight', !!state.pending_count);
    $('order').disabled = state.finished;
    const slip = state.spec.tick_size * state.spec.slippage_ticks;
    $('longPrice').textContent = limit ? price(limit) : price(state.price + slip);
    $('shortPrice').textContent = limit ? price(limit) : price(state.price - slip);
    $('canLong').textContent = '可平 ' + state.close_long + ' 手';
    $('canShort').textContent = '可平 ' + state.close_short + ' 手';
    for (const action of trades) {
      const opening = action.startsWith('open');
      $(action).disabled = history || (opening ? state.finished : qty > state[action]);
      $(action).setAttribute('aria-busy', String(pending?.action === action));
      $(action).title = history ? '回到最新后下单' : opening ? '每笔最多 3 手' : '挂单占用的手数已扣除';
    }
    all('[data-qty]').forEach(b => toggle(b, +b.dataset.qty === qty));
    all('[data-period]').forEach(b => toggle(b, +b.dataset.period === period));
    $('nextText').textContent = state.finished ? '本局复盘' : state.complete ? '下一根' : '补齐本根';
    $('next').setAttribute('aria-busy', String(locked));
    $('forward').disabled = state.finished;
    $('latest').hidden = !history;
    $('app').classList.toggle('history', history);
  }
  window.showQuote = (bar, previous, view) => {
    if (history !== view.history) {
      history = view.history;
      refresh();
    }
    const base = previous?.c ?? bar.o;
    for (const key of ['o','h','l','c']) color('q' + key, bar[key] - base, price(bar[key]));
    const diff = Math.round((bar.c - base) * 10) / 10;
    color('diff', diff, previous ? signed(diff, 1) : '—');
    color('ratio', diff, previous && base ? signed(100 * diff / base, 2) + '%' : '—');
    $('vol').textContent = '量 ' + (bar.v >= 10000 ? price(bar.v / 10000) + '万' : Math.round(bar.v));
    $('quoteTime').textContent = (history ? '历史 ' : '') + (bar.d || bar.t.slice(5));
  };
  function displayAccount() {
    color('netpnl', state.net_pnl, money(state.net_pnl, true));
    const net = $('netpnl');
    // Keep the full figure legible without resizing the quote grid.
    net.style.fontSize = '';
    if (net.clientWidth > 0 && net.scrollWidth > net.clientWidth) {
      const size = parseFloat(getComputedStyle(net).fontSize);
      net.style.fontSize = Math.floor(size * net.clientWidth / net.scrollWidth) + 'px';
    }
    color('returns', state.returns, signed(state.returns, 2) + '%');
    color('realized', state.realized_pnl || 0, money(state.realized_pnl || 0, true));
    for (const key of ['equity','available','margin','fees']) $(key).textContent = money(state[key]);
    $('contract').textContent = state.contract;
    const current = rows[rows.length - 1];
    color('price', state.price - (rows[rows.length - 2]?.c ?? current.o), price(state.price));
    $('holdings').textContent = '多 ' + state.long + ' 手  ·  空 ' + state.short + ' 手';
    color('pnl', state.pnl, signed(state.pnl, Number.isInteger(state.pnl) ? 0 : 2));
    color('positionPnl', state.pnl, signed(state.pnl, Number.isInteger(state.pnl) ? 0 : 2));
    $('time').textContent = state.time;
    $('time').title = state.range + '（北京时间）';
    $('percent').textContent = (state.finished ? 100 : Math.floor(state.progress * 100)) + '%';
    $('progress').style.width = (state.progress * 100) + '%';
    refresh();
  }
  function confirmAction(title, text, action) {
    pause();
    $('question').textContent = title;
    $('warning').textContent = text;
    $('accept').onclick = () => {
      $('confirmSheet').close();
      action();
    };
    $('confirmSheet').showModal();
  }
  function confirmAfterTick(request) {
    if (state.error || state.finished || OilChart.isHistory() || document.hidden ||
        document.querySelectorAll('dialog[open]').length) {
      notify('行情已更新，之前的下单请求未执行');
      return;
    }
    const {action, extra} = request;
    const names = {open_long:'开多', open_short:'开空', close_long:'平多', close_short:'平空'};
    const side = action === 'open_long' || action === 'close_short' ? 1 : -1;
    const deal = state.price + side * state.spec.slippage_ticks * state.spec.tick_size;
    const quote = extra.limit ? '委托限价 ' + price(extra.limit) : '预计成交价 ' + price(deal);
    confirmAction('行情已更新，确认' + names[action] + ' ' + extra.qty + ' 手？',
      '最新价 ' + price(state.price) + '，' + quote + '。', () => send(action, extra));
  }
  window.confirmFlatten = () => {
    if (OilChart.isHistory()) { $('recordsSheet').close(); notify('请先回到最新行情再平仓'); return; }
    confirmAction('全部平仓并撤单？', '将撤销全部挂单，按最新价 ' + price(state.price) +
      ' 加减滑点平掉多仓 ' + state.long + ' 手、空仓 ' + state.short + ' 手。', () => send('flatten'));
  };
  window.newRound = (action, extra) => {
    pause();
    const start = () => send(action, extra);
    if (state.cursor || state.orders.length || state.fills.length) {
      const title = action === 'restart' ? '从本局起点重新练习？' : '开始新一局？';
      confirmAction(title, '本局持仓、挂单和记录将清空。需要保留记录时，请先到「账户记录」导出。', start);
    } else start();
  };
  function finish() {
    pause();
    color('finalNet', state.net_pnl, money(state.net_pnl, true));
    $('finalStats').textContent = '收益率 ' + signed(state.returns, 2) + '%  ·  手续费 ' + money(state.fees) + ' 元';
    $('finalText').textContent = state.long || state.short ?
      '还有多仓 ' + state.long + ' 手、空仓 ' + state.short + ' 手。净盈亏包含浮动盈亏，关闭此页可按末价市价平仓。' :
      '本局已无持仓。可以查看每笔成交、导出资金记录，或用同一段行情再练一次。';
    $('finishSheet').showModal();
  }
  function records(tab) {
    pause();
    if (!pending) {
      OilRecords.open(state, tab);
      if (!state.curve) send('records');
    } else notify('行情更新中，请稍后查看');
  }
  $('records').onclick = () => records('positions');
  $('orders').onclick = () => records('orders');
  $('result').onclick = () => records('equity');
  $('review').onclick = () => { $('finishSheet').close(); records('equity'); };
  $('again').onclick = () => window.newRound('restart');
  $('another').onclick = $('random').onclick = () => window.newRound('random');
  $('settings').onclick = () => { pause(); OilSettings.open(state); };
  $('more').onclick = () => { pause(); $('options').showModal(); };
  for (const button of all('[data-close]')) {
    if (!button.hasAttribute('aria-label')) button.setAttribute('aria-label', '关闭');
    button.onclick = () => button.closest('dialog').close();
  }
  for (const sheet of all('dialog')) {
    sheet.addEventListener('click', event => {
      if (event.target !== sheet) return;
      const box = sheet.getBoundingClientRect();
      if (event.clientX < box.left || event.clientX > box.right ||
          event.clientY < box.top || event.clientY > box.bottom) sheet.close();
    });
  }
  all('[data-period]').forEach(button => button.onclick = () => {
    const next = +button.dataset.period;
    if (period !== next) send('period', {period: next});
  });
  all('[data-qty]').forEach(b => b.onclick = () => { qty = +b.dataset.qty; refresh(); });
  for (const action of trades) $(action).onclick = () => {
    if (OilChart.isHistory()) return notify('请先回到最新行情');
    send(action, {qty, limit});
  };
  $('next').onclick = () => {
    if (state.finished) return finish();
    OilChart.latest();
    send('next');
  };
  $('forward').onclick = () => { OilChart.latest(); send('fast'); };

  const input = $('limitValue');
  function editOrder(isLimit) {
    editingLimit = isLimit;
    toggle($('marketMode'), !isLimit);
    toggle($('limitMode'), isLimit);
    $('limitBox').hidden = !isLimit;
    $('orderError').textContent = '';
    $('orderNote').textContent = isLimit ?
      '从下一分钟起撮合，限价平仓会占用可平手数。可点「挂单」查看或撤单。' :
      '开多、平空按最新价加滑点成交，开空、平多按最新价减滑点成交。本局滑点 ' + state.spec.slippage_ticks + ' 跳。';
    $('applyOrder').textContent = isLimit ? '使用限价' : '使用市价';
  }
  $('order').onclick = () => {
    pause();
    input.value = price(limit ?? state.price);
    $('fillLatest').textContent = '填入最新价 ' + price(state.price);
    editOrder(!!limit);
    $('orderSheet').showModal();
  };
  $('marketMode').onclick = () => editOrder(false);
  $('limitMode').onclick = () => editOrder(true);
  $('fillLatest').onclick = () => { input.value = price(state.price); };
  for (const [id, step] of [['minus', -1], ['plus', 1]]) {
    $(id).onclick = () => {
      input.value = price(Math.max(0.1, (input.valueAsNumber || state.price) + step * state.spec.tick_size));
    };
  }
  $('applyOrder').onclick = () => {
    if (editingLimit && !input.checkValidity()) {
      $('orderError').textContent = '请输入大于零的价格，最小变动为 0.1 元。';
      return;
    }
    limit = editingLimit ? input.valueAsNumber : null;
    $('orderSheet').close();
    refresh();
  };

  // A patch replaces the former trailing candle and appends newly closed ones.
  // On remount the iframe may receive a delta before it has the matching base.
  function merge(args) {
    if (!args.base) return args.rows;
    if (args.version === version && rows.length === args.size) return rows;
    if (version !== args.base || !rows.length || !args.rows.length) return null;
    const first = args.rows[0].t;
    let keep = rows.length;
    while (keep && rows[keep - 1].t >= first) keep--;
    if (keep === rows.length) return null;
    const next = rows.slice(0, keep).concat(args.rows).slice(-args.size);
    return next.length === args.size ? next : null;
  }
  function receive(args) {
    const incoming = args.state;
    const changed = session !== args.session_id;
    const ack = incoming.ack;
    const fresh = ack && ack !== lastAck;
    const action = pending && pending.id === ack ? pending.action : null;
    const ended = !changed && !state?.finished && incoming.finished;
    const request = !changed && action === 'tick' && afterTick;
    if (changed || action) {
      afterTick = null;
      clearTimeout(slow);
      clearTimeout(watch);
      pending = null;
    }
    if (changed) {
      pause();
      session = args.session_id;
      rows = [];
      version = null;
      limit = null;
      qty = 1;
      for (const sheet of all('dialog[open]')) sheet.close();
    }
    state = incoming;
    period = args.period;
    const next = merge(args);
    if (!next || !next.length) {
      pause();
      if (!pending) send('sync');
      return;
    }
    rows = next;
    version = args.version;
    lastAck = ack;
    if (state.finished || state.error) pause();
    if (state.finished) limit = null;
    $('app').inert = false;
    $('loading').hidden = true;
    OilChart.render({...args, rows});
    displayAccount();
    OilRecords.update(state);
    if (fresh && state.error) {
      if ($('settingsSheet').open) OilSettings.error(state.error);
      else {
        if ($('finishSheet').open) $('finishSheet').close();
        notify(state.error);
      }
    } else if (fresh) notify(state.notice);
    if (ended) {
      for (const sheet of all('dialog[open]')) sheet.close();
      finish();
    } else if (request) {
      confirmAfterTick(request);
    }
    schedule();
  }
  window.addEventListener('message', event => {
    if (event.source === parent && event.data?.type === 'streamlit:render') receive(event.data.args);
  });
  // The host's dynamic viewport sets the actual height. Never infer it from
  // screen.height or subtract offsets from an already resized iframe.
  let measured = 0;
  function fit() {
    const height = window.innerHeight;
    if (height > 0 && height !== measured) {
      measured = height;
      post('setFrameHeight', {height});
    }
  }
  window.addEventListener('resize', () => {
    fit();
    if (state && rows.length) displayAccount();
  });
  post('componentReady', {apiVersion:1});
  fit();
})();
