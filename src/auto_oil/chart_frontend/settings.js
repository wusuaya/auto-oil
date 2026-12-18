/* Dates are Beijing wall-clock strings throughout, including on devices abroad. */
(() => {
  'use strict';
  const sheet = document.getElementById('settingsSheet');
  const days = [1, 3, 5, 10, 20, 60];
  sheet.innerHTML = `
    <div class="settings-head">
      <header class="sheetbar">
        <h2 id="settingsTitle">训练设置</h2>
        <button type="button" data-close aria-label="关闭训练设置">×</button>
      </header>
      <div class="current-round">
        <span>本局时段（北京时间）</span>
        <button type="button" data-restart>重练本局</button>
        <div data-range></div>
      </div>
    </div>
    <form novalidate>
      <div class="seg" role="group" aria-label="训练方式" data-choice="mode">
        <button type="button" value="random">随机训练</button>
        <button type="button" value="manual">手动选时</button>
      </div>
      <div data-random>
        <h3>训练天数（交易日）</h3>
        <div class="seg" role="group" aria-label="训练天数（交易日）" data-choice="days">
          ${days.map(d => `<button type="button" value="${d}">${d}天</button>`).join('')}
        </div>
        <h3>随机范围</h3>
        <div class="seg" role="group" aria-label="随机范围" data-choice="scope">
          <button type="button" value="all">全部行情</button>
          <button type="button" value="range">指定日期</button>
        </div>
      </div>
      <p data-limits></p>
      <p data-gap hidden></p>
      <div data-dates>
        <div class="date-row">
          <span>开始</span>
          <input type="date" name="start" aria-label="开始日期" required>
          <input type="time" name="start_time" aria-label="开始时间" required>
        </div>
        <div class="date-row">
          <span>结束</span>
          <input type="date" name="end" aria-label="结束日期" required>
          <input type="time" name="end_time" aria-label="结束时间" required>
        </div>
      </div>
      <p data-rule></p>
      <details>
        <summary>资金与交易成本</summary>
        <div class="pair">
          <label>初始资金（元）<input type="number" name="cash" inputmode="decimal" min="10000" max="100000000" step="any" required></label>
          <label>保证金率（%）<input type="number" name="margin" inputmode="decimal" min="1" max="100" step="any" required></label>
          <label>开仓费（元/手）<input type="number" name="open" inputmode="decimal" min="0" max="1000" step="any" required></label>
          <label>平昨费（元/手）<input type="number" name="close" inputmode="decimal" min="0" max="1000" step="any" required></label>
          <label>平今费（元/手）<input type="number" name="today" inputmode="decimal" min="0" max="1000" step="any" required></label>
          <label>滑点（跳）<input type="number" name="slip" inputmode="numeric" min="0" max="20" step="1" required></label>
        </div>
      </details>
      <div class="settings-actions">
        <div class="error" role="alert"></div>
        <button type="submit" class="primary">随机开始</button>
      </div>
    </form>`;
  sheet.setAttribute('aria-labelledby', 'settingsTitle');

  const find = selector => sheet.querySelector(selector);
  const form = find('form');
  const inputs = [...form.querySelectorAll('input')];
  const choices = [...form.querySelectorAll('[data-choice]')];
  const details = find('details');
  const alert = find('.error');
  let initial, selection;

  function error(text, field) {
    alert.textContent = text || '';
    for (const input of inputs) input.removeAttribute('aria-invalid');
    if (field) {
      if (details.contains(field)) details.open = true;
      field.setAttribute('aria-invalid', 'true');
      field.focus({preventScroll: true});
      field.scrollIntoView({block: 'center'});
    } else if (text && sheet.open) {
      alert.scrollIntoView({block: 'nearest'});
    }
  }

  function refresh() {
    const manual = selection.mode === 'manual';
    const dates = manual || selection.scope === 'range';
    for (const group of choices) {
      const selected = String(selection[group.dataset.choice]);
      for (const button of group.children) {
        button.classList.toggle('active', button.value === selected);
        button.setAttribute('aria-pressed', String(button.value === selected));
      }
    }
    find('[data-random]').hidden = manual;
    find('[data-dates]').hidden = !dates;
    for (const input of inputs) {
      if (input.type === 'time') input.hidden = input.disabled = !manual;
      if (input.type === 'date') input.disabled = !dates;
    }
    find('[data-rule]').textContent = manual
      ? '按北京时间选择，休市时段自动跳过。'
      : '随机抽取连续交易日，包含对应夜盘。';
    find('[type="submit"]').textContent = manual ? '开始训练' : `随机开始 · ${selection.days} 个交易日`;
    error('');
  }

  function open(state) {
    initial = state.config;
    const {mode = 'random', scope = 'all', days = 5} = initial;
    selection = {mode, scope, days};
    find('[data-range]').textContent = state.range;
    find('[data-gap]').hidden = !state.data_gap;
    find('[data-gap]').textContent = state.data_gap || '';
    const first = state.earliest.slice(0, 10);
    const last = state.latest.slice(0, 10);
    find('[data-limits]').textContent = `可选日期　${first} 至 ${last}`;
    for (const input of inputs) {
      if (input.type === 'date') {
        input.min = first;
        input.max = last;
      }
      input.value = initial[input.name];
    }
    details.open = false;
    refresh();
    if (!sheet.open) sheet.showModal();
    sheet.scrollTop = 0;
  }

  for (const group of choices) {
    const key = group.dataset.choice;
    for (const button of group.children) {
      button.onclick = () => {
        selection[key] = key === 'days' ? Number(button.value) : button.value;
        refresh();
      };
    }
  }
  form.oninput = () => error('');
  find('[data-restart]').onclick = () => window.newRound('restart');
  form.onsubmit = event => {
    event.preventDefault();
    // Even hidden dates and times must be well-formed for the server.
    const config = {...initial, ...selection};
    for (const input of inputs) {
      if (input.disabled) continue;
      const numeric = input.type === 'number';
      if (!input.checkValidity()) {
        const label = input.getAttribute('aria-label') || input.parentElement.textContent;
        if (numeric) {
          const suffix = input.name === 'slip' ? '的整数' : '的数值';
          return error(`${label}请填写 ${input.min} 至 ${input.max} ${suffix}。`, input);
        }
        return error(`请在行情范围内选择有效的${label}。`, input);
      }
      if (numeric) config[input.name] = input.valueAsNumber;
      else config[input.name] = input.type === 'time' ? input.value.slice(0, 5) : input.value;
    }
    if (config.start > config.end) {
      return error('结束日期不能早于开始日期。', form.elements.end);
    }
    if (config.mode === 'manual') {
      // A later quick-random action should not be limited to this manual interval.
      config.scope = 'all';
      if (config.start === config.end && config.start_time >= config.end_time) {
        return error('结束时间须晚于开始时间。', form.elements.end_time);
      }
    }
    error('');
    window.newRound('settings', {config});
  };

  window.OilSettings = {open, error};
})();
