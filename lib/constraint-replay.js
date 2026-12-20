/**
 * 判据夹具重放（#323）：负例/正例都在独立的临时 git 仓里跑盘上的判据。
 * 三态契约：只有明确的 FAIL（或按 gate-policy 契约判定为敏感命中）才算 red；
 * UNKNOWN / 抛错 / 缺夹具都是 unverified —— 判不了不是弱闸，不能删 @gate。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';

/** 夹具路径 containment（#323 审计）：只接受夹具根内的相对路径，越界直接抛错 → unverified。 */
function fixturePath(root, rel) {
  const raw = String(rel ?? '');
  if (!raw || raw.includes('\0')) throw new Error('FIXTURE_PATH_INVALID');
  const segments = raw.split(/[\\/]+/);
  if (isAbsolute(raw) || /^[a-zA-Z]:/.test(raw) || raw.startsWith('\\\\') || segments.includes('..')) {
    throw new Error('FIXTURE_PATH_OUTSIDE');
  }
  const rootAbs = resolve(root);
  const abs = resolve(rootAbs, raw);
  const relOut = relative(rootAbs, abs);
  const flat = relOut.replace(/\\/g, '/');
  if (!flat || flat === '.' || flat === '..' || flat.startsWith('../') || isAbsolute(relOut)) {
    throw new Error('FIXTURE_PATH_OUTSIDE');
  }
  return abs;
}

function writeFixtureFiles(root, files) {
  for (const [rel, content] of Object.entries(files && typeof files === 'object' ? files : {})) {
    const abs = fixturePath(root, rel);
    mkdirSync(dirname(abs), { recursive: true });
    writeFileSync(abs, String(content ?? ''), 'utf8');
  }
}

export function runFixture(mod, rules, fx, { exec = execFileSync } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'gate-replay-'));
  try {
    writeFixtureFiles(dir, fx.base);
    if (!Object.keys(fx.base ?? {}).length) writeFileSync(join(dir, '.fixture'), 'base\n', 'utf8');
    const git = (args) => exec('git', args, {
      cwd: dir, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, GIT_AUTHOR_NAME: 'replay', GIT_AUTHOR_EMAIL: 'replay@example.invalid',
        GIT_COMMITTER_NAME: 'replay', GIT_COMMITTER_EMAIL: 'replay@example.invalid' },
    });
    git(['init', '-q']);
    git(['add', '-A']);
    git(['commit', '-q', '--allow-empty', '-m', 'base']);
    writeFixtureFiles(dir, fx.files);
    for (const rel of Array.isArray(fx.deletes) ? fx.deletes : []) rmSync(fixturePath(dir, rel), { force: true });
    return mod.checkDiff(dir, {
      scope: Array.isArray(fx.scope) ? fx.scope : [],
      declaredDeletes: [],
      base: 'HEAD',
      head: 'WORKTREE',
      constraints: rules.items,
    });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

const KNOWN_VERDICTS = ['PASS', 'WARN', 'FAIL'];

export function runReplay(mod, payload, policy, { fixtureRunner = runFixture } = {}) {
  const rules = mod.loadConstraints(payload.rulesRoot || payload.dir);
  // 判据快照（#323）：重放子进程现读盘面，父进程统计必须用同一份 id/level，不能一边旧缓存一边新盘。
  const catalog = (rules.items ?? [])
    .map((d) => ({ id: String(d.id ?? ''), level: String(d.level ?? 'WARN').toUpperCase() }))
    .filter((d) => d.id);
  const def = (rules.items ?? []).find((d) => String(d.id) === String(payload.gateId));
  if (!def) return { status: 'unverified', red: false, reason: 'NO_DEF', catalog };
  const fx = def.negativeFixture;
  if (!fx || typeof fx !== 'object') return { status: 'unverified', red: false, reason: 'NO_FIXTURE', catalog };
  try {
    const negative = fixtureRunner(mod, rules, fx);
    const verdict = negative?.verdict;
    if (!KNOWN_VERDICTS.includes(verdict)) {
      return {
        status: 'unverified', red: false,
        reason: `NEGATIVE_VERDICT_${verdict ?? 'UNKNOWN'}${negative?.reason ? `:${negative.reason}` : ''}`,
        catalog,
      };
    }
    const hits = Array.isArray(negative.hits) ? negative.hits : [];
    const hit = hits.find((h) => String(h.id) === String(def.id));
    const level = String(hit?.level ?? def.level ?? 'WARN').toUpperCase();
    const sensitive = Array.isArray(policy?.INPUT_SENSITIVE) ? policy.INPUT_SENSITIVE.includes(String(def.id)) : false;
    const red = !!hit && (level === 'FAIL' || sensitive);
    // 正例（#323 §3.3）：只有整次判定 PASS 才算通过；WARN 与 UNKNOWN 都不算。
    let positive = { checked: false, pass: null };
    const posFx = def.positiveFixture;
    if (posFx && typeof posFx === 'object') {
      const posResult = fixtureRunner(mod, rules, posFx);
      const posVerdict = posResult?.verdict;
      const posHits = Array.isArray(posResult?.hits) ? posResult.hits : [];
      const posHit = posHits.find((h) => String(h.id) === String(def.id));
      if (!KNOWN_VERDICTS.includes(posVerdict)) {
        positive = {
          checked: true, pass: false, hit: !!posHit, verdict: posVerdict ?? 'UNKNOWN',
          reason: `POSITIVE_VERDICT_${posVerdict ?? 'UNKNOWN'}`,
        };
      } else {
        const pass = !posHit && posVerdict === 'PASS';
        positive = {
          checked: true, pass, hit: !!posHit, verdict: posVerdict,
          ...(pass ? {} : { reason: posHit ? 'POSITIVE_HIT' : `POSITIVE_VERDICT_${posVerdict}` }),
        };
      }
    }
    return {
      status: red ? 'red' : 'not_red',
      red,
      hit: !!hit,
      verdict,
      positive,
      catalog,
      ...(red ? {} : { reason: hit ? 'NEGATIVE_NOT_BLOCKING' : 'NEGATIVE_NOT_HIT' }),
    };
  } catch (error) {
    // 重放执行失败（git/引擎抛错）是「判不了」，不是弱闸。
    return { status: 'unverified', red: false, reason: `REPLAY_ERROR_${error?.code ?? 'UNKNOWN'}`, catalog };
  }
}
