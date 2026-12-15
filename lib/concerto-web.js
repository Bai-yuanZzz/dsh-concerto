/**
 * Concerto「内置网页」—— 独立页面，由 Host 的 webServer 挂在 /concerto/，
 * 右侧栏用 <iframe> 内嵌。页面本体是 React + heroUI（Vite 打包，见 web/）。
 *
 * 产物整体**内联进一份 HTML**（CSS 进 <style>、JS 进 <script type="module">）：
 * 宿主对 /concerto/concerto.js 这类带扩展名的子路径会先被静态中间件拦成 404，
 * 多一次请求就多一个失败点，干脆一个 200 页面全带上。
 *
 * 页面只做展示 + 调 /concerto/api/*；真实逻辑仍在 index.js。
 */

import { readFileSync, statSync } from 'node:fs';

export const PAGE_PATH = '/concerto/';
export const API_STATE = '/concerto/api/state';
export const API_ACTION = '/concerto/api/action';

const DIST = new URL('./web-dist/', import.meta.url);

let _cache = null;
/** 读打包产物（按文件 mtime 失效：build:web 后刷新即新，不用重启宿主）。
    服务端本模块代码本身的改动仍需重启 DSH。 */
function assets() {
  const cssUrl = new URL('concerto.css', DIST);
  const jsUrl = new URL('concerto.js', DIST);
  const stamp = (u) => { try { return statSync(u).mtimeMs; } catch { return 0; } };
  const key = `${stamp(cssUrl)}:${stamp(jsUrl)}`;
  if (_cache && _cache.key === key) return _cache;
  _cache = { key, css: readFileSync(cssUrl, 'utf8'), js: readFileSync(jsUrl, 'utf8') };
  return _cache;
}

function pickTheme(opts) {
  const t = {};
  const src = opts.theme && typeof opts.theme === 'object' ? opts.theme : {};
  for (const k of ['accent', 'radius', 'density', 'mode', 'bgType', 'bgColor', 'bgImage',
    'glass', 'blur', 'saturation', 'grad', 'gradA', 'gradB', 'panelColor', 'panelOpacity']) {
    if (src[k] !== undefined) t[k] = src[k];
  }
  return t;
}

/** 把 </script 打断，避免 bundle 里的字符串提前闭合标签。 */
function safeJs(js) {
  return js.replace(/<\/script/gi, '<\\/script');
}

/** 完整页面 HTML。`sid` 由客户端用 ?sid= 传进来。 */
export function renderConcertoHtml(opts = {}) {
  const boot = {
    sid: typeof opts.sid === 'string' ? opts.sid : '',
    dir: typeof opts.dir === 'string' ? opts.dir : '',
    // 面板令牌：只有这份 HTML 拿得到，Agent / MCP 没有。待办销账（openItemVerify/Clear）凭它放行。
    panelToken: typeof opts.panelToken === 'string' ? opts.panelToken : '',
    theme: pickTheme(opts),
    presets: opts.presets && typeof opts.presets === 'object' ? opts.presets : {},
  };
  const json = JSON.stringify(boot).replace(/</g, '\\u003c');
  const { css, js } = assets();
  return `<!doctype html>
<html lang="zh-CN" data-theme="dark">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>Concerto</title>
<style>${css}</style>
</head>
<body>
<div id="root"></div>
<script>window.__CONCERTO__ = ${json};</script>
<script type="module">${safeJs(js)}</script>
</body>
</html>`;
}

// ---------------------------------------------------------------------------
if (process.argv[1] && process.argv[1].endsWith('concerto-web.js')) {
  const assert = (c, m) => { if (!c) { console.error('FAIL: ' + m); process.exit(1); } };
  const html = renderConcertoHtml({ sid: 's', dir: 'd', theme: { glass: true, bgType: 'image', bgImage: 'https://x/y.png', blur: 20 }, presets: { a: 1 } });
  assert(html.includes('<div id="root">'), 'root mount present');
  assert(html.includes('<style>') && html.includes('--background'), 'css inlined');
  assert(html.includes('<script type="module">'), 'js inlined');
  assert(!/<script[^>]*src=/.test(html), 'no external script ref');
  assert(html.includes('window.__CONCERTO__'), 'boot data injected');
  assert(html.includes('"blur":20') && html.includes('"bgType":"image"'), 'theme fields serialized');
  assert(JSON.parse(html.match(/window\.__CONCERTO__ = (.*?);<\/script>/)[1]).sid === 's', 'boot parses');
  assert(html.length > 100000, 'bundle looks inlined (' + html.length + ' bytes)');
  console.log('concerto-web: demo OK');
}
