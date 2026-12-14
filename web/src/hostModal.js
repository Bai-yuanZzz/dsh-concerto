import { useLayoutEffect, useState } from 'react';

const KEY = '__codeStudioHostModalV1';
const FRAME = {};
const LOCAL_VARS = [
  '--bg', '--panel', '--card', '--card-2', '--line', '--line-soft', '--text', '--muted',
  '--accent', '--accent-weak', '--accent-line', '--done', '--run', '--fail', '--review',
  '--radius', '--shadow', '--shadow-lg', '--glow', '--ease', '--px', '--z-index-overlay',
];

export function createHostModalState(host) {
  return {
    host, openCount: 0, frames: new Map(), root: null, style: null, saved: null, vars: new Set(),
    stack: [], listeners: new Map(),
  };
}

export function openHostModal(state, token) {
  const first = state.openCount === 0;
  let frame = state.frames.get(token);
  if (!frame) {
    frame = { count: 0, observer: null };
    state.frames.set(token, frame);
  }
  frame.count += 1;
  state.openCount += 1;
  return { first, frame };
}

export function closeHostModal(state, token, force = false) {
  let frame = state.frames.get(token);
  if (!frame) return { last: false, frame: null };
  const count = force ? frame.count : 1;
  frame.count = Math.max(0, frame.count - count);
  state.openCount = Math.max(0, state.openCount - count);
  if (!frame.count) state.frames.delete(token);
  else frame = null;
  return { last: state.openCount === 0, frame };
}

function notifyStack(state) {
  for (const listeners of state.listeners.values()) for (const listener of [...listeners]) listener();
}

function sameOriginHost(win) {
  let host = null;
  try {
    const parent = win.parent;
    if (!parent || parent === win || !parent.document) return null;
    host = parent;
    while (host.parent !== host && host.parent.document) host = host.parent;
    return host;
  } catch {
    // 跨域顶层不可读时，仍使用已访问到的最近同源宿主。
    return host;
  }
}

function copyAttr(source, target, name) {
  const value = source.getAttribute(name);
  if (value == null) target.removeAttribute(name);
  else target.setAttribute(name, value);
}

function syncRoot(win, state) {
  const root = state.root;
  if (!root) return;
  const html = win.document.documentElement;
  const computed = win.getComputedStyle(html);
  const names = new Set(LOCAL_VARS);
  for (let i = 0; i < computed.length; i++) {
    const name = computed[i];
    if (name.startsWith('--')) names.add(name);
  }
  for (const name of state.vars) if (!names.has(name)) root.style.removeProperty(name);
  for (const name of names) {
    const value = computed.getPropertyValue(name).trim();
    if (value) root.style.setProperty(name, value);
    else root.style.removeProperty(name);
  }
  state.vars = names;
  root.style.font = win.getComputedStyle(win.document.body).font;
  copyAttr(html, root, 'data-theme');
  copyAttr(html, root, 'dir');
  copyAttr(html, root, 'lang');
  root.classList.toggle('dark', html.classList.contains('dark'));
}

function ensureRoot(state, cssText) {
  if (state.root?.isConnected) return state.root;
  const doc = state.host.document;
  const root = doc.createElement('div');
  const style = doc.createElement('style');
  root.className = 'concerto-host-modal-root';
  style.textContent = cssText;
  root.appendChild(style);
  doc.body.appendChild(root);
  state.root = root;
  state.style = style;
  return root;
}

function saveStyle(el, name) {
  return { el, name, value: el.style.getPropertyValue(name), priority: el.style.getPropertyPriority(name) };
}

function restoreStyle(saved) {
  if (saved.value) saved.el.style.setProperty(saved.name, saved.value, saved.priority);
  else saved.el.style.removeProperty(saved.name);
}

export function lockHost(state) {
  const { host, root } = state;
  const doc = host.document;
  const html = doc.documentElement;
  const body = doc.body;
  const active = doc.activeElement;
  const siblings = [...body.children].filter((el) => el !== root).map((el) => ({
    el, aria: el.getAttribute('aria-hidden'), inert: el.getAttribute('inert'),
  }));
  for (const { el } of siblings) {
    el.setAttribute('aria-hidden', 'true');
    el.setAttribute('inert', '');
  }
  const bodyStyle = host.getComputedStyle(body);
  const scrolling = /^(auto|scroll)$/.test(bodyStyle.overflowY) && body.scrollHeight > body.clientHeight
    ? body : doc.scrollingElement || html;
  const saved = {
    active, siblings,
    styles: [...new Set([html, body, scrolling])].flatMap((el) => [
      saveStyle(el, 'overflow'), saveStyle(el, 'overflow-x'), saveStyle(el, 'overflow-y'),
      ...(el === scrolling ? [saveStyle(el, 'padding-right')] : []),
    ]),
  };
  html.style.setProperty('overflow', 'hidden');
  body.style.setProperty('overflow', 'hidden');
  const scrollbar = Math.max(0, host.innerWidth - html.clientWidth);
  if (scrollbar) {
    const padding = Number.parseFloat(host.getComputedStyle(scrolling).paddingRight) || 0;
    scrolling.style.setProperty('padding-right', `${padding + scrollbar}px`);
  }
  return saved;
}

export function release(state, token, force = false, lease = null) {
  const result = closeHostModal(state, token, force);
  result.frame?.observer?.disconnect();
  const count = state.stack.length;
  state.stack = state.stack.filter((entry) => force ? entry.token !== token : entry !== lease);
  if (force) state.listeners.delete(token);
  if (state.stack.length !== count) notifyStack(state);
  if (!result.last) return;
  const saved = state.saved;
  state.saved = null;
  if (saved) {
    for (const { el, aria, inert } of saved.siblings) {
      if (aria == null) el.removeAttribute('aria-hidden');
      else el.setAttribute('aria-hidden', aria);
      if (inert == null) el.removeAttribute('inert');
      else el.setAttribute('inert', inert);
    }
    for (const style of saved.styles) restoreStyle(style);
  }
  state.root?.remove();
  state.root = null;
  state.style = null;
  const active = saved?.active;
  state.host.requestAnimationFrame(() => {
    if (state.openCount === 0 && active?.isConnected) active.focus({ preventScroll: true });
  });
}

let activeState = null;
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (activeState) release(activeState, FRAME, true);
  });
}

function acquire(win, cssText) {
  const host = sameOriginHost(win);
  if (!host) return null;
  const state = host[KEY] || (host[KEY] = createHostModalState(host));
  activeState = state;
  const root = ensureRoot(state, cssText);
  const { first, frame } = openHostModal(state, FRAME);
  if (first) state.saved = lockHost(state);
  syncRoot(win, state);
  if (!frame.observer) {
    const observer = new win.MutationObserver(() => syncRoot(win, state));
    observer.observe(win.document.documentElement, {
      attributes: true, attributeFilter: ['class', 'style', 'data-theme', 'dir', 'lang'],
    });
    frame.observer = observer;
  }
  let released = false;
  const lease = {
    token: FRAME,
    root,
    isTop: () => state.stack[state.stack.length - 1] === lease,
    subscribe(listener) {
      let listeners = state.listeners.get(FRAME);
      if (!listeners) state.listeners.set(FRAME, listeners = new Set());
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
        if (!listeners.size) state.listeners.delete(FRAME);
      };
    },
    release() {
      if (released) return;
      released = true;
      release(state, FRAME, false, lease);
    },
  };
  state.stack.push(lease);
  notifyStack(state);
  return lease;
}

const LOCAL_MODAL = { root: undefined, isTop: true };

// null = 等同源宿主 root 就绪；独立/跨域沿用 React Aria 原 portal。
export function useHostModal(cssText) {
  const [modal, setModal] = useState(() => sameOriginHost(window) ? null : LOCAL_MODAL);
  useLayoutEffect(() => {
    const lease = acquire(window, cssText);
    if (!lease) {
      setModal(LOCAL_MODAL);
      return;
    }
    const update = () => setModal({ root: lease.root, isTop: lease.isTop() });
    const unsubscribe = lease.subscribe(update);
    update();
    return () => {
      unsubscribe();
      lease.release();
    };
  }, [cssText]);
  return modal;
}
