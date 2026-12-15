import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Button } from '@heroui/react/button';
import { Chip } from '@heroui/react/chip';
import { Card } from '@heroui/react/card';
import { Input } from '@heroui/react/input';
import { SearchField } from '@heroui/react/search-field';
import { Tooltip } from '@heroui/react/tooltip';
import { Modal } from '@heroui/react/modal';
import { Switch } from '@heroui/react/switch';
import { createGrowthTree, buildRounds } from './pixel/growthTree.js';
import { createTimeline } from './pixel/timeline.js';
import { useHostModal } from './hostModal.js';
import { SettingsModal, SettingsPanel } from './settingsModal.js';
import { loadSettings, onSettingsChange } from './settings.js';
import { mountOpenItemsFloat } from './openItemsFloat.js';
import { parseInline, parseReport } from './report.js';
import hostModalCss from '../host-modal.css?inline';

const SID = () => (window.__CONCERTO__ && window.__CONCERTO__.sid) || '';
const DIR = () => (window.__CONCERTO__ && window.__CONCERTO__.dir) || '';
/* 面板令牌：bootstrap 注入，只有这份页面拿得到。待办销账（openItemVerify/Clear）凭它放行，Agent 没有。 */
const PANEL_TOKEN = () => (window.__CONCERTO__ && window.__CONCERTO__.panelToken) || '';
const NEEDS_PANEL_TOKEN = new Set(['openItemVerify', 'openItemClear']);

async function api(path, body) {
  const q = 'sid=' + encodeURIComponent(SID()) + '&dir=' + encodeURIComponent(DIR());
  const r = await fetch(path + (path.includes('?') ? '&' : '?') + q, body
    ? { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) }
    : { method: 'GET' });
  let j = null; try { j = await r.json(); } catch { /* 非 JSON */ }
  if (!r.ok) throw new Error((j && j.error) || ('HTTP ' + r.status));
  return j;
}

const tagOf = (s) => (s === 'DONE' ? 'done'
  : s === 'REVIEW' ? 'review'
  : (s === 'FAILED' || s === 'BLOCKED' || s === 'CANCELLED') ? 'fail'
  : (s === 'RUNNING' || s === 'READY') ? 'run' : '');

/* 状态口径唯一来源：台账有 status 就用它；派出去但还没回写 status（有 childId）算进行中；
   其余（含空 status）算待派。列表行、统计卡、颜色、筛选全部走这两个函数。 */
const statusOf = (it) => {
  const s = it && it.status;
  if (s && s !== 'PENDING') return s;
  return it && it.childId ? 'RUNNING' : 'READY';
};
const statusLabel = (it) => {
  const s = statusOf(it);
  return s === 'READY' ? '待派' : s === 'RUNNING' ? '进行中' : s;
};

/* 待办（open.json 人工核对项）的展示口径：状态值是后端 decorateRows 的 state，link 是关联单的进度 */
const OI_STATE = { changed: '有变化', unchanged: '没变化', unverifiable: '核不了' };
const OI_LINK = { readyToClear: '单已合 · 该清了', inProgress: '单在飞', noIssue: '该开单' };
const oiTag = (it) => (it.link === 'readyToClear' ? 'done' : it.link === 'inProgress' ? 'run' : it.state === 'changed' ? 'review' : '');

/* tag 只有一种样式：chip。空/非数组一律不渲染。 */
function TagList({ tags }) {
  const list = Array.isArray(tags) ? tags.filter(Boolean) : [];
  if (!list.length) return null;
  return list.map((t) => <span key={String(t)} className="chip sm">{String(t)}</span>);
}

/* 主题已交还宿主：颜色/深浅色全部走 concerto.css 的 --dsw-alias 令牌 +
   main.jsx 的 syncTheme 跟随，不再有面板自绘背景/玻璃/渐变。 */

// ---- 像素生长树 + 时间轴（监控面板 v2，真实数据直绘） ----
function PixelBoard({ issues, sel, onSelect }) {
  const svgRef = useRef(null);
  const cvRef = useRef(null);
  const tlRef = useRef(null);
  const wrapRef = useRef(null);
  const inst = useRef({});
  const roundsRef = useRef([]);
  const onSelectRef = useRef(onSelect);
  onSelectRef.current = onSelect;
  // 时间轴缩放（Alt+滚轮，剪辑软件式）：z ∈ [0.35,3]，只拉伸水平几何，记忆在 localStorage
  const [zoom, setZoom] = useState(() => {
    try {
      const v = Number(localStorage.getItem('concerto.zoom'));
      return v >= 0.35 && v <= 3 ? v : 1;
    } catch { return 1; }
  });
  const zoomRef = useRef(zoom);
  const pendingScroll = useRef(null); // 缩放后要设置的 scrollLeft（锚点保持）
  useEffect(() => {
    inst.current.tree = createGrowthTree(svgRef.current, {
      onSelect: (id) => onSelectRef.current(id),
      canvas: cvRef.current, wrap: wrapRef.current,
    });
    inst.current.tl = createTimeline(tlRef.current, {
      onScroll: (px) => { if (wrapRef.current) wrapRef.current.scrollLeft = px; },
      onPickRound: (ri) => {
        const r = roundsRef.current[ri];
        if (!r || !r.items.length) return;
        onSelectRef.current(r.items[0].id);
        if (wrapRef.current) wrapRef.current.scrollLeft = Math.max(0, r.x0 - 60);
      },
    });
    const wrap = wrapRef.current;
    inst.current.onWrapScroll = () => inst.current.tl.sync({
      scrollLeft: wrap.scrollLeft, clientWidth: wrap.clientWidth, scrollWidth: wrap.scrollWidth,
    });
    wrap.addEventListener('scroll', inst.current.onWrapScroll);
    // Alt+滚轮缩放：以鼠标位置为锚，锚点指的轮次缩放后保持不动
    const onWheel = (e) => {
      if (!e.altKey) return;
      e.preventDefault();
      const zOld = zoomRef.current;
      const zNew = Math.min(3, Math.max(0.35, zOld * (e.deltaY < 0 ? 1.15 : 1 / 1.15)));
      if (Math.abs(zNew - zOld) < 0.001) return;
      const rect = wrap.getBoundingClientRect();
      const anchor = Math.max(0, Math.min(wrap.clientWidth, e.clientX - rect.left));
      const px = wrap.scrollLeft + anchor;
      zoomRef.current = zNew;
      try { localStorage.setItem('concerto.zoom', String(zNew)); } catch { /* ignore */ }
      pendingScroll.current = px * (zNew / zOld) - anchor;
      setZoom(zNew);
    };
    wrap.addEventListener('wheel', onWheel, { passive: false });
    const tlEl = tlRef.current;
    if (tlEl) tlEl.addEventListener('wheel', onWheel, { passive: false });
    return () => {
      wrap.removeEventListener('scroll', inst.current.onWrapScroll);
      wrap.removeEventListener('wheel', onWheel);
      if (tlEl) tlEl.removeEventListener('wheel', onWheel);
      if (inst.current.tree && inst.current.tree.stop) inst.current.tree.stop();
    };
  }, []);
  useEffect(() => {
    const rounds = buildRounds(issues, 2, zoom);
    roundsRef.current = rounds;
    if (inst.current.tree) inst.current.tree.update(issues, sel, zoom);
    if (inst.current.tl) inst.current.tl.update(rounds);
    if (pendingScroll.current != null && wrapRef.current) {
      wrapRef.current.scrollLeft = Math.max(0, pendingScroll.current);
      pendingScroll.current = null;
    }
    if (inst.current.onWrapScroll) inst.current.onWrapScroll();
  }, [issues, sel, zoom]);
  return (
    <div className="pxboard">
      <div className="gtreewrap" ref={wrapRef}>
        <div className="gtreeinner">
          <canvas ref={cvRef} className="gtreecv" height="220" />
          <svg ref={svgRef} className="gtree" height="220" />
        </div>
      </div>
      <div ref={tlRef} />
    </div>
  );
}

// ---- 工作状态图 ----
function Graph({ issues }) {
  const boxRef = useRef(null);
  return (
    <div className="graph" ref={boxRef}>
      <GraphSvg boxRef={boxRef} issues={issues} />
    </div>
  );
}
function GraphSvg({ boxRef, issues }) {
  const [W, setW] = useState(520);
  useEffect(() => {
    const read = () => { if (boxRef.current) setW(Math.max(boxRef.current.clientWidth || 520, 320)); };
    read();
    window.addEventListener('resize', read);
    return () => window.removeEventListener('resize', read);
  }, [boxRef]);
  const H = 178;
  const repos = [];
  for (const it of issues) {
    const name = String(it.repoName || (it.__dir ? it.__dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '')) || '(未归属)';
    let g = repos.find((r) => r.name === name);
    if (!g) { g = { name, issues: [] }; repos.push(g); }
    g.issues.push(it);
  }
  if (!repos.length) return <svg viewBox={'0 0 ' + W + ' ' + H} width="100%" height={H}><text x="14" y={H / 2} className="nsub">还没有 issue，备单后出现在这里</text></svg>;
  const rootX = 40, regX = Math.min(170, W * 0.34), issX = Math.max(regX + 130, W - 120);
  const rootY = H / 2, topPad = 20, band = H / repos.length;
  const line = (x1, y1, x2, y2) => <path key={'l' + x1 + y1 + x2 + y2} d={'M' + x1 + ' ' + y1 + ' C' + ((x1 + x2) / 2) + ' ' + y1 + ' ' + ((x1 + x2) / 2) + ' ' + y2 + ' ' + x2 + ' ' + y2} className="edge" />;
  const nodes = [];
  const edges = [];
  const circles = [];
  const texts = [];
  circles.push(<circle key="root" cx={rootX} cy={rootY} r={12} className="node root" />);
  texts.push(<text key="roott" x={rootX} y={rootY - 19} className="nlabel" textAnchor="middle">workspace</text>);
  texts.push(<text key="roots" x={rootX} y={rootY + 25} className="nsub" textAnchor="middle">{issues.length + ' issue'}</text>);
  repos.forEach((g, i) => {
    const ris = g.issues;
    const ry = topPad + ((H - topPad * 2) / repos.length) * (i + 0.5);
    edges.push(line(rootX + 12, rootY, regX - 9, ry));
    const running = ris.some((x) => statusOf(x) === 'RUNNING');
    circles.push(<circle key={'r' + g.name} cx={regX} cy={ry} r={9} className={'node reg' + (running ? ' run' : '')} />);
    texts.push(<text key={'rt' + g.name} x={regX} y={ry - 16} className="nlabel" textAnchor="middle">{g.name}</text>);
    texts.push(<text key={'rs' + g.name} x={regX} y={ry + 22} className="nsub" textAnchor="middle">{ris.length + ' 个 issue'}</text>);
    const span = Math.min(band * 0.82, Math.max(ris.length - 1, 1) * 26);
    ris.forEach((it, k) => {
      const iy = ris.length === 1 ? ry : ry - span / 2 + (span / (ris.length - 1)) * k;
      edges.push(line(regX + 9, ry, issX - 6, iy));
      circles.push(<circle key={'i' + it.id} cx={issX} cy={iy} r={5.5} className={'node iss ' + tagOf(statusOf(it))} />);
      texts.push(<text key={'it' + it.id} x={issX - 12.5} y={iy + 3.5} className="nlabel" textAnchor="end">{'#' + it.id}</text>);
    });
  });
  return <svg viewBox={'0 0 ' + W + ' ' + H} width="100%" height={H}>{edges}{circles}{texts}</svg>;
}

const RAIL = [
  { id: 'rRepos', icon: '▦', title: '仓库列表' },
  { id: 'rRegion', icon: '▤', title: '折叠 / 展开左栏', nav: true },
];
/* 设置浮层（#48）：底部齿轮开界面偏好浮层，与 GitHub 设置各自独立。 */
const RAIL_BOT = [
  { id: 'rSrc', icon: '⇄', title: '数据源' },
  { id: 'rRefresh', icon: '⟳', title: '刷新' },
  { id: 'rSettings', icon: '⚙', title: '设置' },
];

/* BH 面板模式：?view=repos 只渲染仓库列表；?view=monitor 只渲染监控；
   ?view=settings 只渲染设置本体（挂进 BH bot 设置对话框的一页）。
   各 iframe 同源共享 localStorage，选中的 issue 互相跟随。 */
const VIEW = typeof window !== 'undefined' ? (new URLSearchParams(window.location.search).get('view') || '') : '';
const SOLO_REPOS = VIEW === 'repos';
const SOLO_MONITOR = VIEW === 'monitor';
const SOLO_SETTINGS = VIEW === 'settings';

export default function App({ boot }) {
  const [snap, setSnap] = useState(null);
  const [sel, setSel] = useState(() => { try { return localStorage.getItem('concerto.sel') || undefined; } catch { return undefined; } });
  const [repo, setRepo] = useState(() => { try { return localStorage.getItem('concerto.repo') || ''; } catch { return ''; } });
  const [expanded, setExpanded] = useState({});
  const [q, setQ] = useState('');
  /* 窄面板（DSH 右栏）默认分体：一次只显示一个窗格，rail 的窗格按钮切换 */
  const [sideCollapsed, setSideCollapsed] = useState(false);
  const [srcOpen, setSrcOpen] = useState(false);
  const [ghOpen, setGhOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(VIEW === 'settings');
  const [toastMsg, setToastMsg] = useState(null);
  const [loadErr, setLoadErr] = useState(null);
  const [openItems, setOpenItems] = useState(null);
  const [uiSettings, setUiSettings] = useState(() => loadSettings());
  const lastErrRef = useRef(null);

  const toast = useCallback((msg, bad) => {
    setToastMsg({ msg, bad });
    clearTimeout(toast._t);
    toast._t = setTimeout(() => setToastMsg(null), 2600);
  }, []);

  /* 世代守卫：仓库切换期间到达的旧轮询响应直接丢弃，避免把上个仓库的状态刷进来 */
  const repoRef = useRef(repo);
  repoRef.current = repo;
  const load = useCallback(async () => {
    const repoAt = repoRef.current;
    try {
      const s = await api('/concerto/api/state');
      if (repoAt === repoRef.current) { setSnap(s); setLoadErr(null); }
    }
    catch (e) {
      if (repoAt !== repoRef.current) return;
      const m = String((e && e.message) || e); setLoadErr(m); if (m !== lastErrRef.current) toast('读取失败：' + m, true); lastErrRef.current = m;
    }
  }, [toast]);

  /* 待办只读列表：走规格化入口 op=run/name=openItems（后端 op 层已注册，不在 web-server 加分支） */
  const loadOpen = useCallback(async () => {
    try {
      const r = await api('/concerto/api/action', { op: 'run', name: 'openItems', args: {} });
      if (r && r.ok && r.data) setOpenItems(r.data);
    } catch { /* 待办读失败不打扰主流程（老宿主没这个 op 时也一样） */ }
  }, []);

  useEffect(() => { load(); loadOpen(); const t = setInterval(() => { load(); loadOpen(); }, 6000); return () => clearInterval(t); }, [load, loadOpen]);

  /* 双面板跟随：仓库列表面板选中 issue/仓库 → 监控面板跟着切（storage 事件只在另一个文档触发） */
  useEffect(() => {
    if (!SOLO_MONITOR && !SOLO_REPOS) return () => undefined;
    const on = (e) => {
      if (e.key === 'concerto.sel' && e.newValue) setSel(e.newValue);
      if (e.key === 'concerto.repo') setRepo(e.newValue || '');
    };
    window.addEventListener('storage', on);
    return () => window.removeEventListener('storage', on);
  }, []);

  const pickSel = (id) => {
    setSel(id);
    try { localStorage.setItem('concerto.sel', String(id)); } catch { /* 无痕模式忽略 */ }
  };

  /* 仓库列表 → 监控：写 concerto.repo（+ 首个 issue 进 concerto.sel），再让宿主打开监控面板；
     dir 为空（「仓库列表」按钮 / 看全部）= 只清选中、退出监控，不惊动宿主。 */
  const pickRepo = (dir, firstId) => {
    setRepo(dir || '');
    try { localStorage.setItem('concerto.repo', dir || ''); } catch { /* 无痕模式忽略 */ }
    /* 换仓库时清掉旧选中，报告不再串仓（除非调用方指定了该仓的首个 issue） */
    if (firstId) pickSel(firstId); else pickSel('');
    /* 视图切换由宿主（BH 侧栏）掌握：进监控、回列表都只发消息，iframe 自己不跳转 */
    try {
      if (window.parent && window.parent !== window) {
        window.parent.postMessage({ type: dir ? 'cs-open-monitor' : 'cs-show-repos' }, location.origin);
      }
    } catch { /* 跨域忽略 */ }
  };

  const act = useCallback(async (op, extra, opts) => {
    try {
      // 待办销账要带面板令牌（后端凭它区分「面板点的」和「Agent 调的」）；其余 op 不带。
      const body = Object.assign({ op }, extra || {});
      if (op === 'run' && NEEDS_PANEL_TOKEN.has(body.name)) {
        body.args = { ...(body.args || {}), panelToken: PANEL_TOKEN() };
      }
      const r = await api('/concerto/api/action', body);
      if (r && r.text && (!(opts && opts.silent) || r.ok === false)) toast(r.text, r.ok === false);
      await load();
      return r;
    } catch (e) { toast(e.message, true); return { ok: false, error: e.message }; }
  }, [load, toast]);

  const issues = (snap && snap.issues) || [];

  /* 待办悬浮窗（#49）：设置订阅 + 挂载/卸载 + 数据灌入。
     「讨论」没有宿主注入 API（web 侧只暴露 cs-open-monitor 一种 postMessage），
     所以降级为复制到剪贴板 + toast，不伪造投递。 */
  const discuss = useCallback(async (text) => {
    try {
      if (navigator.clipboard && navigator.clipboard.writeText) {
        await navigator.clipboard.writeText(text);
        toast('已复制，粘贴到对话栏');
        return;
      }
    } catch { /* iframe 未授权剪贴板 → 走兜底 */ }
    try {
      const ta = document.createElement('textarea');
      ta.value = text;
      ta.style.cssText = 'position:fixed;left:-9999px;top:0';
      document.body.appendChild(ta);
      ta.select();
      const ok = document.execCommand && document.execCommand('copy');
      ta.remove();
      toast(ok ? '已复制，粘贴到对话栏' : '复制失败：请手动复制待办标题', !ok);
    } catch { toast('复制失败：请手动复制待办标题', true); }
  }, [toast]);

  useEffect(() => onSettingsChange(setUiSettings), []);

  const floatRef = useRef(null);
  const floatApi = useRef({});
  floatApi.current = { act, loadOpen, discuss };

  /* 待办 key → 关联单号（issue.openRef.key），供「显示关联单号」用 */
  const openIssueLinks = useMemo(() => {
    const map = {};
    for (const it of issues) {
      const key = it && it.openRef && it.openRef.key;
      if (key) (map[key] = map[key] || []).push('#' + it.id);
    }
    return map;
  }, [issues]);

  /* BH 里每个面板都是独立 iframe，iframe 内的浮层出不了自己的框（会重复出现在每个面板里）。
     要「浮在所有面板之上」得做宿主级注入（lib/client.js），本期不做：只留 DSH 独立页。 */
  useEffect(() => {
    if (VIEW !== '') return undefined;
    if (!uiSettings.todoFloat.enabled) {
      if (floatRef.current) { floatRef.current.destroy(); floatRef.current = null; }
      return undefined;
    }
    if (!floatRef.current) {
      floatRef.current = mountOpenItemsFloat(document.body, {
        settings: uiSettings,
        issueLinks: openIssueLinks,
        onVerify: (key) => { floatApi.current.act('run', { name: 'openItemVerify', args: { key } }).then(() => floatApi.current.loadOpen()); },
        onClear: (key) => { floatApi.current.act('run', { name: 'openItemClear', args: { key } }).then(() => floatApi.current.loadOpen()); },
        onDiscuss: (text) => floatApi.current.discuss(text),
      });
    }
    return undefined;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [uiSettings.todoFloat.enabled]);

  useEffect(() => {
    if (floatRef.current) floatRef.current.update(openItems ? openItems.items : [], { settings: uiSettings, issueLinks: openIssueLinks });
  }, [openItems, uiSettings, openIssueLinks]);

  useEffect(() => () => { if (floatRef.current) { floatRef.current.destroy(); floatRef.current = null; } }, []);

  const repos = (snap && snap.repos) || [];
  const workspaces = (snap && snap.workspaces) || [];

  const repoKey = (it) => String(it.repoName || (it.__dir ? it.__dir.replace(/[\\/]+$/, '').split(/[\\/]/).pop() : '')) || '(未归属)';

  const groups = useMemo(() => {
    const byRepo = new Map();
    for (const it of issues) {
      const name = repoKey(it);
      if (!byRepo.has(name)) byRepo.set(name, []);
      byRepo.get(name).push(it);
    }
    let gs = [...byRepo.keys()].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')).map((name) => ({ name, issues: byRepo.get(name) }));
    const qq = String(q || '').trim().toLowerCase();
    if (qq) {
      const m = (s) => String(s == null ? '' : s).toLowerCase().includes(qq);
      gs = gs.map((g) => ({ ...g, issues: g.issues.filter((i) => m(i.title) || m(i.id) || m(g.name)) }))
             .filter((g) => g.issues.length || m(g.name));
    }
    return gs;
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [issues, q]);

  /* 监控面板只看选中仓库（BH 双面板模式）；没选仓库就看全部 */
  const monIssues = SOLO_MONITOR && repo ? issues.filter((i) => i.__dir === repo) : issues;
  const repoMeta = repo ? repos.find((r) => r.dir === repo) : undefined;
  /* 统计卡点击 = 按状态过滤底部 issue 列表，再点一次取消；生长树始终显示全貌 */
  const [monFilter, setMonFilter] = useState(null);
  const pickFilter = (st) => setMonFilter((cur) => (cur === st ? null : st));
  const listIssues = monFilter ? monIssues.filter(MON_FILTERS[monFilter]) : monIssues;

  const cRun = monIssues.filter((i) => statusOf(i) === 'RUNNING').length;
  const cReview = monIssues.filter((i) => statusOf(i) === 'REVIEW').length;
  const cDone = monIssues.filter((i) => statusOf(i) === 'DONE').length;
  const cFail = monIssues.filter((i) => ['FAILED', 'BLOCKED', 'CANCELLED'].includes(statusOf(i))).length;
  const cQueue = monIssues.filter((i) => statusOf(i) === 'READY').length;
  const gh = (repo && snap && snap.githubByRepo && snap.githubByRepo[repo]) || (snap && snap.github) || {};
  const srcName = gh.enabled ? 'GitHub' : (snap && snap.watch && snap.watch.enabled ? '收件箱' : '本地');

  /* 选中只在本仓的 issue 里找：跨仓 id 撞号或切仓残留都不串报告 */
  const selIssue = (SOLO_MONITOR && repo ? monIssues : issues).find((i) => String(i.id) === sel);

  const railClick = (id) => {
    if (id === 'rRepos') { pickRepo(''); return; }
    if (id === 'rRegion') { setSideCollapsed((v) => !v); return; }
    if (id === 'rSrc') { setSrcOpen((v) => !v); return; }
    if (id === 'rRefresh') { act('scan'); return; }
    if (id === 'rSettings') { setSettingsOpen(true); return; }
  };
  const railOn = (id) => (id === 'rRepos' ? !repo : id === 'rRegion' ? !sideCollapsed : id === 'rSrc' ? srcOpen : false);

  const watchOn = !!(snap && snap.watch && snap.watch.enabled);
  const headTitle = repoMeta ? repoMeta.name : (repo ? repo.split(/[\\/]/).pop() : '代码总编');

  /* BH bot 设置对话框里的一页：直接内联渲染设置本体，不起浮层、不开外壳。 */
  if (SOLO_SETTINGS) {
    return (
      <div className="app solo-settings">
        <SettingsPanel />
      </div>
    );
  }

  return (
    <div className={'app' + (sideCollapsed ? ' side-collapsed' : '') + (SOLO_REPOS ? ' solo-repos' : '') + (SOLO_MONITOR ? ' solo-monitor' : '')}>
      {!SOLO_REPOS && !SOLO_MONITOR && (
      <aside className="rail">
        <div className="brand" title="Concerto">
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="#fff" strokeWidth="2.2" strokeLinecap="round" strokeLinejoin="round">
            <path d="M8.5 7.5 4.5 12l4 4.5M15.5 7.5 19.5 12l-4 4.5" />
          </svg>
        </div>
        <nav className="railnav">
          {RAIL.map((r) => (
            <Tooltip key={r.id} content={r.title}>
              <Button isIconOnly variant="light" className={'rbtn' + (railOn(r.id) ? ' on' : '')} onPress={() => railClick(r.id)}>
                <i>{r.icon}</i>
              </Button>
            </Tooltip>
          ))}
        </nav>
        <div className="railbot">
          {RAIL_BOT.map((r) => (
            <Tooltip key={r.id} content={r.title}>
              <Button isIconOnly variant="light" className={'rbtn' + (railOn(r.id) ? ' on' : '')} onPress={() => railClick(r.id)}>
                <i>{r.icon}</i>
              </Button>
            </Tooltip>
          ))}
        </div>
      </aside>
      )}

      <div className="main">
        {!SOLO_REPOS && (
        <header className="top">
          <div className="ttl">
            <span className="dot" />
            <div className="ttlwrap">
              <h1>{headTitle}</h1>
              <span className="sub2">代码总编 · 按仓库派单</span>
            </div>
            <Chip size="sm" variant="flat" className="pill">{monIssues.length + ' 个 issue'}</Chip>
          </div>
          {/* 监控是仓库面板里的一屏：rail 在这种窄窗格里不渲染，给它留一条回列表的路 */}
          {SOLO_MONITOR && (
            <Button size="sm" variant="flat" className="chip" onPress={() => pickRepo('')}>← 仓库列表</Button>
          )}
        </header>
        )}

        {loadErr && <div className="errbanner">读取失败：{loadErr}</div>}

        {srcOpen && (
          <section className="src" id="srcbar">
            <Button size="sm" variant="flat" className={'chip' + (watchOn ? ' on' : '')} onPress={() => act(watchOn ? 'watchOff' : 'watchOn')}>
              监听 <b>{watchOn ? '开' : '关'}</b>
            </Button>
          </section>
        )}

        {SOLO_REPOS ? (
          <ReposView repos={repos} workspaces={workspaces} dir={(snap && snap.dir) || ''} act={act} toast={toast} issues={issues} onOpen={pickRepo} selRepo={repo} />
        ) : (
        <main className="grid">
          {!SOLO_MONITOR && (
          <aside className="col left">
            <SearchField className="search" aria-label="搜索" value={q} onChange={setQ}>
              <SearchField.Group>
                <SearchField.SearchIcon />
                <SearchField.Input placeholder="搜索 issue / 仓库" />
              </SearchField.Group>
            </SearchField>
            <div className="secttl">仓库 <Chip size="sm" variant="flat" className="pill sm">{groups.length}</Chip></div>
            <div className="tree">
              {!groups.length && <div className="empty">还没有 issue（备单后出现在这里）</div>}
              {groups.map((g) => {
                const key = g.orphan ? '\u0000orphan' : g.name;
                const running = g.issues.some((i) => statusOf(i) === 'RUNNING');
                const open = key in expanded ? !!expanded[key] : running;
                return (
                  <div key={key}>
                    <div className={'tgroup-head' + (open ? ' open' : '') + (running ? ' running' : '')}
                         onClick={() => { setExpanded((e) => ({ ...e, [key]: !open })); if (!open && g.issues[0]) pickSel(String(g.issues[0].id)); }}>
                      <span className="caret">{open ? '▾' : '▸'}</span>
                      {running && <span className="rdot" />}
                      <span className="tname">{g.name}</span>
                      <b className="tcount">{g.issues.length}</b>
                    </div>
                    {open && (
                      <div className="tgroup-kids">
                        {!g.issues.length && <div className="empty sm">该仓库暂无 issue —— 备单或派单后出现在这里</div>}
                        {g.issues.map((it) => {
                          const id = String(it.id);
                          return (
                            <div key={id} className={'issrow' + (id === sel ? ' sel' : '')} data-st={tagOf(statusOf(it))} onClick={() => pickSel(id)}>
                              <span className="iav"><i>{'#' + id}</i></span>
                              <div className="imid">
                                <div className="ittl">{it.title || it.body || '(untitled)'}</div>
                                <div className="isub"><span className="ist">{statusLabel(it)}</span><TagList tags={it.tags} /></div>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                );
              })}
            </div>
          </aside>
          )}

          <section className="col right">
            {SOLO_MONITOR && (
              <div className="monrepo">
                <span className="tname">{repoMeta ? repoMeta.name : (repo ? repo.split(/[\\/]/).pop() : '全部仓库')}</span>
                {repoMeta && <Button size="sm" variant="light" className="gh-gear" aria-label={`${repoMeta.name} GitHub 设置`} title="GitHub 设置" onPress={() => setGhOpen(true)}>⚙</Button>}
              </div>
            )}
            <div className="secttl">{SOLO_MONITOR && repo ? '生长树' : '工作状态'}
              <span className="legend"><i className="d" />完成 <i className="v" />待合并 <i className="r" />进行 <i className="f" />失败</span>
            </div>
            {SOLO_MONITOR && !repo
              ? <div className="monempty">在左侧「仓库」面板点选一个仓库，这里显示它的生长树与报告（仓库列表里授权过的目录会出现在那边）</div>
              : SOLO_MONITOR && repo
                ? <PixelBoard issues={monIssues} sel={sel} onSelect={pickSel} />
                : <Graph issues={monIssues} />}
            <section className="mon">
              <Mc b={cRun} label="进行中" st="run" active={monFilter === 'run'} onPick={pickFilter} />
              <Mc b={cReview} label="待合并" st="review" active={monFilter === 'review'} onPick={pickFilter} />
              <Mc b={cQueue} label="待派" st="queue" active={monFilter === 'queue'} onPick={pickFilter} />
              <Mc b={cDone} label="已完成" st="done" active={monFilter === 'done'} onPick={pickFilter} />
              <Mc b={cFail} label="异常" st="fail" active={monFilter === 'fail'} onPick={pickFilter} />
              <Mc b={groups.length} label="仓库" /><Mc b={srcName} label="数据源" />
            </section>
            {!!(openItems && openItems.total) && (
              <div className="openitems">
                <div className="secttl">待办
                  <span className="legend">变 {openItems.changed} · 未核 {openItems.unverified} · 单已合 {openItems.readyToClear} · 比对 {(openItems.checkedAt || '未跑过').slice(0, 16).replace('T', ' ')}</span>
                </div>
                <div className="tree">
                  {openItems.items.map((it) => {
                    const tag = oiTag(it);
                    return (
                      <div key={it.key} className="issrow" data-st={tag} title={it.reason || ''}>
                        <span className="iav"><i>{it.seq ? '#' + it.seq : '·'}</i></span>
                        <div className="imid">
                          <div className="ittl">{it.title || it.key}</div>
                          <div className="isub">
                            <span className="ist">{OI_STATE[it.state] || it.state || '未比对'}</span>
                            {OI_LINK[it.link] && <span className={'oisum' + (it.link === 'readyToClear' ? ' ready' : '')}>{OI_LINK[it.link]}</span>}
                            <span className="oisum">{it.verifiedAt ? '已验证' : '未验证'}</span>
                            {it.stale && <span className="oisum">挂太久</span>}
                          </div>
                        </div>
                        <span className="oiacts">
                          {!it.verifiedAt && (
                            <Button size="sm" variant="flat" onPress={() => act('run', { name: 'openItemVerify', args: { key: it.key } })}>已验证</Button>
                          )}
                          <Button size="sm" variant="flat" isDisabled={!it.verifiedAt}
                            onPress={() => { if (window.confirm(`确认「${it.title || it.key}」已经做完？清掉后只留档，面板上不再显示。`)) act('run', { name: 'openItemClear', args: { key: it.key } }); }}>清理</Button>
                        </span>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
            {SOLO_MONITOR ? (
              <div className="monbottom">
                <div className="tree">
                  {!listIssues.length && <div className="empty">{monFilter ? '该状态暂无 issue，再点一次统计卡取消筛选' : '该仓库暂无 issue —— 备单或派单后出现在这里'}</div>}
                  {listIssues.map((it) => {
                    const id = String(it.id);
                    return (
                      <div key={id} className={'issrow' + (id === sel ? ' sel' : '')} data-st={tagOf(statusOf(it))} onClick={() => pickSel(id)}>
                        <span className="iav"><i>{'#' + id}</i></span>
                        <div className="imid">
                          <div className="ittl">{it.title || it.body || '(untitled)'}</div>
                          <div className="isub"><span className="ist">{statusLabel(it)}</span><TagList tags={it.tags} /></div>
                        </div>
                      </div>
                    );
                  })}
                </div>
                <div className="monreport">
                  <div className="secttl">报告
                    <span className="acts">
                      <Button size="sm" color="success" isDisabled={!(selIssue && statusOf(selIssue) === 'REVIEW')} onPress={() => sel && act('merge', { id: sel, dir: selIssue.__dir })}>合并</Button>
                      <Button size="sm" variant="flat" isDisabled={!(selIssue && statusOf(selIssue) === 'RUNNING')} onPress={() => sel && act('cancel', { id: sel, dir: selIssue.__dir })}>中止</Button>
                    </span>
                  </div>
                  <Report issue={selIssue} />
                </div>
              </div>
            ) : (
              <>
                <div className="secttl">报告
                  <span className="acts">
                    <Button size="sm" color="success" isDisabled={!(selIssue && statusOf(selIssue) === 'REVIEW')} onPress={() => sel && act('merge', { id: sel, dir: selIssue.__dir })}>合并</Button>
                    <Button size="sm" variant="flat" isDisabled={!(selIssue && statusOf(selIssue) === 'RUNNING')} onPress={() => sel && act('cancel', { id: sel, dir: selIssue.__dir })}>中止</Button>
                  </span>
                </div>
                <Report issue={selIssue} />
              </>
            )}
          </section>
        </main>
        )}
      </div>

      {SOLO_MONITOR && repoMeta && ghOpen && (
        <GithubSettings key={repo} repoDir={repo} repoName={repoMeta.name} gh={gh} act={act} onClose={() => setGhOpen(false)} />
      )}
      {settingsOpen && <SettingsModal onClose={() => setSettingsOpen(false)} />}
      {toastMsg && <div className={'toast show' + (toastMsg.bad ? ' bad' : '')}>{toastMsg.msg}</div>}
    </div>
  );
}
function Mc({ b, label, st, active, onPick }) {
  return (
    <Card
      className={'mcard' + (st ? ' clickable' : '') + (active ? ' active' : '')}
      shadow="none"
      onClick={st ? () => onPick(st) : undefined}
    ><b>{b}</b><span>{label}</span></Card>
  );
}
/* 统计卡筛选口径与 cRun/cReview/cQueue/cDone/cFail 完全一致：都走 statusOf */
const MON_FILTERS = {
  run: (i) => statusOf(i) === 'RUNNING',
  review: (i) => statusOf(i) === 'REVIEW',
  queue: (i) => statusOf(i) === 'READY',
  done: (i) => statusOf(i) === 'DONE',
  fail: (i) => ['FAILED', 'BLOCKED', 'CANCELLED'].includes(statusOf(i)),
};

export function HostModalBackdrop(props) {
  const modal = useHostModal(hostModalCss);
  if (modal === null) return null;
  const blocked = modal.root && !modal.isTop;
  return <Modal.Backdrop {...props} UNSTABLE_portalContainer={modal.root}
    isDismissable={blocked ? false : props.isDismissable}
    isKeyboardDismissDisabled={blocked || props.isKeyboardDismissDisabled} />;
}

/* BH 左侧「仓库列表」面板：授权工作区分组；展开状态只在用户操作时写入，轮询不覆盖。 */
function workspacePathKey(dir) {
  const raw = String(dir || '').trim();
  const windows = /^[a-z]:[\\/]/i.test(raw) || /^[\\/]{2}/.test(raw);
  const unc = /^[\\/]{2}/.test(raw);
  let key = raw.replace(/[\\/]+/g, windows ? '\\' : '/');
  if (unc) key = '\\' + key;
  if (!/^(?:[a-z]:[\\/]|[\\/])$/i.test(key)) key = key.replace(/[\\/]+$/, '');
  return windows ? key.toLowerCase() : key;
}
function relativeRepoPath(dir, base) {
  const root = String(base || '');
  const dirKey = workspacePathKey(dir);
  const rootKey = workspacePathKey(root);
  if (!root || dirKey === rootKey) return '';
  const boundary = dirKey.slice(rootKey.length, rootKey.length + 1);
  if (!dirKey.startsWith(rootKey) || (!/[\\/]$/.test(rootKey) && !/[\\/]/.test(boundary))) return String(dir || '');
  return String(dir || '').slice(root.length).replace(/^[\\/]+/, '');
}
function ReposView({ repos, workspaces, dir, act, toast, issues, onOpen, selRepo }) {
  const [v, setV] = useState('');
  const [removeGroup, setRemoveGroup] = useState(null);
  const [removeBusy, setRemoveBusy] = useState(false);
  const [removeError, setRemoveError] = useState('');
  const removeBusyRef = useRef(false);
  const [expanded, setExpanded] = useState(() => {
    try {
      const saved = JSON.parse(localStorage.getItem('concerto.wsExpanded.v1') || '{}');
      return saved && typeof saved === 'object' && !Array.isArray(saved) ? saved : {};
    } catch { return {}; }
  });
  const groups = useMemo(() => {
    const seen = new Set();
    const groups = workspaces.filter((workspaceDir) => {
      const key = workspacePathKey(workspaceDir);
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    }).map((workspaceDir) => ({
      key: workspacePathKey(workspaceDir), dir: workspaceDir, label: workspaceDir, repos: [],
    }));
    const byKey = new Map(groups.map((g) => [g.key, g]));
    const unmatched = [];
    for (const repo of repos) {
      const group = repo.workspaceDir && byKey.get(workspacePathKey(repo.workspaceDir));
      (group ? group.repos : unmatched).push(repo);
    }
    const currentRepo = repos.find((r) => workspacePathKey(r.dir) === workspacePathKey(dir));
    const authorizedCurrent = currentRepo?.workspaceDir && byKey.get(workspacePathKey(currentRepo.workspaceDir));
    if (authorizedCurrent) authorizedCurrent.repos.push(...unmatched);
    return groups;
  }, [repos, workspaces, dir]);
  const toggle = (key, open) => setExpanded((current) => {
    const next = { ...current, [key]: !open };
    try { localStorage.setItem('concerto.wsExpanded.v1', JSON.stringify(next)); } catch { /* 无痕模式忽略 */ }
    return next;
  });
  const metaOf = (its) => {
    const n = its.length;
    const c = (s) => its.filter((i) => statusOf(i) === s).length;
    let m = n + ' 单';
    if (c('RUNNING')) m += ' · 进行' + c('RUNNING');
    if (c('REVIEW')) m += ' · 待合' + c('REVIEW');
    if (c('DONE')) m += ' · 完' + c('DONE');
    if (c('FAILED')) m += ' · 败' + c('FAILED');
    return m;
  };
  /* 仓库状态灯：按最需要关注的单子定色 running > review > failed > done > idle */
  const stOf = (its) => {
    const c = (s) => its.filter((i) => statusOf(i) === s).length;
    if (c('RUNNING')) return 'running';
    if (c('REVIEW')) return 'review';
    if (c('FAILED')) return 'failed';
    if (c('DONE') && c('DONE') === its.length) return 'done';
    return 'idle';
  };
  const closeRemove = () => {
    if (removeBusyRef.current) return;
    setRemoveGroup(null);
    setRemoveError('');
  };
  const confirmRemove = async () => {
    if (removeBusyRef.current || !removeGroup) return;
    removeBusyRef.current = true;
    setRemoveBusy(true);
    setRemoveError('');
    try {
      const result = await act('unauthorize', { wsDir: removeGroup.dir });
      if (result?.ok) {
        setRemoveGroup(null);
        setRemoveError('');
      } else setRemoveError(result?.error || result?.text || '移除授权失败，请重试。');
    } finally {
      removeBusyRef.current = false;
      setRemoveBusy(false);
    }
  };
  return (
    <>
    <main className="wsview">
      <div className="secttl">仓库 <Chip size="sm" variant="flat" className="pill sm">{repos.length}</Chip></div>
      <div className="wsadd">
        <Input size="sm" className="input" placeholder="粘贴工作区绝对路径授权，如 D:\code" value={v} onChange={(e) => setV(e.target.value)} />
        <Button size="sm" color="primary" variant="flat" onPress={() => { const s = v.trim(); if (!s) return toast('填工作区绝对路径', true); setV(''); act('authorize', { wsDir: s }); }}>授权</Button>
      </div>
      <div className="wsgroups">
        {groups.map((g) => {
          const selected = g.repos.some((r) => r.dir === selRepo);
          const open = g.key in expanded ? !!expanded[g.key] : selected;
          const groupIssues = g.repos.flatMap((r) => issues.filter((i) => i.__dir === r.dir));
          const running = groupIssues.filter((i) => statusOf(i) === 'RUNNING').length;
          return (
            <section className="wsgroup" key={g.key}>
              <div className={'tgroup-head wsgroup-head' + (open ? ' open' : '')}
                   title={g.dir}
                   onClick={() => toggle(g.key, open)}>
                <span className="caret">{open ? '▾' : '▸'}</span>
                <span className="wsdir">{g.label}</span>
                <span className="wsmeta">{g.repos.length} 仓 · {running} 运行</span>
                <span onClick={(e) => e.stopPropagation()}>
                  <Button size="sm" variant="light" onPress={() => {
                    setRemoveGroup(g);
                    setRemoveError('');
                  }}>移除</Button>
                </span>
              </div>
              {open && <div className="wslist2 wsgroup-repos">
                {g.repos.map((r) => {
                  const its = issues.filter((i) => i.__dir === r.dir);
                  const active = selRepo === r.dir;
                  const duplicate = g.repos.filter((other) => other.name === r.name).length > 1;
                  const relative = duplicate && relativeRepoPath(r.dir, g.dir);
                  return (
                    <div key={r.dir} title={r.dir} data-st={stOf(its)} className={'wsitem' + (active ? ' active' : '')} onClick={() => onOpen(r.dir, its.length ? String(its[0].id) : undefined)}>
                      <div className="wshd">
                        <span className="wsname">{relative || r.name}</span>
                        <span className="wsmeta">{metaOf(its)}</span>
                      </div>
                      <div className="wsdesc">{r.desc || '—'}</div>
                    </div>
                  );
                })}
              </div>}
            </section>
          );
        })}
        {!repos.length && <div className="empty">还没有仓库。粘贴一个工作区绝对路径授权，或让 bot 调 concerto authorize。</div>}
      </div>
    </main>
    {removeGroup && <Modal.Root isOpen onOpenChange={(open) => { if (!open) closeRemove(); }}>
      <HostModalBackdrop className="gh-modal-backdrop" isDismissable={!removeBusy} isKeyboardDismissDisabled={removeBusy}>
        <Modal.Container className="gh-modal-container">
          <Modal.Dialog className="gh-dialog ws-remove-dialog" aria-label="移除工作区授权">
            <Modal.Header className="gh-dialog-head">
              <Modal.Heading>移除工作区授权</Modal.Heading>
              <Modal.CloseTrigger aria-label="关闭移除授权确认" isDisabled={removeBusy}>×</Modal.CloseTrigger>
            </Modal.Header>
            <Modal.Body className="gh-dialog-body">
              <p className="ws-remove-warning">此操作只取消面板授权，绝不删除磁盘文件。</p>
              <div className="gh-field">
                <span className="ws-remove-label">工作区完整路径</span>
                <code className="ws-remove-path">{removeGroup.dir}</code>
              </div>
              {removeError && <div className="gh-notice bad" role="alert">{removeError}</div>}
              <div className="gh-actions ws-remove-actions">
                <Button size="sm" variant="flat" isDisabled={removeBusy} onPress={closeRemove}>取消</Button>
                <Button size="sm" variant="danger-soft" className="ws-remove-confirm"
                  isDisabled={removeBusy} onPress={confirmRemove}>
                  {removeBusy ? '移除中…' : '确认移除授权'}
                </Button>
              </div>
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </HostModalBackdrop>
    </Modal.Root>}
    </>
  );
}

function GithubSettings({ repoDir, repoName, gh, act, onClose }) {
  const [slug, setSlug] = useState(gh.repo || '');
  const [enabled, setEnabled] = useState(!!gh.enabled);
  const [autoMerge, setAutoMerge] = useState(!!gh.autoMerge);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const busyRef = useRef(false);
  const patRef = useRef(null);
  const run = async (op, extra = {}) => {
    if (busyRef.current) return null;
    busyRef.current = true;
    setBusy(op);
    setNotice(null);
    try {
      const result = await act(op, { ...extra, repoDir }, { silent: true });
      const text = result?.error || result?.text || (result?.ok === false ? '操作失败。' : '操作完成。');
      setNotice({ bad: result?.ok === false, text });
      return result;
    } finally {
      busyRef.current = false;
      setBusy('');
    }
  };
  const saveConfig = async (patch) => {
    const result = await run('github', patch);
    if (result?.ok) {
      if (patch.repo !== undefined) setSlug(patch.repo);
      if (patch.enabled !== undefined) setEnabled(patch.enabled);
      if (patch.autoMerge !== undefined) setAutoMerge(patch.autoMerge);
    }
  };
  return (
    <Modal.Root isOpen onOpenChange={(open) => { if (!open && !busyRef.current) onClose(); }}>
      <HostModalBackdrop className="gh-modal-backdrop" isDismissable={!busy} isKeyboardDismissDisabled={!!busy}>
        <Modal.Container className="gh-modal-container">
          <Modal.Dialog className="gh-dialog" aria-label={`${repoName} GitHub 设置`}>
            <Modal.Header className="gh-dialog-head">
              <Modal.Heading>GitHub 设置 · {repoName}</Modal.Heading>
              <Modal.CloseTrigger aria-label="关闭 GitHub 设置" isDisabled={!!busy}>×</Modal.CloseTrigger>
            </Modal.Header>
            <Modal.Body className="gh-dialog-body">
              <div className="gh-status" role="status">
                <b>{gh.repo ? `已绑定 ${gh.repo}` : '未绑定 GitHub'}</b>
                <span>{gh.enabled ? '自动同步已开' : '自动同步已关'} · {gh.hasToken ? 'PAT 已保存' : 'PAT 未设置'} · autoMerge {gh.autoMerge ? '已开' : '关'}</span>
              </div>
              <div className="gh-field">
                <label htmlFor="gh-repo-slug">仓库（owner/repo）</label>
                <div className="gh-inline">
                  <Input id="gh-repo-slug" autoFocus size="sm" className="input" placeholder="owner/repo" value={slug} isDisabled={!!busy} onChange={(e) => setSlug(e.target.value)} />
                  <Button size="sm" variant="flat" isDisabled={!!busy || !slug.trim()} onPress={() => saveConfig({ repo: slug.trim() })}>绑定</Button>
                </div>
              </div>
              <div className="gh-setting">
                <div><b>自动同步</b><span>后台轮询不影响手动同步</span></div>
                <Switch aria-label="自动同步" isSelected={enabled} isDisabled={!!busy} onChange={(value) => saveConfig({ enabled: value })}>
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              </div>
              <div className="gh-setting">
                <div><b>autoMerge</b><span>默认关闭；仍需 automerge 标签、独立审查与 CI 通过。</span></div>
                <Switch aria-label="autoMerge" isSelected={autoMerge} isDisabled={!!busy} onChange={(value) => saveConfig({ autoMerge: value })}>
                  <Switch.Content><Switch.Control><Switch.Thumb /></Switch.Control></Switch.Content>
                </Switch>
              </div>
              <div className="gh-field">
                <label htmlFor="gh-pat">GitHub PAT（{gh.hasToken ? '已保存' : '未保存'}）</label>
                <div className="gh-inline">
                  <Input id="gh-pat" ref={patRef} defaultValue="" type="password" size="sm" className="input" placeholder="粘贴 PAT" isDisabled={!!busy} autoComplete="off" />
                  <Button size="sm" variant="flat" isDisabled={!!busy} onPress={async () => {
                    const token = patRef.current?.value.trim() || '';
                    if (!token) return setNotice({ bad: true, text: '请先粘贴 PAT。' });
                    const result = await run('token', { token });
                    if (result?.ok && patRef.current) patRef.current.value = '';
                  }}>保存 PAT</Button>
                </div>
                <span className="gh-hint">仅写入本机会话目录；保存成功后才会清空输入。</span>
              </div>
              <div className="gh-actions">
                <Button size="sm" color="primary" isDisabled={!!busy || !gh.repo} onPress={() => run('githubSync')}>{busy === 'githubSync' ? '同步中…' : '立即同步'}</Button>
                <Button size="sm" variant="flat" isDisabled={!!busy || !gh.hasToken} onPress={() => run('tokenOff')}>清除 PAT</Button>
                <Button size="sm" variant="danger-soft" isDisabled={!!busy || !gh.repo} onPress={async () => {
                  const result = await run('githubOff');
                  if (result?.ok) { setSlug(''); setEnabled(false); setAutoMerge(false); }
                }}>解绑</Button>
              </div>
              {notice && <div className={'gh-notice' + (notice.bad ? ' bad' : '')} role={notice.bad ? 'alert' : 'status'}>{notice.text}</div>}
            </Modal.Body>
          </Modal.Dialog>
        </Modal.Container>
      </HostModalBackdrop>
    </Modal.Root>
  );
}

/** 行内片段数组 → React 节点，`code:true` 的包 <code>。 */
function Parts({ parts }) {
  return parts.map((p, i) => (p.code ? <code key={i}>{p.text}</code> : <React.Fragment key={i}>{p.text}</React.Fragment>));
}

function Block({ block }) {
  if (block.kind === 'table') {
    // 列数取表头与所有行的最大值：行比表头宽时补空表头而不是丢格子。
    const cols = Math.max(block.head.length, ...block.rows.map((r) => r.length));
    const head = Array.from({ length: cols }, (_, i) => block.head[i] ?? '');
    return (
      <div className="rtabwrap">
        <table className="rtab">
          <thead><tr>{head.map((c, i) => <th key={i}><Parts parts={parseInline(c)} /></th>)}</tr></thead>
          <tbody>
            {block.rows.map((row, r) => (
              <tr key={r}>{head.map((_, c) => <td key={c}><Parts parts={parseInline(row[c] || '')} /></td>)}</tr>
            ))}
          </tbody>
        </table>
      </div>
    );
  }
  if (block.kind === 'code') return <pre className="rcode">{block.text}</pre>;
  if (block.kind === 'list') return <ul className="rlist">{block.items.map((it, i) => <li key={i}><Parts parts={it} /></li>)}</ul>;
  return <p className="rp"><Parts parts={block.parts} /></p>;
}

function Report({ issue }) {
  if (!issue) return <div className="report empty">选一个 issue 看报告</div>;
  const fold = issue.folders || [];
  /* 报告里引用了仓库查不到的 commit ⇒ 这份报告本身不可信，先摆出来再让人读正文。 */
  const ghosts = [...(issue.reportUnverified || []), ...(issue.reviewUnverified || [])];
  return (
    <div className="report">
      <div className="meta">
        {issue.repoName && <span className="chip sm">仓库 · {issue.repoName}</span>}
        {fold.length > 0 && <span className="chip sm">{fold.join(', ')}</span>}
        <TagList tags={issue.tags} />
      </div>
      {ghosts.length > 0 && (
        <div className="ghostwarn">⚠ 报告引用了不存在的提交：{ghosts.join(', ')}</div>
      )}
      {issue.prUrl && /^https?:\/\//.test(issue.prUrl) && <a className="prlink" href={issue.prUrl} target="_blank" rel="noreferrer">{issue.prUrl}</a>}
      {issue.changedFiles && issue.changedFiles.length > 0 && (
        <div className="files">{issue.changedFiles.map((f) => <code key={String(f)}>{String(f)}</code>)}</div>
      )}
      {issue.body && (
        <div className="body">
          <div className="rlab">正文</div>
          {issue.body}
        </div>
      )}
      {issue.report
        ? (() => {
            const parsed = parseReport(issue.report);
            return (
              <div className="rbody">
                {parsed.title && <div className="rttl">{parsed.title}</div>}
                {parsed.sections.map((s, i) => (
                  <section className="rsec" key={i}>
                    {s.heading && <h3 className="rsech">{s.heading}</h3>}
                    {s.blocks.map((b, j) => <Block block={b} key={j} />)}
                  </section>
                ))}
              </div>
            );
          })()
        : <div className="body">{statusOf(issue) === 'FAILED' ? ('失败：' + (issue.error || '')) : '还没有报告'}</div>}
    </div>
  );
}
