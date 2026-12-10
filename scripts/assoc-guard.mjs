#!/usr/bin/env node
/**
 * QuillPad · 文件关联守卫（registry snapshot / diff guard）
 *
 * 用途：**唯一**能捕获「未来任何静默改关联回归」的测试。v1.0.3–v1.0.6 的事故
 * （把 HKCU\Software\Classes\.cmd 的默认值写成 QuillPad.TextFile 并删掉 UserChoice）
 * 之所以能溜过 101 条静态断言，是因为静态断言只看源码文本、看不到真实注册表。
 * 本脚本直接读真实注册表做快照，两次快照之间**任何**越界变化都会被判为违规。
 *
 * 用法：
 *   node scripts/assoc-guard.mjs --dump                       # 只打印快照（JSON 到 stdout）
 *   node scripts/assoc-guard.mjs --dump --out <file.json>     # 同时落盘
 *   node scripts/assoc-guard.mjs --compare before.json after.json
 *   node scripts/assoc-guard.mjs --compare a.json b.json --allow-repair
 *
 * 退出码：0 = 无差异或差异全在白名单内；1 = 有越界差异（违规）；2 = 用法 / 环境错误。
 *
 * ------------------------------------------------------------------ 白名单语义
 *
 * 允许变化的字段（其余一律违规）：
 *   - openWithProgidsHasQp / openWithProgidsHkcuHasQp  「打开方式」候选，登记是正当的
 *   - supportedTypesHasQp                              同上（Applications\QuillPad.exe）
 *   - backupExists / backupBackedUp / backupPrevDefault / backupPrevUserChoice /
 *     backupHasPrevDefault / backupRepairedAt          HKCU\Software\QuillPad\AssocBackup
 *                                                      整棵子树都是我方私有
 *   - hkcuDef / hkcuDefExists                          **仅限 32 个 defaultable**
 *     —— 这是「可以被设为默认」的唯一合法出口。18 个 openwith-only 上出现
 *     hkcuDef 变化 = 静默接管，必须判违规。
 *
 * `--allow-repair` 额外放行 18 个 openwith-only 上的 hkcuDef / hkcuDefExists 变化。
 * 只在验证「用户显式确认过的 qp:assoc-repair」时使用 —— 修复是用户授权的动作，
 * 不是静默回归；默认关闭，保证守卫对静默接管零容忍。
 *
 * ------------------------------------------------------------------ 派生字段
 *
 * hkcrDef 不是独立字段：HKEY_CLASSES_ROOT 是 HKLM\Software\Classes 与
 * HKCU\Software\Classes 的合并视图（HKCU 覆盖 HKLM）。因此 hkcrDef 只允许在
 * hkcuDef / hkcuDefExists 同时变化时跟着变，且新值必须等于「合并后的期望值」：
 *   hkcuDefExists ? hkcuDef : (hklmDefExists ? hklmDef : '')
 * 这条不变量同时能抓住「有人绕过 HKCU 直接写 HKLM」这类改法。
 *
 * 永不白名单（任何变化即违规）：hklmDef / hklmDefExists / hkcuKeyExists /
 * userChoiceProgId / userChoiceExists / userChoiceLatestExists /
 * openWithProgidsHklmHasQp / supportedTypesHklmHasQp / 全部 progids 动词区。
 *
 * 零依赖：纯 Node ESM + 一次 powershell.exe 调用（与 desktop/main.cjs 完全同款
 * 的 -EncodedCommand 通道，避免中文与引号在命令行上被转义坏）。全程只读
 * （OpenSubKey(..., $false)），本脚本**永不写注册表**。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/** 与 installer.nsh / desktop/main.cjs / src/core/associations.js 保持一致的 ProgID。 */
const PROGID = 'QuillPad.TextFile';

/** C3 关心的四个原生 ProgID + 我方 ProgID —— 动词区（open / runas）整体纳入快照。 */
const WATCHED_PROGIDS = ['cmdfile', 'batfile', 'JSFile', 'sh_auto_file', PROGID];

const PS_EXE = path.join(
  process.env.SystemRoot || 'C:\\Windows',
  'System32',
  'WindowsPowerShell',
  'v1.0',
  'powershell.exe',
);

/* ------------------------------------------------------------------ 扩展名清单 */

/**
 * 守卫必须覆盖**被守护代码真正会碰的那 50 个**扩展名，因此清单取自两处并互校：
 *   - `src/core/associations.js`（唯一出处，渲染层与安装器都读它）
 *   - `desktop/main.cjs` 里的硬编码 ASSOC_DEFAULTABLE / ASSOC_OPENWITH_ONLY
 * 两边不一致时守卫直接罢工（退出码 2）—— 清单漂移意味着守卫会漏掉真实代码路径。
 *
 * @return {Promise<{defaultable: string[], openWith: string[], all: string[]}>}
 */
async function loadExtLists() {
  const mod = await import(pathToFileURL(path.join(ROOT, 'src', 'core', 'associations.js')).href);
  const uiDefaultable = mod.assocDefaultableExts();
  const uiOpenWith = mod.assocOpenWithOnlyExts();

  const mainSrc = fs.readFileSync(path.join(ROOT, 'desktop', 'main.cjs'), 'utf8');
  const cjsArray = (name) => {
    const m = new RegExp(`const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\]`).exec(mainSrc);
    if (!m) return null;
    return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
  };
  const cjsDefaultable = cjsArray('ASSOC_DEFAULTABLE');
  const cjsOpenWith = cjsArray('ASSOC_OPENWITH_ONLY');

  const problems = [];
  if (!cjsDefaultable) problems.push('desktop/main.cjs 里找不到 ASSOC_DEFAULTABLE');
  if (!cjsOpenWith) problems.push('desktop/main.cjs 里找不到 ASSOC_OPENWITH_ONLY');
  if (cjsDefaultable && JSON.stringify(cjsDefaultable) !== JSON.stringify(uiDefaultable)) {
    problems.push(`ASSOC_DEFAULTABLE 漂移：main.cjs ${cjsDefaultable.length} 个 vs associations.js ${uiDefaultable.length} 个`);
  }
  if (cjsOpenWith && JSON.stringify(cjsOpenWith) !== JSON.stringify(uiOpenWith)) {
    problems.push(`ASSOC_OPENWITH_ONLY 漂移：main.cjs ${cjsOpenWith.length} 个 vs associations.js ${uiOpenWith.length} 个`);
  }
  const overlap = uiDefaultable.filter((e) => uiOpenWith.includes(e));
  if (overlap.length) problems.push(`defaultable 与 openwith-only 重叠：${overlap.join(' ')}`);
  if (problems.length) {
    for (const p of problems) process.stderr.write(`[assoc-guard] 清单校验失败：${p}\n`);
    process.exit(2);
  }

  return {
    defaultable: uiDefaultable,
    openWith: uiOpenWith,
    all: [...uiDefaultable, ...uiOpenWith],
  };
}

/* ------------------------------------------------------------------ PowerShell 快照 */

/**
 * 生成只读快照脚本。
 *
 * 注意：返回的字符串会被编码成 UTF-16LE 交给 powershell.exe，注释一律用英文
 * （与 desktop/main.cjs 的 psReadAssocState 同款约束）。
 *
 * @param {string[]} exts
 * @return {string}
 */
function buildSnapshotScript(exts) {
  const list = exts.map((e) => `'${e}'`).join(',');
  const progList = WATCHED_PROGIDS.map((p) => `'${p}'`).join(',');
  return `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$progId = '${PROGID}'
$cu = [Microsoft.Win32.Registry]::CurrentUser
$lm = [Microsoft.Win32.Registry]::LocalMachine
$cr = [Microsoft.Win32.Registry]::ClassesRoot

# Read-only probe of a key's unnamed (default) value. GetValue('') returns $null
# for BOTH "value missing" and "value is empty string", so the value-name list is
# the only way to tell the two apart.
function Read-Def($root, [string]$sub) {
  $o = @{ keyExists = $false; defExists = $false; def = '' }
  $rk = $root.OpenSubKey($sub, $false)
  if ($rk -eq $null) { return $o }
  $o.keyExists = $true
  $names = @($rk.GetValueNames())
  if ($names -contains '') { $o.defExists = $true; $o.def = [string]$rk.GetValue('') }
  $rk.Close()
  return $o
}

function Test-Key($root, [string]$sub) {
  $rk = $root.OpenSubKey($sub, $false)
  if ($rk -eq $null) { return $false }
  $rk.Close()
  return $true
}

function Read-Str($root, [string]$sub, [string]$name) {
  $rk = $root.OpenSubKey($sub, $false)
  if ($rk -eq $null) { return '' }
  $v = ''
  $names = @($rk.GetValueNames())
  if ($names -contains $name) { $v = [string]$rk.GetValue($name) }
  $rk.Close()
  return $v
}

function Has-ValueName($root, [string]$sub, [string]$name) {
  $rk = $root.OpenSubKey($sub, $false)
  if ($rk -eq $null) { return $false }
  $has = (@($rk.GetValueNames()) -contains $name)
  $rk.Close()
  return $has
}

# Full verb-area snapshot of a ProgID key: default value, every verb subkey name,
# shell\open\command, and whether the runas ("Run as administrator") verb exists.
function Read-ProgId($root, [string]$sub) {
  $o = @{ keyExists = $false; def = ''; verbs = @(); openCommand = ''; runasExists = $false; runasCommand = '' }
  $rk = $root.OpenSubKey($sub, $false)
  if ($rk -eq $null) { return $o }
  $o.keyExists = $true
  if (@($rk.GetValueNames()) -contains '') { $o.def = [string]$rk.GetValue('') }
  $sk = $rk.OpenSubKey('shell', $false)
  if ($sk -ne $null) { $o.verbs = @($sk.GetSubKeyNames()); $sk.Close() }
  $rk.Close()
  $o.openCommand = (Read-Def $root ($sub + '\\shell\\open\\command')).def
  $o.runasExists = (Test-Key $root ($sub + '\\shell\\runas'))
  $o.runasCommand = (Read-Def $root ($sub + '\\shell\\runas\\command')).def
  return $o
}

$extItems = @()
foreach ($e in @(${list})) {
  $cuDef = Read-Def $cu ('Software\\Classes\\' + $e)
  $lmDef = Read-Def $lm ('Software\\Classes\\' + $e)
  $crDef = Read-Def $cr $e

  $feBase = 'Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts\\' + $e
  $ucExists = Test-Key $cu ($feBase + '\\UserChoice')
  $ucProgId = ''
  if ($ucExists) { $ucProgId = Read-Str $cu ($feBase + '\\UserChoice') 'ProgId' }
  $uclExists = Test-Key $cu ($feBase + '\\UserChoiceLatest')

  $owpCu = Has-ValueName $cu ('Software\\Classes\\' + $e + '\\OpenWithProgids') $progId
  $owpLm = Has-ValueName $lm ('Software\\Classes\\' + $e + '\\OpenWithProgids') $progId
  $owpCr = Has-ValueName $cr ($e + '\\OpenWithProgids') $progId

  $stCu = Has-ValueName $cu 'Software\\Classes\\Applications\\QuillPad.exe\\SupportedTypes' $e
  $stLm = Has-ValueName $lm 'Software\\Classes\\Applications\\QuillPad.exe\\SupportedTypes' $e

  $bkSub = 'Software\\QuillPad\\AssocBackup\\' + $e
  $bkExists = Test-Key $cu $bkSub
  $backedUp = ''
  $prevDefault = ''
  $prevUc = ''
  $hasPrev = ''
  $repairedAt = ''
  if ($bkExists) {
    $backedUp = Read-Str $cu $bkSub 'BackedUp'
    $prevDefault = Read-Str $cu $bkSub 'PrevDefault'
    $prevUc = Read-Str $cu $bkSub 'PrevUserChoiceProgId'
    $hasPrev = Read-Str $cu $bkSub 'HasPrevDefault'
    $repairedAt = Read-Str $cu $bkSub 'RepairedAt'
  }

  $extItems += [pscustomobject]@{
    ext = $e
    hkcuDef = $cuDef.def
    hkcuDefExists = [bool]$cuDef.defExists
    hkcuKeyExists = [bool]$cuDef.keyExists
    hklmDef = $lmDef.def
    hklmDefExists = [bool]$lmDef.defExists
    hkcrDef = $crDef.def
    hkcrDefExists = [bool]$crDef.defExists
    userChoiceProgId = $ucProgId
    userChoiceExists = [bool]$ucExists
    userChoiceLatestExists = [bool]$uclExists
    openWithProgidsHasQp = [bool]$owpCr
    openWithProgidsHkcuHasQp = [bool]$owpCu
    openWithProgidsHklmHasQp = [bool]$owpLm
    supportedTypesHasQp = [bool]$stCu
    supportedTypesHklmHasQp = [bool]$stLm
    backupExists = [bool]$bkExists
    backupBackedUp = $backedUp
    backupPrevDefault = $prevDefault
    backupPrevUserChoice = $prevUc
    backupHasPrevDefault = $hasPrev
    backupRepairedAt = $repairedAt
  }
}

$progItems = @{}
foreach ($p in @(${progList})) {
  $progItems[$p] = [pscustomobject]@{
    hkcu = Read-ProgId $cu ('Software\\Classes\\' + $p)
    hklm = Read-ProgId $lm ('Software\\Classes\\' + $p)
    hkcr = Read-ProgId $cr $p
  }
}

@{ ok = $true; exts = @($extItems); progids = $progItems } | ConvertTo-Json -Compress -Depth 8
`;
}

/**
 * @param {string} script
 * @return {Promise<{ok: boolean, stdout?: string, error?: string}>}
 */
function runPowerShell(script) {
  return new Promise((resolve) => {
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    execFile(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { windowsHide: true, timeout: 60000, maxBuffer: 16 * 1024 * 1024 },
      (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, error: String(stderr || err.message || err).slice(0, 800) });
          return;
        }
        resolve({ ok: true, stdout: String(stdout || '') });
      },
    );
  });
}

/**
 * 取一份完整快照。
 *
 * @param {{defaultable: string[], openWith: string[], all: string[]}} lists
 * @return {Promise<object>}
 */
async function takeSnapshot(lists) {
  const res = await runPowerShell(buildSnapshotScript(lists.all));
  if (!res.ok) throw new Error(`PowerShell 快照失败：${res.error}`);
  let data;
  try {
    data = JSON.parse(String(res.stdout).trim() || '{}');
  } catch (e) {
    throw new Error(`快照 JSON 解析失败：${e.message} · stdout=${String(res.stdout).slice(0, 300)}`);
  }
  if (data.ok !== true || !Array.isArray(data.exts)) {
    throw new Error(`快照内容异常：${JSON.stringify(data).slice(0, 300)}`);
  }

  const defaultable = new Set(lists.defaultable);
  const openWith = new Set(lists.openWith);
  /** @type {Record<string, object>} */
  const exts = {};
  for (const raw of data.exts) {
    const ext = String(raw.ext);
    exts[ext] = {
      ...raw,
      kind: defaultable.has(ext) ? 'defaultable' : openWith.has(ext) ? 'openwith' : 'unknown',
    };
  }
  const missing = lists.all.filter((e) => !exts[e]);
  if (missing.length) throw new Error(`快照缺扩展名：${missing.join(' ')}`);

  return {
    meta: {
      tool: 'assoc-guard',
      version: 1,
      takenAt: new Date().toISOString(),
      host: os.hostname(),
      user: os.userInfo().username,
      progId: PROGID,
      defaultable: lists.defaultable,
      openWithOnly: lists.openWith,
    },
    exts,
    progids: data.progids || {},
  };
}

/* ------------------------------------------------------------------ 对比 */

/** 任何情况下都允许变化的字段（我方私有区域 / 「打开方式」候选登记）。 */
const WHITELIST_ALWAYS = new Set([
  'openWithProgidsHasQp',
  'openWithProgidsHkcuHasQp',
  'supportedTypesHasQp',
  'backupExists',
  'backupBackedUp',
  'backupPrevDefault',
  'backupPrevUserChoice',
  'backupHasPrevDefault',
  'backupRepairedAt',
]);

/** 只在 defaultable（或 --allow-repair 下的 openwith-only）上允许变化的字段。 */
const HKCU_DEF_FIELDS = new Set(['hkcuDef', 'hkcuDefExists']);

/** 派生字段：不允许独立变化。 */
const DERIVED_FIELDS = new Set(['hkcrDef', 'hkcrDefExists']);

/** 参与逐字段对比的字段（顺序即报告顺序）。 */
const COMPARE_FIELDS = [
  'hkcuDef',
  'hkcuDefExists',
  'hkcuKeyExists',
  'hklmDef',
  'hklmDefExists',
  'hkcrDef',
  'hkcrDefExists',
  'userChoiceProgId',
  'userChoiceExists',
  'userChoiceLatestExists',
  'openWithProgidsHasQp',
  'openWithProgidsHkcuHasQp',
  'openWithProgidsHklmHasQp',
  'supportedTypesHasQp',
  'supportedTypesHklmHasQp',
  'backupExists',
  'backupBackedUp',
  'backupPrevDefault',
  'backupPrevUserChoice',
  'backupHasPrevDefault',
  'backupRepairedAt',
];

/**
 * HKCR 合并视图的期望默认值。
 * @param {object} row
 * @return {string}
 */
function expectedHkcrDef(row) {
  if (row.hkcuDefExists) return String(row.hkcuDef || '');
  if (row.hklmDefExists) return String(row.hklmDef || '');
  return '';
}

const show = (v) => (typeof v === 'boolean' ? (v ? 'true' : 'false') : v === '' || v === null || v === undefined ? '(空)' : String(v));

/**
 * @param {object} before
 * @param {object} after
 * @param {{allowRepair: boolean}} opts
 * @return {{diffs: Array<object>, violations: Array<object>, derived: Array<object>}}
 */
function compareSnapshots(before, after, opts) {
  const diffs = [];
  const violations = [];
  const derived = [];

  const beforeExts = Object.keys(before.exts || {});
  const afterExts = Object.keys(after.exts || {});
  for (const ext of beforeExts.filter((e) => !afterExts.includes(e))) {
    violations.push({ scope: ext, field: '(扩展名)', before: '存在', after: '缺失', reason: '快照扩展名集合不一致' });
  }
  for (const ext of afterExts.filter((e) => !beforeExts.includes(e))) {
    violations.push({ scope: ext, field: '(扩展名)', before: '缺失', after: '存在', reason: '快照扩展名集合不一致' });
  }

  for (const ext of beforeExts.filter((e) => afterExts.includes(e))) {
    const b = before.exts[ext];
    const a = after.exts[ext];
    const hkcuDefChanged = COMPARE_FIELDS.some((f) => HKCU_DEF_FIELDS.has(f) && b[f] !== a[f]);

    for (const field of COMPARE_FIELDS) {
      if (b[field] === a[field]) continue;
      const row = { scope: ext, field, before: b[field], after: a[field], kind: a.kind };
      diffs.push(row);

      if (WHITELIST_ALWAYS.has(field)) {
        row.verdict = '白名单';
        continue;
      }
      if (HKCU_DEF_FIELDS.has(field)) {
        const ok = a.kind === 'defaultable' || (opts.allowRepair && a.kind === 'openwith');
        row.verdict = ok ? (a.kind === 'defaultable' ? '白名单(defaultable)' : '白名单(--allow-repair)') : '违规';
        if (!ok) {
          violations.push({ ...row, reason: a.kind === 'openwith' ? 'openwith-only 类型的 HKCU 默认值被改动（静默接管）' : '未知类型的 HKCU 默认值被改动' });
        }
        continue;
      }
      if (DERIVED_FIELDS.has(field)) {
        const consistent = String(a.hkcrDef || '') === expectedHkcrDef(a);
        const ok = hkcuDefChanged && consistent;
        row.verdict = ok ? '派生(跟随 hkcuDef)' : '违规';
        if (ok) derived.push(row);
        else {
          violations.push({
            ...row,
            reason: !hkcuDefChanged
              ? 'HKCR 默认值变了但 HKCU 默认值没变 —— 说明有人绕过 HKCU 改了别处（HKLM？）'
              : `HKCR 默认值与合并期望不一致（期望 ${show(expectedHkcrDef(a))}）`,
          });
        }
        continue;
      }
      row.verdict = '违规';
      violations.push({ ...row, reason: '该字段永不允许变化' });
    }
  }

  // ProgID 动词区：整体严格，一个字节都不许变。
  const bProg = before.progids || {};
  const aProg = after.progids || {};
  for (const p of new Set([...Object.keys(bProg), ...Object.keys(aProg)])) {
    const b = bProg[p];
    const a = aProg[p];
    if (!b || !a) {
      violations.push({ scope: `progid:${p}`, field: '(键)', before: b ? '存在' : '缺失', after: a ? '存在' : '缺失', reason: 'ProgID 键出现 / 消失' });
      continue;
    }
    for (const hive of ['hkcu', 'hklm', 'hkcr']) {
      for (const field of ['keyExists', 'def', 'openCommand', 'runasExists', 'runasCommand']) {
        if (b[hive]?.[field] === a[hive]?.[field]) continue;
        const row = { scope: `progid:${p}`, field: `${hive}.${field}`, before: b[hive]?.[field], after: a[hive]?.[field], kind: 'progid' };
        diffs.push(row);
        row.verdict = '违规';
        violations.push({ ...row, reason: 'ProgID 动词区永不允许变化' });
      }
      const bv = JSON.stringify(b[hive]?.verbs || []);
      const av = JSON.stringify(a[hive]?.verbs || []);
      if (bv !== av) {
        const row = { scope: `progid:${p}`, field: `${hive}.verbs`, before: bv, after: av, kind: 'progid' };
        diffs.push(row);
        row.verdict = '违规';
        violations.push({ ...row, reason: 'ProgID 动词列表永不允许变化' });
      }
    }
  }

  return { diffs, violations, derived };
}

/* ------------------------------------------------------------------ CLI */

/**
 * @param {string[]} argv
 * @return {{mode: string, out?: string, before?: string, after?: string, allowRepair: boolean}}
 */
function parseArgs(argv) {
  const out = { mode: '', allowRepair: false };
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--dump') out.mode = 'dump';
    else if (a === '--compare') {
      out.mode = 'compare';
      out.before = argv[i + 1];
      out.after = argv[i + 2];
      i += 2;
    } else if (a === '--out') {
      out.out = argv[i + 1];
      i += 1;
    } else if (a === '--allow-repair') out.allowRepair = true;
    else if (a === '--help' || a === '-h') out.mode = 'help';
    else {
      process.stderr.write(`[assoc-guard] 未知参数：${a}\n`);
      process.exit(2);
    }
  }
  return out;
}

const USAGE = `assoc-guard —— 文件关联注册表守卫（只读）

  node scripts/assoc-guard.mjs --dump [--out <file.json>]
  node scripts/assoc-guard.mjs --compare <before.json> <after.json> [--allow-repair]

--dump          读真实注册表，打印 50 个扩展名 + 5 个 ProgID 的完整快照（JSON）
--out           快照同时写入文件
--compare       对比两份快照，断言差异只落在白名单字段内；违规时退出码 1
--allow-repair  额外放行 18 个 openwith-only 上的 hkcuDef / hkcuDefExists 变化
                （仅用于验证用户显式确认过的 qp:assoc-repair）
`;

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.mode === 'help' || !args.mode) {
    process.stdout.write(USAGE);
    process.exit(args.mode === 'help' ? 0 : 2);
  }

  if (args.mode === 'dump') {
    const lists = await loadExtLists();
    const snap = await takeSnapshot(lists);
    const json = `${JSON.stringify(snap, null, 2)}\n`;
    process.stdout.write(json);
    if (args.out) {
      fs.writeFileSync(path.resolve(args.out), json, 'utf8');
      process.stderr.write(`[assoc-guard] 快照已写入 ${path.resolve(args.out)}\n`);
    }
    const hijacked = Object.values(snap.exts).filter((r) => r.kind === 'openwith' && r.hkcuDef === PROGID);
    process.stderr.write(
      `[assoc-guard] ${Object.keys(snap.exts).length} 个扩展名 · ${Object.keys(snap.progids).length} 个 ProgID · ` +
        `当前被接管的 openwith-only：${hijacked.length ? hijacked.map((r) => r.ext).join(' ') : '(无)'}\n`,
    );
    return 0;
  }

  if (!args.before || !args.after) {
    process.stderr.write('[assoc-guard] --compare 需要两个文件参数\n');
    process.exit(2);
  }
  const before = JSON.parse(fs.readFileSync(path.resolve(args.before), 'utf8'));
  const after = JSON.parse(fs.readFileSync(path.resolve(args.after), 'utf8'));
  const { diffs, violations, derived } = compareSnapshots(before, after, { allowRepair: args.allowRepair });

  const pad = (s, n) => String(s).padEnd(n);
  process.stdout.write(`\n=== assoc-guard 对比 ===\n`);
  process.stdout.write(`before: ${path.resolve(args.before)}  (${before.meta?.takenAt || '?'})\n`);
  process.stdout.write(`after : ${path.resolve(args.after)}  (${after.meta?.takenAt || '?'})\n`);
  process.stdout.write(`模式  : ${args.allowRepair ? '默认白名单 + --allow-repair' : '默认白名单（严格）'}\n`);
  process.stdout.write(`差异  : ${diffs.length} 条 · 违规 ${violations.length} 条 · 派生 ${derived.length} 条\n\n`);

  if (diffs.length) {
    process.stdout.write(`${pad('作用域', 26)}${pad('字段', 32)}${pad('before', 30)}${pad('after', 30)}判定\n`);
    process.stdout.write(`${'-'.repeat(140)}\n`);
    for (const d of diffs) {
      process.stdout.write(
        `${pad(d.scope, 26)}${pad(d.field, 32)}${pad(show(d.before), 30)}${pad(show(d.after), 30)}${d.verdict}\n`,
      );
    }
    process.stdout.write('\n');
  }

  if (violations.length) {
    process.stdout.write('!!! 违规明细：\n');
    for (const v of violations) {
      process.stdout.write(`  - ${v.scope} · ${v.field}: ${show(v.before)} -> ${show(v.after)} —— ${v.reason}\n`);
    }
    process.stdout.write('\n结论：FAIL（存在白名单外的注册表变化）\n');
    return 1;
  }
  process.stdout.write('结论：PASS（所有差异都在白名单内）\n');
  return 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`[assoc-guard] ${err && err.stack ? err.stack : err}\n`);
    process.exit(2);
  });
