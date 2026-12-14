/* 待办悬浮窗（issue #49）：纯原生 DOM，不引 React，能塞进 iframe / BH。
   数据由 update(items, view) 灌入；位置/收起/顺序落 localStorage。
   view = { settings, issueLinks }；settings 是 settings.js 归一后的整份偏好。 */

const LS = {
  pos: 'concerto.float.pos',
  badgePos: 'concerto.float.badgePos',
  collapsed: 'concerto.float.collapsed',
  order: 'concerto.float.order',
};

const readJson = (key) => { try { return JSON.parse(localStorage.getItem(key) || 'null'); } catch { return null; } };
const writeJson = (key, value) => { try { localStorage.setItem(key, JSON.stringify(value)); } catch { /* 无痕模式忽略 */ } };
const num = (v) => (typeof v === 'number' && Number.isFinite(v) ? v : null);
const clamp = (v, min, max) => Math.max(min, Math.min(v, max));

/* ---------- 纯函数部分（单测直接覆盖） ---------- */

/** 徽标计数：attention = 变了 / 单已合该清；all = 全部未清待办。 */
export function badgeCount(items, rule = 'attention') {
  const list = Array.isArray(items) ? items : [];
  if (rule === 'all') return list.length;
  return list.filter((it) => it && (it.state === 'changed' || it.link === 'readyToClear')).length;
}

/** 稳定顺序：先保留 order 里仍存在的 key（按 order），其余按 seq 追加。 */
export function normalizeOrder(items, order = []) {
  const list = Array.isArray(items) ? items : [];
  const have = new Set(list.map((it) => it.key));
  const kept = [];
  for (const key of Array.isArray(order) ? order : []) {
    if (have.has(key) && !kept.includes(key)) kept.push(key);
  }
  const rest = list
    .filter((it) => !kept.includes(it.key))
    .sort((a, b) => Number(a.seq || 0) - Number(b.seq || 0))
    .map((it) => it.key);
  return kept.concat(rest);
}

const attentionRank = (it) => {
  if (it.link === 'readyToClear' || it.state === 'changed') return 0;
  if (it.stale) return 1;
  if (it.neverVerified) return 2;
  return 3;
};
const bySeq = (a, b) => Number(a.seq || 0) - Number(b.seq || 0);

/** auto：changed/readyToClear > stale > neverVerified；manual：按存下来的 order。 */
export function sortOpenItems(items, mode, order = []) {
  const list = (Array.isArray(items) ? items : []).slice();
  if (mode === 'manual') {
    const rank = new Map(normalizeOrder(list, order).map((key, i) => [key, i]));
    return list.sort((a, b) => (rank.has(a.key) ? rank.get(a.key) : 1e9) - (rank.has(b.key) ? rank.get(b.key) : 1e9) || bySeq(a, b));
  }
  return list.sort((a, b) => attentionRank(a) - attentionRank(b) || bySeq(a, b));
}

/** 卡片状态标签：一个主标签，优先级同排序。 */
export function stateTag(it) {
  if (it && it.link === 'readyToClear') return { label: '单已合 · 该清', cls: 'ready' };
  if (it && it.state === 'changed') return { label: '变了', cls: 'changed' };
  if (it && it.stale) return { label: '挂久了', cls: 'stale' };
  if (it && it.neverVerified) return { label: '未核', cls: 'muted' };
  if (it && it.state === 'unverifiable') return { label: '核不了', cls: 'muted' };
  return { label: '没变化', cls: 'muted' };
}

/** 卡片拖动阈值：合计位移超过 4px 才算拖，压住单击时克隆 ghost 造成的一下闪烁。 */
export function shouldStartDrag(dx, dy) {
  return Math.abs(dx) + Math.abs(dy) > 4;
}

/** 初始收起态只看设置：autostart 开=展开，关=只留图标（上次会话的 collapsed 不参与）。 */
export function initialCollapsed(settings) {
  return !(settings && settings.todoFloat && settings.todoFloat.autostart);
}

/** 收起/展开的唯一状态口径：先有 collapsed，再算两处显隐。
    分开算过一次就很难看：谁先谁后错一步，收起后图标就永久消失。 */
export function floatState(collapsed, visible) {
  return {
    collapsed,
    win: visible && !collapsed ? 'block' : 'none',
    icon: visible && collapsed ? 'grid' : 'none',
  };
}

/* ---------- 组件 ---------- */

export function mountOpenItemsFloat(root, opts = {}) {
  const doc = (root && root.ownerDocument) || document;
  const host = root || doc.body;
  const settings0 = opts.settings || null;
  const ac = new AbortController();
  const on = (target, type, fn, options) => target.addEventListener(type, fn, { ...(options || {}), signal: ac.signal });

  let items = [];
  let links = opts.issueLinks || {};
  let settings = settings0;
  // 初始收起态以设置为准：autostart 开=展开，关=只留图标。运行期的收/展开只写 collapsed，
  // 供同一会话内保持；下次加载仍由设置决定，不会被上次记下的 collapsed 压过。
  let collapsed = initialCollapsed(settings0);
  let visible = true;
  let order = normalizeOrder(items, readJson(LS.order) || []);
  let listDrag = null;
  let pendingDrag = null;
  let scrollRaf = 0;

  const win = doc.createElement('div');
  win.className = 'oif-win';
  win.setAttribute('role', 'dialog');
  win.setAttribute('aria-label', '待办悬浮窗');
  const bar = doc.createElement('div');
  bar.className = 'oif-bar';
  const title = doc.createElement('span');
  title.className = 'oif-t';
  title.textContent = '待办';
  const minBtn = doc.createElement('button');
  minBtn.className = 'oif-min';
  minBtn.type = 'button';
  minBtn.title = '收起';
  minBtn.setAttribute('aria-label', '收起待办');
  minBtn.textContent = '–';
  bar.append(title, minBtn);
  const body = doc.createElement('div');
  body.className = 'oif-body';
  win.append(bar, body);

  const icon = doc.createElement('div');
  icon.className = 'oif-icon';
  icon.title = '待办';
  icon.setAttribute('role', 'button');
  icon.setAttribute('aria-label', '展开待办');
  icon.tabIndex = 0;
  const iconText = doc.createElement('span');
  iconText.textContent = '待';
  const badge = doc.createElement('span');
  badge.className = 'oif-n';
  icon.append(iconText, badge);

  host.append(win, icon);
  icon.style.display = 'none';

  /* ---- 窗口/图标位置 ---- */
  const place = (el, pos, fallback) => {
    const isWin = el.classList.contains('oif-win');
    const keepX = el.offsetWidth || (isWin ? 340 : 40); // 按各自实际宽度夹，窗口不能只露个图标宽度
    const keepY = el.offsetHeight || (isWin ? 80 : 40);
    const x = num(pos && pos.x) ?? fallback.x;
    const y = num(pos && pos.y) ?? fallback.y;
    el.style.left = clamp(x, 0, Math.max(0, window.innerWidth - keepX)) + 'px';
    el.style.top = clamp(y, 0, Math.max(0, window.innerHeight - keepY)) + 'px';
    el.style.right = 'auto';
    el.style.bottom = 'auto';
  };
  const savedWin = readJson(LS.pos);
  if (savedWin) place(win, savedWin, { x: 0, y: 0 });
  else { win.style.left = Math.max(16, window.innerWidth - 372) + 'px'; win.style.top = '88px'; }
  const savedBadge = readJson(LS.badgePos);
  if (savedBadge) place(icon, savedBadge, { x: 0, y: 0 });
  else { icon.style.left = Math.max(0, window.innerWidth - 68) + 'px'; icon.style.top = Math.max(0, window.innerHeight - 68) + 'px'; }
  const savePos = (el, key) => {
    const r = el.getBoundingClientRect();
    writeJson(key, { x: Math.round(r.left), y: Math.round(r.top) });
  };

  /* ---- 拖动通用：window 级监听，不依赖 pointer capture ---- */
  function draggable(el, handle, { onPress, onDrop, ignore } = {}) {
    let drag = null;
    on(handle, 'pointerdown', (e) => {
      if (ignore && e.target.closest && e.target.closest(ignore)) return;
      if (e.button !== undefined && e.button !== 0) return;
      const r = el.getBoundingClientRect();
      drag = { ox: r.left, oy: r.top, sx: e.clientX, sy: e.clientY, moved: false };
      el.style.left = r.left + 'px';
      el.style.top = r.top + 'px';
      el.style.right = 'auto';
      el.style.bottom = 'auto';
      e.preventDefault();
      if (onPress) onPress();
    });
    on(window, 'pointermove', (e) => {
      if (!drag) return;
      const dx = e.clientX - drag.sx;
      const dy = e.clientY - drag.sy;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;
      const r = el.getBoundingClientRect();
      el.style.left = clamp(drag.ox + dx, 0, Math.max(0, window.innerWidth - r.width)) + 'px';
      el.style.top = clamp(drag.oy + dy, 0, Math.max(0, window.innerHeight - r.height)) + 'px';
    });
    on(window, 'pointerup', () => {
      if (!drag) return;
      const moved = drag.moved;
      drag = null;
      if (onDrop) onDrop(moved);
    });
  }

  draggable(win, bar, { ignore: '.oif-min', onDrop: () => savePos(win, LS.pos) });

  let iconMoved = false;
  draggable(icon, icon, {
    onPress: () => { iconMoved = false; },
    onDrop: (moved) => { iconMoved = moved; savePos(icon, LS.badgePos); },
  });

  /* ---- 收起 / 展开：两个坐标各自存 ---- */
  function applyState() {
    const st = floatState(collapsed, visible);
    win.style.display = st.win;
    icon.style.display = st.icon;
  }
  function collapse() {
    const r = win.getBoundingClientRect();
    const x = clamp(r.left, 0, Math.max(0, window.innerWidth - 40));
    const y = clamp(r.top, 0, Math.max(0, window.innerHeight - 40));
    icon.style.left = x + 'px';
    icon.style.top = y + 'px';
    icon.style.right = 'auto';
    icon.style.bottom = 'auto';
    collapsed = true;
    writeJson(LS.collapsed, true);
    // 先落坐标再隐藏：隐藏元素 getBoundingClientRect() 恒为 0，不能用来存位置。
    writeJson(LS.badgePos, { x: Math.round(x), y: Math.round(y) });
    applyState();
  }
  function expand() {
    const r = icon.getBoundingClientRect();
    collapsed = false;
    writeJson(LS.collapsed, false);
    win.style.display = visible ? 'block' : 'none'; // 先显示，才有真实尺寸可夹
    const keepX = win.offsetWidth || 340;
    const keepY = win.offsetHeight || 80;
    const x = clamp(r.left, 0, Math.max(0, window.innerWidth - keepX));
    const y = clamp(r.top, 0, Math.max(0, window.innerHeight - keepY));
    win.style.left = x + 'px';
    win.style.top = y + 'px';
    win.style.right = 'auto';
    win.style.bottom = 'auto';
    writeJson(LS.pos, { x: Math.round(x), y: Math.round(y) });
    applyState();
  }
  on(minBtn, 'click', (e) => { e.stopPropagation(); collapse(); });
  const toggleFromIcon = () => { if (!iconMoved) expand(); };
  on(icon, 'dblclick', toggleFromIcon);
  on(icon, 'keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggleFromIcon(); }
  });

  /* ---- 列表：渲染 + 拖动排序 ---- */
  function renumber() {
    const cards = body.querySelectorAll('.oif-item');
    for (let i = 0; i < cards.length; i += 1) {
      const idx = cards[i].querySelector('.oif-idx');
      if (idx) idx.textContent = String(i + 1);
    }
    // 幽灵卡是 cloneNode 副本，不跟着 body 走；按原卡当前序号补一次，否则拖完才变号。
    if (listDrag) syncGhostIndex(listDrag.card, listDrag.ghost);
  }

  function syncGhostIndex(card, ghost) {
    const cards = body.querySelectorAll('.oif-item');
    const at = Array.prototype.indexOf.call(cards, card);
    const idx = ghost.querySelector('.oif-idx');
    if (at >= 0 && idx) idx.textContent = String(at + 1);
  }

  const itemLink = (it) => {
    const ids = links && links[it.key];
    return Array.isArray(ids) && ids.length ? ids.join(' ') : '';
  };

  function render() {
    if (listDrag) return;
    const showLinks = !(settings && settings.ui && settings.ui.showIssueLinks === false);
    const mode = (settings && settings.openItems && settings.openItems.sortMode) || 'auto';
    const rule = (settings && settings.openItems && settings.openItems.badgeRule) || 'attention';
    const scrollTop = body.scrollTop;
    body.textContent = '';
    const sorted = sortOpenItems(items, mode, order);
    if (!sorted.length) {
      const empty = doc.createElement('div');
      empty.className = 'oif-empty';
      empty.textContent = '没有待办了 🎉';
      body.appendChild(empty);
    }
    sorted.forEach((it, i) => {
      const tag = stateTag(it);
      const link = itemLink(it);
      const card = doc.createElement('div');
      card.className = 'oif-item';
      card.dataset.key = it.key;

      const grip = doc.createElement('span');
      grip.className = 'oif-grip';
      grip.title = '拖动排序';
      grip.textContent = '⠿';

      const row = doc.createElement('div');
      row.className = 'oif-row';
      const idx = doc.createElement('span');
      idx.className = 'oif-idx';
      idx.textContent = String(i + 1);
      const name = doc.createElement('b');
      name.className = 'oif-name';
      name.textContent = it.title || it.key;
      const st = doc.createElement('span');
      st.className = 'oif-st ' + tag.cls;
      st.textContent = tag.label;
      row.append(idx, name, st);
      if (showLinks && link) {
        const issue = doc.createElement('span');
        issue.className = 'oif-issue';
        issue.textContent = link;
        row.appendChild(issue);
      }

      const ops = doc.createElement('div');
      ops.className = 'oif-ops';
      const go = doc.createElement('button');
      go.type = 'button';
      go.className = 'oif-op';
      go.textContent = '讨论';
      go.addEventListener('click', () => {
        const text = `处理待办 ${i + 1}：${it.title || it.key}${link ? `（关联 ${link}）` : ''}`;
        if (opts.onDiscuss) opts.onDiscuss(text);
      });
      const verify = doc.createElement('button');
      verify.type = 'button';
      verify.className = 'oif-op';
      verify.textContent = it.verifiedAt ? '已验证' : '验证';
      verify.disabled = Boolean(it.verifiedAt);
      verify.addEventListener('click', () => { if (!verify.disabled && opts.onVerify) opts.onVerify(it.key); });
      const clear = doc.createElement('button');
      clear.type = 'button';
      clear.className = 'oif-op';
      clear.textContent = '清理';
      clear.disabled = !it.verifiedAt;
      clear.addEventListener('click', () => { if (!clear.disabled && opts.onClear) opts.onClear(it.key); });
      ops.append(go, verify, clear);

      card.append(grip, row);
      if (it.reason) {
        const detail = doc.createElement('div');
        detail.className = 'oif-d';
        detail.textContent = String(it.reason);
        card.appendChild(detail);
      }
      card.appendChild(ops);
      body.appendChild(card);
      bindItemDrag(card);
    });
    body.scrollTop = scrollTop;
    const n = badgeCount(items, rule);
    badge.textContent = String(n);
    badge.style.display = n ? 'grid' : 'none';
    if (!collapsed) win.style.display = visible ? 'block' : 'none';
  }

  function moveTo(before) {
    const card = listDrag.card;
    const cards = Array.prototype.slice.call(body.querySelectorAll('.oif-item'));
    const offsets = cards.map((k) => k.offsetTop);
    if (before) body.insertBefore(card, before); else body.appendChild(card);
    cards.forEach((k, i) => {
      if (k === card) return;
      const d = offsets[i] - k.offsetTop;
      if (!d || !k.animate) return;
      k.animate([{ transform: `translateY(${d}px)` }, { transform: 'none' }], { duration: 180, easing: 'cubic-bezier(.2,.8,.2,1)' });
    });
  }

  function updateDrag() {
    if (!listDrag) return;
    const g = listDrag;
    g.ghost.style.top = (g.lastY - g.offY) + 'px';
    g.ghost.style.left = (g.lastX - g.offX) + 'px';
    const gr = g.ghost.getBoundingClientRect();
    const mid = gr.top + gr.height / 2;
    const kids = Array.prototype.filter.call(body.querySelectorAll('.oif-item'), (k) => k !== g.card);
    let before = null;
    for (const k of kids) {
      const r = k.getBoundingClientRect();
      if (mid < r.top + r.height / 2) { before = k; break; }
    }
    if (before) { if (g.card.nextElementSibling !== before) moveTo(before); }
    else if (body.lastElementChild !== g.card) moveTo(null);
    renumber();
  }

  function autoScroll() {
    cancelAnimationFrame(scrollRaf);
    (function tick() {
      if (!listDrag) return;
      const r = body.getBoundingClientRect();
      const y = listDrag.lastY;
      let step = 0;
      if (y < r.top + 40) step = -7;
      else if (y > r.bottom - 40) step = 7;
      if (step) {
        const before = body.scrollTop;
        body.scrollTop += step;
        if (body.scrollTop !== before) updateDrag();
      }
      scrollRaf = requestAnimationFrame(tick);
    })();
  }

  function beginDrag(p, e) {
    const { card, r } = p;
    const ghost = card.cloneNode(true);
    ghost.classList.add('oif-ghost');
    ghost.style.width = r.width + 'px';
    ghost.style.left = r.left + 'px';
    ghost.style.top = r.top + 'px';
    doc.body.appendChild(ghost);
    syncGhostIndex(card, ghost);
    card.classList.add('oif-slot');
    listDrag = { card, ghost, offX: e.clientX - r.left, offY: e.clientY - r.top, lastX: e.clientX, lastY: e.clientY };
    autoScroll();
  }

  function bindItemDrag(card) {
    const grip = card.querySelector('.oif-grip');
    if (!grip) return;
    grip.addEventListener('pointerdown', (e) => {
      if (e.button !== undefined && e.button !== 0) return;
      e.preventDefault();
      e.stopPropagation();
      // 先只记按下点；过了 shouldStartDrag 阈值才真的克隆 ghost（单击不再闪一下）。
      pendingDrag = { card, sx: e.clientX, sy: e.clientY, r: card.getBoundingClientRect() };
    });
  }

  on(window, 'pointermove', (e) => {
    if (!listDrag) {
      if (!pendingDrag) return;
      if (!shouldStartDrag(e.clientX - pendingDrag.sx, e.clientY - pendingDrag.sy)) return;
      const p = pendingDrag;
      pendingDrag = null;
      beginDrag(p, e);
      return;
    }
    listDrag.lastX = e.clientX;
    listDrag.lastY = e.clientY;
    updateDrag();
  });
  on(window, 'pointerup', () => {
    pendingDrag = null;
    if (!listDrag) return;
    cancelAnimationFrame(scrollRaf);
    const card = listDrag.card;
    listDrag.ghost.remove();
    card.classList.remove('oif-slot');
    listDrag = null;
    order = Array.prototype.map.call(body.querySelectorAll('.oif-item'), (x) => x.dataset.key);
    writeJson(LS.order, order);
    render();
  });

  /* ---- 对外接口 ---- */
  function setVisible(next) {
    visible = Boolean(next);
    applyState();
  }

  function update(nextItems, nextView) {
    items = Array.isArray(nextItems) ? nextItems : [];
    if (nextView) {
      if (nextView.settings) settings = nextView.settings;
      if (nextView.issueLinks) links = nextView.issueLinks;
    }
    order = normalizeOrder(items, readJson(LS.order) || []);
    render();
  }

  function destroy() {
    cancelAnimationFrame(scrollRaf);
    // 拖动中被销毁时幽灵卡挂在 document.body 上，不属于 win，得自己收走。
    if (listDrag) {
      listDrag.ghost.remove();
      listDrag.card.classList.remove('oif-slot');
      listDrag = null;
    }
    pendingDrag = null;
    ac.abort();
    win.remove();
    icon.remove();
  }

  applyState();
  render();

  return { update, setVisible, destroy };
}
