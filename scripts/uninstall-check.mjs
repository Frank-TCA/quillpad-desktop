/**
 * QuillPad · 卸载器自检
 *
 * 卸载器最容易骗自己的地方是「以为删干净了」。所以这里分三层验证：
 *
 *   S) 静态覆盖：build/traces.nsh 的痕迹清单是否覆盖所有历史遗留位置，
 *      安装器与独立卸载器是否引用同一份清单（而不是各写一套）。
 *   R) 运行扫描：用 /SCAN 真扫一遍本机，断言它能认出已安装版本与各类痕迹，
 *      包括「注册表键名是 GUID」这种没法硬编码的情况。
 *   C) 清后断言（--verify-clean）：卸载之后跑，断言机器上真的一干二净 ——
 *      目录、快捷方式、注册表键、MuiCache/Toast 值、以及扫描器自己的退出码。
 *
 * 用法：
 *   node scripts/uninstall-check.mjs                 # 静态 + 扫描（只读，不动任何东西）
 *   node scripts/uninstall-check.mjs --verify-clean  # 卸载后跑，断言干净
 *
 * 前置：`npm run build:uninstaller` 已产出 dist/release/QuillPad-Uninstaller-<ver>.exe
 */
import { existsSync, readFileSync, rmSync, statSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { homedir } from 'node:os';

const ROOT = process.cwd();
const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
const VERSION = pkg.version;
const EXE = join(ROOT, 'dist', 'release', `QuillPad-Uninstaller-v${VERSION}.exe`);
const LOG = join(process.env.TEMP || '/tmp', 'QuillPad-Uninstall.log');
const VERIFY_CLEAN = process.argv.includes('--verify-clean');

const APPDATA = process.env.APPDATA || join(homedir(), 'AppData', 'Roaming');
const LOCALAPPDATA = process.env.LOCALAPPDATA || join(homedir(), 'AppData', 'Local');
const PROFILE = process.env.USERPROFILE || homedir();
const PROGRAMS = process.env.ProgramFiles || 'C:\\Program Files';
const PROGRAMS86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';

const results = [];
/**
 * 记录一条断言。
 * @param {string} name 断言名
 * @param {boolean} ok 是否通过
 * @param {string} [detail] 附加信息
 */
function check(name, ok, detail = '') {
  results.push({ name, ok, detail });
  console.log(`${ok ? 'PASS' : 'FAIL'}  ${name}${detail ? ' :: ' + detail : ''}`);
}

/** 读 UTF-16LE 日志（卸载器带 BOM 写入）。 */
function readLog() {
  if (!existsSync(LOG)) return '';
  const raw = readFileSync(LOG);
  const text = raw.toString('utf16le');
  return text.replace(/^\uFEFF/, '');
}

/** 跑一次 /SCAN（静默、只读），返回 { status, log }。 */
function runScan() {
  if (existsSync(LOG)) rmSync(LOG, { force: true });
  const r = spawnSync(EXE, ['/SCAN', '/S'], { windowsHide: true, timeout: 120000 });
  return { status: r.status, log: readLog() };
}

/**
 * 通过 PowerShell 读注册表（reg.exe 在本机安全策略里被禁）。
 * @return {{uninstKeys:number, progId:boolean, appPaths:boolean, contextMenu:boolean, mui:number, toasts:number, openWithList:number}}
 */
function readRegistry() {
  const ps = `
$ErrorActionPreference = 'SilentlyContinue'
$roots = @(
  'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM:\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
  'HKLM:\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall'
)
$uninst = 0
foreach ($r in $roots) {
  if (Test-Path $r) {
    Get-ChildItem $r | ForEach-Object {
      $p = Get-ItemProperty $_.PSPath
      if ($p.DisplayName -match 'QuillPad') { $uninst++ }
    }
  }
}
$mui = 0
$mk = 'HKCU:\\Software\\Classes\\Local Settings\\Software\\Microsoft\\Windows\\Shell\\MuiCache'
if (Test-Path $mk) {
  (Get-Item $mk).GetValueNames() | Where-Object { $_ -match 'QuillPad' } | ForEach-Object { $mui++ }
}
$toasts = 0
$tk = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\ApplicationAssociationToasts'
if (Test-Path $tk) {
  (Get-Item $tk).GetValueNames() | Where-Object { $_ -match 'QuillPad' } | ForEach-Object { $toasts++ }
}
$owl = 0
$ek = 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\Explorer\\FileExts'
if (Test-Path $ek) {
  Get-ChildItem $ek | ForEach-Object {
    $k = Join-Path $_.PSPath 'OpenWithList'
    if (Test-Path $k) {
      (Get-Item $k).GetValueNames() | ForEach-Object {
        $v = (Get-ItemProperty $k).$_
        if ("$v" -match 'QuillPad') { $owl++ }
      }
    }
  }
}
$out = [ordered]@{
  uninstKeys  = $uninst
  progId      = [bool](Test-Path 'HKCU:\\Software\\Classes\\QuillPad.TextFile')
  appPaths    = [bool](Test-Path 'HKCU:\\Software\\Microsoft\\Windows\\CurrentVersion\\App Paths\\QuillPad.exe')
  contextMenu = [bool](Test-Path 'HKCU:\\Software\\Classes\\*\\shell\\QuillPad')
  mui         = $mui
  toasts      = $toasts
  openWithList= $owl
  capabilities= [bool](Test-Path 'HKCU:\\Software\\QuillPad\\Capabilities')
  registeredApp = [bool]((Get-Item 'HKCU:\\Software\\RegisteredApplications').GetValue('QuillPad'))
  defaultMd   = $(if (Test-Path 'HKCU:\\Software\\Classes\\.md') { [string](Get-Item 'HKCU:\\Software\\Classes\\.md').GetValue('') } else { '' })
  defaultTxt  = $(if (Test-Path 'HKCU:\\Software\\Classes\\.txt') { [string](Get-Item 'HKCU:\\Software\\Classes\\.txt').GetValue('') } else { '' })
}
$out | ConvertTo-Json -Compress
`;
  const r = spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', ps], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120000,
  });
  try {
    return JSON.parse(r.stdout.trim());
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------ S) 静态
const tracesPath = join(ROOT, 'build', 'traces.nsh');
const traces = existsSync(tracesPath) ? readFileSync(tracesPath, 'utf8') : '';
const uninstNsi = readFileSync(join(ROOT, 'build', 'uninstaller.nsi'), 'utf8');
const instNsh = readFileSync(join(ROOT, 'build', 'installer.nsh'), 'utf8');

check('痕迹清单 build/traces.nsh 存在', traces.length > 2000, `${traces.length} 字符`);
check(
  '安装器与独立卸载器引用同一份痕迹清单',
  /!include\s+"traces\.nsh"/.test(uninstNsi) && /!include\s+"traces\.nsh"/.test(instNsh),
);
check(
  '独立卸载器不再「转交」官方卸载器（自己扫自己删）',
  !/Exec\s+'"\$UninstPath"\s*\/currentuser/.test(uninstNsi),
);
check(
  '卸载器支持 /SCAN 与静默 /S',
  /\/scan/.test(uninstNsi) && /IfSilent|Silent/.test(uninstNsi),
);
check('卸载器支持按需提权（UAC）', /runas/.test(uninstNsi) && /QpNeedsElevation/.test(uninstNsi));

const needDirs = [
  '$PROGRAMFILES64\\QuillPad',
  '$PROGRAMFILES\\QuillPad',
  '$LOCALAPPDATA\\Programs\\QuillPad',
  '$APPDATA\\QuillPad',
  '$LOCALAPPDATA\\QuillPad',
  '$LOCALAPPDATA\\quillpad-updater',
  '$LOCALAPPDATA\\Temp\\QuillPad',
];
for (const d of needDirs) {
  check(`清单覆盖目录 ${d}`, traces.includes(`"${d}"`));
}

const needFiles = [
  '$DESKTOP\\QuillPad.lnk',
  '$SMPROGRAMS\\QuillPad.lnk',
  '$SMPROGRAMS\\卸载 QuillPad.lnk',
  '$QUICKLAUNCH\\User Pinned\\TaskBar\\QuillPad.lnk',
  '$LOCALAPPDATA\\CrashDumps\\QuillPad.exe.*.dmp',
];
for (const f of needFiles) {
  check(`清单覆盖文件 ${f}`, traces.includes(`"${f}"`));
}

const needReg = [
  'Software\\Classes\\${QP_PROGID}',
  'Software\\Classes\\Applications\\${QP_APP_EXE}',
  'Software\\Classes\\*\\shell\\QuillPad',
  'App Paths\\${QP_APP_EXE}',
  'MuiCache',
  'ApplicationAssociationToasts',
  'RegisteredApplications',
];
for (const k of needReg) {
  check(`清单覆盖注册表 ${k}`, traces.includes(k));
}
check(
  '卸载会撤销指向本产品的默认关联（HKCU\\Software\\Classes\\.ext）',
  /ReadRegStr\s+\$QpA\s+HKCU\s+"Software\\Classes\\\$\{EXT\}"\s+""/.test(traces),
);
check(
  '清单枚举 Uninstall 子树（键名是 GUID 也能找到）',
  /QP_SWEEP_UNINST_ROOT/.test(traces) && /EnumRegKey/.test(traces),
);
check(
  '清单两个注册表视图都扫（64 位 / 32 位）',
  /SetRegView\s+64/.test(traces) && /SetRegView\s+32/.test(traces),
);

// ------------------------------------------------- S1–S6 / S9 · 文件关联安全
//
// v1.0.3–v1.0.6 的事故：安装器把 HKCU\Software\Classes\.cmd 的默认值写成
// QuillPad.TextFile 并删掉 UserChoice，导致 .cmd 双击不再执行脚本。现有断言
// 只覆盖 .md / .txt，100% 抓不到 —— 所以这一节专门盯这件事。
//
// 关键设计：**期望名单硬编码在这里，不从被测文件推导**。否则「两处一起改错」
// 时（比如同时把 .cmd 挪进 defaultable），从被测文件推导出来的期望值也会跟着变，
// 断言照样绿 —— 那等于没有断言。

/** 期望的 18 个「只进打开方式」扩展名（双击有执行 / 渲染语义，永不接管）。 */
const EXPECTED_OPENWITH_ONLY = [
  '.js', '.mjs', '.cjs', '.ts', '.html', '.htm',
  '.py', '.php', '.rb', '.lua',
  '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1',
  '.svg', '.csv',
];

/** 期望的 32 个「可设为默认」扩展名，按四组归属。 */
const EXPECTED_DEFAULTABLE_GROUPS = {
  MARKDOWN: ['.md', '.markdown'],
  PLAIN: ['.txt', '.log'],
  CODE: [
    '.jsx', '.tsx', '.css', '.scss', '.less', '.vue',
    '.java', '.c', '.h', '.cpp', '.hpp', '.cs',
    '.go', '.rs', '.sql',
  ],
  CONFIG: [
    '.json', '.jsonc', '.xml', '.yml', '.yaml', '.toml',
    '.ini', '.cfg', '.conf', '.properties', '.env',
    '.tex', '.rst',
  ],
};
const EXPECTED_DEFAULTABLE = Object.values(EXPECTED_DEFAULTABLE_GROUPS).flat();

/** 从 traces.nsh 里取出某个 QP_EXTS_* 宏的扩展名列表。 */
function nsisGroupExts(macroName) {
  const m = new RegExp(`!macro\\s+${macroName}\\s+CALLER([\\s\\S]*?)!macroend`).exec(traces);
  if (!m) return null;
  return [...m[1].matchAll(/!insertmacro \$\{CALLER\} "(\.[^"]+)"/g)].map((x) => x[1]);
}

/** 从 associations.js 源码里取出某个分组的 defaultable / openWithOnly 数组。 */
function uiGroupArrays(groupId) {
  const m = new RegExp(`id:\\s*'${groupId}'[\\s\\S]*?defaultable:\\s*\\[([\\s\\S]*?)\\]`).exec(uiSrc);
  const n = new RegExp(`id:\\s*'${groupId}'[\\s\\S]*?openWithOnly:\\s*\\[([\\s\\S]*?)\\]`).exec(uiSrc);
  const pick = (s) => (s ? [...s.matchAll(/'(\.[a-z0-9]+)'/g)].map((x) => x[1]) : null);
  return { defaultable: m ? pick(m[1]) : null, openWithOnly: n ? pick(n[1]) : null };
}

const uiSrc = readFileSync(join(ROOT, 'src', 'core', 'associations.js'), 'utf8');

// ---- S1 宏展开数量 ----
{
  const defaultableMacros = ['QP_EXTS_MARKDOWN', 'QP_EXTS_PLAIN', 'QP_EXTS_CODE', 'QP_EXTS_CONFIG'];
  const defaultableCount = defaultableMacros.reduce((n, k) => n + (nsisGroupExts(k) || []).length, 0);
  const openWithOnlyCount = (nsisGroupExts('QP_EXTS_OPENWITH_ONLY') || []).length;
  const eachExtBody = /!macro\s+QP_EACH_EXT\s+CALLER([\s\S]*?)!macroend/.exec(traces);
  const eachExtRefs = eachExtBody ? [...eachExtBody[1].matchAll(/QP_EXTS_(\w+)/g)].map((x) => x[1]) : [];
  const eachExtCount = eachExtRefs.reduce(
    (n, k) => n + (nsisGroupExts(`QP_EXTS_${k}`) || []).length,
    0,
  );
  const eachDefaultableBody = /!macro\s+QP_EACH_DEFAULTABLE\s+CALLER([\s\S]*?)!macroend/.exec(traces);
  const eachDefaultableRefs = eachDefaultableBody
    ? [...eachDefaultableBody[1].matchAll(/QP_EXTS_(\w+)/g)].map((x) => x[1])
    : [];
  const eachDefaultableCount = eachDefaultableRefs.reduce(
    (n, k) => n + (nsisGroupExts(`QP_EXTS_${k}`) || []).length,
    0,
  );

  check(
    'S1 QP_EACH_DEFAULTABLE 恰好 32 个',
    eachDefaultableCount === 32 && defaultableCount === 32,
    `四组宏合计 ${defaultableCount} / QP_EACH_DEFAULTABLE 展开 ${eachDefaultableCount}`,
  );
  check(
    'S1 QP_EXTS_OPENWITH_ONLY 恰好 18 个',
    openWithOnlyCount === 18,
    `${openWithOnlyCount} 个`,
  );
  check(
    'S1 QP_EACH_EXT 恰好 50 个（四组 + OPENWITH_ONLY）',
    eachExtCount === 50 && eachExtRefs.includes('OPENWITH_ONLY'),
    `展开 ${eachExtCount} 个 · 引用宏 [${eachExtRefs.join(', ')}]`,
  );
  check(
    'S1 QP_EACH_DEFAULTABLE 不含 OPENWITH_ONLY',
    !eachDefaultableRefs.includes('OPENWITH_ONLY'),
    `引用宏 [${eachDefaultableRefs.join(', ')}]`,
  );
}

// ---- S2 逐组归属一致（NSIS 四组宏 ↔ associations.js 各组 defaultable）----
{
  const uiIdByNsis = { MARKDOWN: 'markdown', PLAIN: 'plain', CODE: 'code', CONFIG: 'config' };
  for (const [nsisName, uiId] of Object.entries(uiIdByNsis)) {
    const nsisExts = nsisGroupExts(`QP_EXTS_${nsisName}`) || [];
    const ui = uiGroupArrays(uiId).defaultable || [];
    const expected = EXPECTED_DEFAULTABLE_GROUPS[nsisName];
    const sameAsUi = JSON.stringify(nsisExts) === JSON.stringify(ui);
    const sameAsExpected = JSON.stringify(nsisExts) === JSON.stringify(expected);
    check(
      `S2 ${nsisName} 组逐元素一致（NSIS ↔ UI ↔ 硬编码期望）`,
      sameAsUi && sameAsExpected,
      `NSIS ${nsisExts.length} / UI ${ui.length} / 期望 ${expected.length}` +
        (sameAsUi && sameAsExpected
          ? ''
          : ` · NSIS=[${nsisExts.join(' ')}] UI=[${ui.join(' ')}] 期望=[${expected.join(' ')}]`),
    );
  }
}

// ---- S3 openWithOnly 并集一致 ----
{
  const nsisOpenWith = nsisGroupExts('QP_EXTS_OPENWITH_ONLY') || [];
  const uiOpenWith = ['markdown', 'plain', 'code', 'config'].flatMap(
    (id) => uiGroupArrays(id).openWithOnly || [],
  );
  check(
    'S3 openWithOnly 并集一致（NSIS ↔ UI）',
    JSON.stringify([...nsisOpenWith].sort()) === JSON.stringify([...uiOpenWith].sort()),
    `NSIS ${nsisOpenWith.length} / UI ${uiOpenWith.length}` +
      (JSON.stringify([...nsisOpenWith].sort()) === JSON.stringify([...uiOpenWith].sort())
        ? ''
        : ` · NSIS=[${nsisOpenWith.join(' ')}] UI=[${uiOpenWith.join(' ')}]`),
  );
}

// ---- S4 硬编码危险名单（防「两处一起改错」）----
{
  const nsisOpenWith = new Set(nsisGroupExts('QP_EXTS_OPENWITH_ONLY') || []);
  const uiOpenWith = new Set(
    ['markdown', 'plain', 'code', 'config'].flatMap((id) => uiGroupArrays(id).openWithOnly || []),
  );
  const missingNsis = EXPECTED_OPENWITH_ONLY.filter((e) => !nsisOpenWith.has(e));
  const missingUi = EXPECTED_OPENWITH_ONLY.filter((e) => !uiOpenWith.has(e));

  check(
    'S4 18 个危险扩展名都在 NSIS 的 OPENWITH_ONLY 里',
    missingNsis.length === 0,
    missingNsis.length ? `缺失: ${missingNsis.join(' ')}` : '全部命中',
  );
  check(
    'S4 18 个危险扩展名都在 UI 的 openWithOnly 里',
    missingUi.length === 0,
    missingUi.length ? `缺失: ${missingUi.join(' ')}` : '全部命中',
  );

  // 危险名单绝不能出现在任何 defaultable 名单里 —— 这是本节最关键的一条。
  const leakedNsis = EXPECTED_OPENWITH_ONLY.filter((e) =>
    ['QP_EXTS_MARKDOWN', 'QP_EXTS_PLAIN', 'QP_EXTS_CODE', 'QP_EXTS_CONFIG'].some((k) =>
      (nsisGroupExts(k) || []).includes(e),
    ),
  );
  const leakedUi = EXPECTED_OPENWITH_ONLY.filter((e) =>
    ['markdown', 'plain', 'code', 'config'].some((id) =>
      (uiGroupArrays(id).defaultable || []).includes(e),
    ),
  );
  check(
    'S4 18 个危险扩展名不在任何 defaultable 名单里（NSIS）',
    leakedNsis.length === 0,
    leakedNsis.length ? `!!! 泄漏到可设为默认: ${leakedNsis.join(' ')}` : '无泄漏',
  );
  check(
    'S4 18 个危险扩展名不在任何 defaultable 名单里（UI）',
    leakedUi.length === 0,
    leakedUi.length ? `!!! 泄漏到可设为默认: ${leakedUi.join(' ')}` : '无泄漏',
  );

  const nsisDefaultable = [
    'QP_EXTS_MARKDOWN', 'QP_EXTS_PLAIN', 'QP_EXTS_CODE', 'QP_EXTS_CONFIG',
  ].flatMap((k) => nsisGroupExts(k) || []);
  const uiDefaultable = ['markdown', 'plain', 'code', 'config'].flatMap(
    (id) => uiGroupArrays(id).defaultable || [],
  );
  const expectNsisMissing = EXPECTED_DEFAULTABLE.filter((e) => !nsisDefaultable.includes(e));
  const expectUiMissing = EXPECTED_DEFAULTABLE.filter((e) => !uiDefaultable.includes(e));
  check(
    'S4 32 个 defaultable 都在 NSIS 四组宏里',
    expectNsisMissing.length === 0 && nsisDefaultable.length === 32,
    expectNsisMissing.length
      ? `缺失: ${expectNsisMissing.join(' ')}`
      : `全部命中（共 ${nsisDefaultable.length} 个）`,
  );
  check(
    'S4 32 个 defaultable 都在 UI 的 defaultable 里',
    expectUiMissing.length === 0 && uiDefaultable.length === 32,
    expectUiMissing.length
      ? `缺失: ${expectUiMissing.join(' ')}`
      : `全部命中（共 ${uiDefaultable.length} 个）`,
  );
}

// ---- S5 / S6 / S9 installer.nsh 的写入路径 ----
{
  // S5：QP_ASSOC_DEFAULT 只能由四个 defaultable 组宏展开
  const defaultCalls = [...instNsh.matchAll(/!insertmacro\s+QP_EXTS_(\w+)\s+QP_ASSOC_DEFAULT/g)].map(
    (m) => m[1],
  );
  const allowed = new Set(['MARKDOWN', 'PLAIN', 'CODE', 'CONFIG']);
  const illegal = defaultCalls.filter((k) => !allowed.has(k));
  check(
    'S5 QP_ASSOC_DEFAULT 只由 defaultable 四组宏展开',
    illegal.length === 0 && !/!insertmacro\s+QP_EACH_EXT\s+QP_ASSOC_DEFAULT/.test(instNsh),
    illegal.length
      ? `!!! 非法调用: ${illegal.join(' ')}`
      : `调用 [${[...new Set(defaultCalls)].join(', ')}]`,
  );

  // S5b：QP_ASSOC_DEFAULT 宏体自带 openwith-only 硬编码兜底拒绝
  const guardBody = /!macro\s+QP_ASSOC_DEFAULT\s+EXT([\s\S]*?)!macroend/.exec(instNsh);
  const guardExts = guardBody ? [...guardBody[1].matchAll(/\$\{EXT\}"\s*==\s*"(\.[a-z0-9]+)"/g)].map((x) => x[1]) : [];
  const guardMissing = EXPECTED_OPENWITH_ONLY.filter((e) => !guardExts.includes(e));
  check(
    'S5 QP_ASSOC_DEFAULT 内含 18 个危险扩展名的兜底拒绝',
    guardMissing.length === 0 && guardExts.length === 18,
    guardMissing.length
      ? `!!! 兜底缺失: ${guardMissing.join(' ')}`
      : `已硬编码 ${guardExts.length} 个`,
  );

  // S6：installer.nsh 里不允许出现删 UserChoice
  const deleteUserChoice = (instNsh.match(/DeleteRegKey[^\n]*UserChoice/g) || []).length;
  check(
    'S6 installer.nsh 不存在 DeleteRegKey … UserChoice',
    deleteUserChoice === 0,
    `命中 ${deleteUserChoice} 处`,
  );

  // S9：文案里不允许硬编码扩展名数量
  const countText = instNsh.match(/\d+\s*(?:种|types?)/g) || [];
  check(
    'S9 installer.nsh 文案不含硬编码数量',
    countText.length === 0,
    countText.length ? `!!! 命中: ${countText.join(' | ')}` : '无数量文案',
  );
}

// ------------------------------------------- S7 / S8 / S10 / S11 · 应用端（main.cjs）
//
// v1.0.3–v1.0.6 事故的另一半在 desktop/main.cjs 的 qp:assoc-apply：它无条件
// `Remove-Item $uk -Recurse -Force`，把用户的 UserChoice 连根拔掉。这一节专门
// 盯应用端的三条红线（永不删改 UserChoice / 18 个危险类型永不设为默认 / 接管前
// 必须备份）以及新增的两条只读 / 只还原 IPC。

const mainSrc = readFileSync(join(ROOT, 'desktop', 'main.cjs'), 'utf8');

/** 取 main.cjs 里某个 `const NAME = [...]` 数组的元素。 */
function cjsArray(name) {
  const m = new RegExp(`const\\s+${name}\\s*=\\s*\\[([\\s\\S]*?)\\];`).exec(mainSrc);
  return m ? [...m[1].matchAll(/'(\.[a-z0-9]+)'/g)].map((x) => x[1]) : null;
}

/** 取某个 ipcMain.handle('<channel>' …) 的整段源码（到下一个 handler 为止）。 */
function handlerSrc(channel) {
  const start = mainSrc.indexOf(`ipcMain.handle('${channel}'`);
  if (start < 0) return null;
  const rest = mainSrc.slice(start + 1);
  const next = rest.indexOf("ipcMain.handle('");
  return next < 0 ? mainSrc.slice(start) : mainSrc.slice(start, start + 1 + next);
}

/** 取 handler 里的 PowerShell 脚本模板。 */
function psScriptOf(handler) {
  if (!handler) return null;
  const m = /const script = `([\s\S]*?)\n`;/.exec(handler);
  return m ? m[1] : null;
}

/** 把 `function Xxx(...) { ... }` 定义整段抹成空格（保留下标，便于定位写操作）。 */
function blankFunctions(ps) {
  return ps.replace(/function\s+[\w-]+\([\s\S]*?\n\}\n/g, (m) => ' '.repeat(m.length));
}

/**
 * 抹掉 JS 源码里的块注释与行注释。
 *
 * 断言只应该盯**代码**里的关键字；注释里出现同名 token（例如 JSDoc 里解释
 * `becomesUnknown` 的语义）不该让断言误判。`[^:]` 前缀保护 `http://` 之类。
 * @param {string} src
 * @return {string}
 */
function stripJsComments(src) {
  return src
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/(^|[^:'"`\\])\/\/[^\n]*/g, '$1');
}

/**
 * 取 `const|let|var NAME = <表达式>;` 的**初始化表达式**（不含 `const NAME =`）。
 *
 * 按括号深度找语句结尾，因此容忍换行、嵌套括号、模板串 —— 只锁「这个名字被
 * 赋了什么」，不锁空格 / 括号 / 操作数顺序。
 * @param {string} src
 * @param {string} name
 * @return {string|null} 找不到返回 null
 */
function cjsInitExpr(src, name) {
  const m = new RegExp(`(?:const|let|var)\\s+${name}\\s*=`).exec(src);
  if (!m) return null;
  const from = m.index + m[0].length;
  let depth = 0;
  let quote = '';
  for (let i = from; i < src.length; i += 1) {
    const c = src[i];
    if (quote) {
      if (c === '\\') { i += 1; continue; }
      if (c === quote) quote = '';
      continue;
    }
    if (c === "'" || c === '"' || c === '`') { quote = c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth += 1; continue; }
    if (c === ')' || c === ']' || c === '}') { depth -= 1; continue; }
    if (c === ';' && depth === 0) return src.slice(from, i).trim();
  }
  return src.slice(from).trim();
}

/**
 * 取 `needle` 之前**最近的一条** `if (...)` 条件（从 `if (` 到 needle 之前的全部文本）。
 *
 * 用来判断「某个数组追加点被什么条件保护着」，但不锁条件里的空格 / 括号 / 顺序 ——
 * 要件是否齐备由调用方的正则自己判。
 * @param {string} src
 * @param {string} needle
 * @return {string|null}
 */
function psGuardBefore(src, needle) {
  const at = src.indexOf(needle);
  if (at < 0) return null;
  const ifAt = src.lastIndexOf('if (', at);
  return ifAt < 0 ? null : src.slice(ifAt, at);
}

const applyHandler = handlerSrc('qp:assoc-apply');
const applyPs = psScriptOf(applyHandler);
const auditHandler = handlerSrc('qp:assoc-audit');
const auditPs = psScriptOf(auditHandler);
const repairHandler = handlerSrc('qp:assoc-repair');
const repairPs = psScriptOf(repairHandler);

// ---- S7 应用端永不无条件删 UserChoice ----
{
  check('S7 qp:assoc-apply 存在且含 PowerShell 脚本', !!applyPs);

  // 旧版本的致命写法：if (Test-Path $uk) { Remove-Item $uk -Recurse -Force }
  const unconditional = /if\s*\(Test-Path\s+\$uk\)\s*\{\s*Remove-Item\s+\$uk/.test(applyPs || '');
  check(
    'S7 qp:assoc-apply 不存在「无条件删除 UserChoice」',
    !unconditional,
    unconditional ? '!!! 命中 if (Test-Path $uk) { Remove-Item $uk … }' : '未命中',
  );

  // 每一处 Remove-Item $uk 都必须紧跟在 `$uc -eq $progId` 的保护之后
  const removals = [...(applyPs || '').matchAll(/Remove-Item\s+\$uk/g)];
  const unguarded = removals.filter(
    (m) => !/\$uc\s+-eq\s+\$progId/.test(applyPs.slice(Math.max(0, m.index - 300), m.index)),
  );
  check(
    'S7 每一处 Remove-Item $uk 都受 $uc -eq $progId 保护',
    removals.length > 0 && unguarded.length === 0,
    `共 ${removals.length} 处 · 未受保护 ${unguarded.length} 处`,
  );

  // 接管前必须备份；open 分支必须走白名单
  check(
    'S7 qp:assoc-apply 接管前写 AssocBackup 备份',
    /AssocBackup/.test(applyPs || '') && /PrevDefault/.test(applyPs || '') && /HasPrevDefault/.test(applyPs || ''),
    '',
  );
  check(
    'S7 qp:assoc-apply 的 on 分支只放行 ASSOC_DEFAULTABLE_SET',
    /on\s*\?\s*ASSOC_DEFAULTABLE_SET\s*:\s*ASSOC_ALL_SET/.test(applyHandler || ''),
    '',
  );
  check(
    'S7 qp:assoc-apply 完全不碰 UserChoiceLatest',
    !/UserChoiceLatest/.test(applyPs || ''),
    '',
  );
}

// ---- S8 应用端白名单与硬编码期望逐元素一致 ----
{
  const cjsDefaultable = cjsArray('ASSOC_DEFAULTABLE');
  const cjsOpenWith = cjsArray('ASSOC_OPENWITH_ONLY');
  const uiDefaultable = ['markdown', 'plain', 'code', 'config'].flatMap(
    (id) => uiGroupArrays(id).defaultable || [],
  );

  check(
    'S8 main.cjs ASSOC_DEFAULTABLE 与硬编码期望逐元素一致（32 个）',
    !!cjsDefaultable && JSON.stringify(cjsDefaultable) === JSON.stringify(EXPECTED_DEFAULTABLE),
    cjsDefaultable ? `${cjsDefaultable.length} 个` : '!!! 未找到常量',
  );
  check(
    'S8 main.cjs ASSOC_DEFAULTABLE 与 associations.js 逐元素一致',
    !!cjsDefaultable && JSON.stringify(cjsDefaultable) === JSON.stringify(uiDefaultable),
    `main.cjs ${cjsDefaultable ? cjsDefaultable.length : '?'} / UI ${uiDefaultable.length}`,
  );
  check(
    'S8 main.cjs ASSOC_OPENWITH_ONLY 与硬编码期望逐元素一致（18 个）',
    !!cjsOpenWith && JSON.stringify(cjsOpenWith) === JSON.stringify(EXPECTED_OPENWITH_ONLY),
    cjsOpenWith ? `${cjsOpenWith.length} 个` : '!!! 未找到常量',
  );

  const leaked = EXPECTED_OPENWITH_ONLY.filter((e) => (cjsDefaultable || []).includes(e));
  check(
    'S8 18 个危险扩展名不在 main.cjs ASSOC_DEFAULTABLE 里',
    leaked.length === 0,
    leaked.length ? `!!! 泄漏到可设为默认: ${leaked.join(' ')}` : '无泄漏',
  );

  check(
    'S8 main.cjs 的 ASSOC_PROGID 与 installer 侧一致',
    /const\s+ASSOC_PROGID\s*=\s*'QuillPad\.TextFile'/.test(mainSrc) && instNsh.includes('QuillPad.TextFile'),
    '',
  );
}

// ---- S10 qp:assoc-repair：只允许三件事 ----
{
  check('S10 qp:assoc-repair 存在且含 PowerShell 脚本', !!repairPs);

  const body = repairPs || '';
  check(
    'S10 repair 不写 / 不删 UserChoice',
    !/Remove-Item\s+\$uk|New-ItemProperty[^\n]*\$uk|Set-ItemProperty[^\n]*\$uk/.test(body),
    '',
  );
  check('S10 repair 不碰 UserChoiceLatest', !/UserChoiceLatest/.test(body), '');
  // HKLM 只允许出现在**只读探测**里（判断「修完之后还有没有原生默认值」）。
  // 任何写指令出现在含 HKLM 的行上都是事故。
  const hklmLines = body.split('\n').filter((l) => l.includes('HKLM'));
  const hklmWrites = hklmLines.filter((l) =>
    /Set-ItemProperty|New-ItemProperty|New-Item\s|Remove-Item|Remove-ItemProperty|Set-Def|Remove-Def|DeleteValue/.test(l),
  );
  check(
    'S10 repair 只读 HKLM（只探测原生默认值，绝不写 HKLM）',
    hklmLines.length > 0 && hklmWrites.length === 0,
    `HKLM 行 ${hklmLines.length} 条 · 其中含写指令 ${hklmWrites.length} 条`,
  );
  check(
    'S10 repair 不动 OpenWithProgids / SupportedTypes / Capabilities',
    !/OpenWithProgids|SupportedTypes|Capabilities/.test(body),
    '',
  );
  check('S10 repair 写 RepairedAt 时间戳', /RepairedAt/.test(body), '');
  check(
    'S10 repair 的三个条件：默认值必须等于 progId 且 UserChoice 为空才动',
    /\$def\s+-ne\s+\$progId/.test(body) && /\$uc\s+-eq\s+\$progId/.test(body) && /\$uc\s+-ne\s+''/.test(body),
    '',
  );

  // 所有写操作必须落在 `if (-not $dryRun) { … }` 里 —— dryRun 时注册表零变化
  const noFns = blankFunctions(body);
  const dry = /if \(-not \$dryRun\) \{([\s\S]*?)\n  \}/.exec(noFns);
  const writes = [...noFns.matchAll(/(?:Set-Def|Remove-Def|Ensure-Key|New-ItemProperty|Set-ItemProperty|Remove-Item)\s/g)];
  const outside = dry
    ? writes.filter((m) => m.index < dry.index || m.index > dry.index + dry[0].length)
    : writes;
  check(
    'S10 repair 的写操作全部包在 if (-not $dryRun) 内（dryRun 零变化）',
    !!dry && writes.length > 0 && outside.length === 0,
    dry ? `写操作 ${writes.length} 处 · 逃逸 ${outside.length} 处` : '!!! 未找到 dryRun 保护块',
  );
}

// ---- S11 qp:assoc-audit：纯只读 ----
{
  check('S11 qp:assoc-audit 存在且含 PowerShell 脚本', !!auditPs);
  const body = auditPs || '';
  const writeHit = body.match(
    /Set-ItemProperty|New-ItemProperty|New-Item\s|Remove-Item|Remove-ItemProperty|DeleteValue|Set-Def|Remove-Def|WriteRegStr/g,
  );
  check(
    'S11 qp:assoc-audit 是纯只读（无任何注册表写操作）',
    !writeHit,
    writeHit ? `!!! 命中: ${[...new Set(writeHit)].join(' ')}` : '无写操作',
  );
}

// ---- S12 卸载端：按备份还原 + 展开顺序 ----
{
  const dropBody = /!macro\s+QP_DROP_EXT\s+EXT([\s\S]*?)!macroend/.exec(traces);
  const body = dropBody ? dropBody[1] : '';
  check(
    'S12 QP_DROP_EXT 读 AssocBackup 还原默认关联',
    /AssocBackup/.test(body) && /PrevDefault/.test(body) && /HasPrevDefault/.test(body),
    '',
  );
  check(
    'S12 QP_DROP_EXT 仍只在 UserChoice 指向本产品时才删',
    /ReadRegStr\s+\$QpA[^\n]*UserChoice"\s+"ProgId"/.test(body) &&
      /\$\{If\}\s+\$QpA\s*==\s*"\$\{QP_PROGID\}"/.test(body),
    '',
  );
  check('S12 QP_DROP_EXT 完全不碰 UserChoiceLatest', !/UserChoiceLatest/.test(body), '');

  const sweepAll = /!macro\s+QP_SWEEP_ALL([\s\S]*?)!macroend/.exec(traces);
  const sweepBody = sweepAll ? sweepAll[1] : '';
  check(
    'S12 QP_SWEEP_ALL 里 QP_SWEEP_ASSOC 排在 QP_SWEEP_REG_MAIN 之前',
    sweepBody.includes('QP_SWEEP_ASSOC') &&
      sweepBody.indexOf('QP_SWEEP_ASSOC') < sweepBody.indexOf('QP_SWEEP_REG_MAIN'),
    '',
  );

  const customUnInstall = /!macro\s+customUnInstall([\s\S]*?)!macroend/.exec(instNsh);
  const uninstBody = customUnInstall ? customUnInstall[1] : '';
  check(
    'S12 customUnInstall 里 QP_SWEEP_ASSOC 排在 QP_SWEEP_REG_MAIN 之前',
    uninstBody.includes('QP_SWEEP_ASSOC') &&
      uninstBody.indexOf('QP_SWEEP_ASSOC') < uninstBody.indexOf('QP_SWEEP_REG_MAIN'),
    '',
  );

  // 文件头写死了「本文件里不许出现 Call」（electron-builder 的卸载段只允许
  // Call `un.*`）。注释里提到 Call 不算，所以先剥掉 `;` 行注释再查指令。
  const tracesCode = traces.replace(/;[^\n]*/g, '');
  check(
    'S12 traces.nsh 仍不出现 Call 指令（electron-builder 卸载段硬约束）',
    !/(^|\n)\s*Call\b/.test(tracesCode) && !/\$\{StrCase\}|\$\{StrLoc\}/.test(tracesCode),
    '',
  );
}

// ------------------------------- S14 / S15 / S16 · 渲染层（阶段 B2）
//
// v1.0.3–v1.0.6 的 UX 欺骗：`src/ui/dialogs.js` 把 `g.exts`（defaultable +
// openWithOnly）整包传给 `assocApply(..., true)`，主进程白名单把 18 个危险类型
// 丢进 `dropped` 静默丢弃，界面上却显示「已设置」。这一节盯住渲染层不再犯。

const dialogsSrc = readFileSync(join(ROOT, 'src', 'ui', 'dialogs.js'), 'utf8');
const preloadSrc = readFileSync(join(ROOT, 'desktop', 'preload.cjs'), 'utf8');
const desktopJsSrc = readFileSync(join(ROOT, 'src', 'core', 'desktop.js'), 'utf8');

// ---- S14 apply 只下发 defaultable ----
{
  check(
    'S14 dialogs.js 不存在把 g.exts 传给 assocApply 的调用（也不再有 g.exts 引用）',
    !/assocApply\(\s*g\.exts/.test(dialogsSrc) && !/\bg\.exts\b/.test(dialogsSrc),
    /\bg\.exts\b/.test(dialogsSrc) ? '!!! 仍有 g.exts 引用' : '无 g.exts 引用',
  );
  check(
    'S14 dialogs.js 的 apply 路径使用 g.defaultable',
    /assocApply\(\s*g\.defaultable/.test(dialogsSrc),
    '',
  );
  check(
    'S14 dialogs.js 渲染「只进打开方式」只读行（data-openwith）',
    /data-openwith=/.test(dialogsSrc) && /qp-assoc__openwith/.test(dialogsSrc),
    '',
  );
  check(
    'S14 dialogs.js 有 protected 状态与「去设置」链接',
    /dataset\.assocState = 'protected'/.test(dialogsSrc) && /data-goto-settings/.test(dialogsSrc),
    '',
  );
  check(
    'S14 dialogs.js 的 data-state 只承载分组 id，状态值写在 data-assoc-state（不互相覆盖）',
    /data-state="\$\{escapeHtml\(g\.id\)\}"/.test(dialogsSrc) &&
      /dataset\.assocState = /.test(dialogsSrc) &&
      !/cell\.dataset\.state\s*=/.test(dialogsSrc),
    '',
  );
  check(
    'S14 dialogs.js 如实反映主进程返回（count / skipped / protectedCount / dropped / ENOTALLOWED）',
    /res\.protectedCount/.test(dialogsSrc) &&
      /res\.dropped/.test(dialogsSrc) &&
      /res\.skipped/.test(dialogsSrc) &&
      /ENOTALLOWED/.test(dialogsSrc),
    '',
  );
}

// ---- S15 桥接层暴露两条新 IPC ----
{
  check(
    'S15 preload.cjs 暴露 assocAudit → qp:assoc-audit',
    /assocAudit:\s*\(\)\s*=>/.test(preloadSrc) && /'qp:assoc-audit'/.test(preloadSrc),
    '',
  );
  check(
    'S15 preload.cjs 暴露 assocRepair → qp:assoc-repair',
    /assocRepair:\s*\(payload\)\s*=>/.test(preloadSrc) && /'qp:assoc-repair'/.test(preloadSrc),
    '',
  );
  check(
    'S15 src/core/desktop.js 导出 assocAudit / assocRepair',
    /export function assocAudit\(/.test(desktopJsSrc) && /export function assocRepair\(/.test(desktopJsSrc),
    '',
  );
  check(
    'S15 desktop.js 的两条新桥接都走 call()（失败归一成 {ok:false,code,error}）',
    /call\('assocAudit'\)/.test(desktopJsSrc) && /call\('assocRepair'/.test(desktopJsSrc),
    '',
  );
  check(
    'S15 desktop.js 有 canRepairAssociations 能力探测',
    /export function canRepairAssociations\(/.test(desktopJsSrc),
    '',
  );
}

// ---- S16 修复入口：先只读体检，且绝不在自动 / 初始化路径上写注册表 ----
{
  const fnMatch = /const runRepair = async \(\) => \{([\s\S]*?)\n      \};\n/.exec(dialogsSrc);
  const fn = fnMatch ? fnMatch[1] : '';
  check('S16 dialogs.js 存在 runRepair 修复入口函数', !!fnMatch, fnMatch ? '' : '!!! 未找到');

  const auditAt = fn.indexOf('assocAudit(');
  // 恰好两处 assocRepair：确认前的 dryRun 预览（只读）+ 确认后的真修（写）。
  const dryAt = fn.indexOf('assocRepair({ dryRun: true })');
  const realAt = fn.indexOf('assocRepair({ dryRun: false })');
  check(
    'S16 runRepair 内先调 assocAudit（只读）再调 assocRepair',
    auditAt >= 0 && dryAt >= 0 && realAt >= 0 && auditAt < dryAt && dryAt < realAt,
    `audit@${auditAt} dryRun@${dryAt} 真修@${realAt}`,
  );

  const guardAt = fn.indexOf('if (confirmed !== true) return;');
  check(
    'S16 真修（dryRun:false）必须在显式确认的早退守卫之后',
    /const confirmed = await openModal\(/.test(fn) &&
      guardAt >= 0 &&
      guardAt > dryAt &&
      guardAt < realAt,
    guardAt >= 0
      ? `dryRun@${dryAt} < 守卫@${guardAt} < 真修@${realAt}`
      : '!!! 缺少 if (confirmed !== true) return;',
  );

  const repairCalls = (dialogsSrc.match(/assocRepair\(/g) || []).length;
  check(
    'S16 assocRepair 全文件恰好两处（确认前 dryRun 预览 + 确认后真修，无第三条路径）',
    repairCalls === 2,
    `共 ${repairCalls} 处`,
  );

  const runRepairCalls = [...dialogsSrc.matchAll(/runRepair\s*\(/g)];
  const before = runRepairCalls.length
    ? dialogsSrc.slice(Math.max(0, runRepairCalls[0].index - 200), runRepairCalls[0].index)
    : '';
  check(
    'S16 runRepair 只在 click 回调里被调用（不在 onMount / refresh 等自动路径）',
    runRepairCalls.length === 1 && /addEventListener\('click'/.test(before),
    `调用点 ${runRepairCalls.length} 处`,
  );

  check('S16 修复入口渲染了按钮 data-assoc-repair', /data-assoc-repair/.test(dialogsSrc), '');
  check(
    'S16 确认框用 dryRun 预览渲染「将被修复」，不用 audit.hijacked（避免 over-promise）',
    /preview\.repaired/.test(fn) && /preview\.skipped/.test(fn) && !/hijacked\.join/.test(fn),
    '',
  );
  check(
    'S16 确认框与结果框都如实展示 becomesUnknown 分组',
    /preview\.becomesUnknown/.test(fn) && /res\.becomesUnknown/.test(fn),
    '',
  );
  check('S16 真修调用显式传 dryRun: false', /assocRepair\(\{\s*dryRun:\s*false\s*\}\)/.test(fn), '');
}

// ---- S17 audit / repair 的三分类口径必须一致（机器状态无关的静态锁） ----
//
// 背景：QA 曾报「audit 说 9 个类型要手动、repair 却把它们修掉了」。team-lead 裁定
// 那 9 个类型（.mjs .cjs .py .php .rb .lua .bash .zsh .ps1）HKLM 本来就没有默认值，
// 「没有任何关联」就是它们的系统原生状态，**必须照修**；needsManual 只保留
// 「UserChoice 指向我们自己」这一种真正无法自动修复的情况。
//
// e2e（assoc-e2e.mjs）里的口径断言依赖**本机注册表状态** —— 机器一旦被修过就没有
// 样本可验。所以这里再钉一层纯静态断言：只要有人把 needsManual 改回「无备份且 HKLM
// 无默认值」之类的旧口径，无论机器处于什么状态都会红。
//
// **写法约定（去脆弱性）**：这一节只做「语义 / 要件齐备性」检查，**不锁**空格、括号、
// 操作数顺序、简写 vs 显式写法、变量名之外的任何排版。行为不变的重构（换顺序、加括号、
// 提取中间变量）必须不会让它们变红 —— 否则误报几次之后维护者就会学会忽略这个闸门。
// 代价：把判定式整体提取成另一个函数时需要同步更新这里（已在报告里记为已知缺口）。
{
  const auditJs = stripJsComments(auditHandler || '');
  const repairJs = repairHandler || '';
  const repairBody = repairPs || '';

  const manualExpr = cjsInitExpr(auditJs, 'needsManual');
  const unknownExpr = cjsInitExpr(auditJs, 'becomesUnknown');
  const flat = (s) => (s || '').replace(/\s+/g, ' ').trim();

  // ---- needsManual：语义锁 ----
  // 「只有一种情况」= 必须同时引用 hijacked 与 userChoice / ASSOC_PROGID，
  // 且**没有或分支**（`||`）—— 一旦出现 `||` 就说明还有第二种情况。
  check(
    'S17 audit 的 needsManual 判定同时引用 hijacked 与 userChoice / ASSOC_PROGID（语义锁，不锁排版）',
    !!manualExpr &&
      /\bhijacked\b/.test(manualExpr) &&
      /\buserChoice\b/.test(manualExpr) &&
      /\bASSOC_PROGID\b/.test(manualExpr),
    manualExpr ? `判定式: ${flat(manualExpr)}` : '!!! 未找到 const needsManual = …',
  );
  check(
    'S17 audit 的 needsManual 判定不含或分支（||）——「只有一种情况」的真实含义就是没有第二种',
    !!manualExpr && !/\|\|/.test(manualExpr),
    manualExpr ? `判定式: ${flat(manualExpr)}` : '!!! 未找到判定式',
  );
  check(
    'S17 audit 的 needsManual 判定不依赖备份 / HKLM 默认值（旧口径会把 9 个原生类型误判成「无法自动修复」）',
    !!manualExpr && !/hasBackup|hasHklmDefault|hasPrevDefault|prevDefault/.test(manualExpr),
    manualExpr ? `判定式: ${flat(manualExpr)}` : '!!! 未找到判定式',
  );

  // ---- becomesUnknown：返回点 + 要件齐备性（顺序无关） ----
  const unknownReturns = (auditJs.match(/becomesUnknown\s*[:,]/g) || []).length;
  check(
    'S17 audit 逐项与顶层都返回 becomesUnknown（容忍简写 `becomesUnknown,` 与显式 `becomesUnknown: …`）',
    unknownReturns >= 2,
    `becomesUnknown 返回点 ${unknownReturns} 处（需 ≥2：逐项 + 顶层）`,
  );
  // 四个必须齐备的要素。**顺序无关**：只要都出现在判定式里即可。
  const unknownFactors = [
    ['hijacked（被接管）', /\bhijacked\b/],
    ['userChoice（无用户选择）', /\buserChoice\b/],
    ['HKLM 原生默认值（hasHklmDefault / hasLmDef）', /hasHklmDefault|hklmDefault|hasLmDef/],
    ['修复后 HKCU 侧取值（prevDefault / afterValue / hasPrevDefault）', /prevDefault|afterValue|hasPrevDefault/],
  ];
  const missing = unknownFactors.filter(([, re]) => !re.test(unknownExpr || '')).map(([n]) => n);
  check(
    'S17 audit 的 becomesUnknown 判定四要素齐备（hijacked ∧ userChoice ∧ HKLM 无默认值 ∧ 修复后取值；顺序无关）',
    !!unknownExpr && missing.length === 0,
    unknownExpr
      ? `判定式: ${flat(unknownExpr)} · 缺失要素: ${missing.join(' / ') || '无'}`
      : '!!! 未找到 const becomesUnknown = …',
  );

  // ---- repair 侧 ----
  const manualAppends = (repairBody.match(/\$needsManual \+= \$e/g) || []).length;
  const manualGuard = psGuardBefore(repairBody, '$needsManual += $e');
  check(
    'S17 repair 的 PS 侧 needsManual 追加点恰好 1 处，且保护条件引用 $uc 与 $progId',
    manualAppends === 1 && !!manualGuard && /\$uc\b/.test(manualGuard) && /\$progId\b/.test(manualGuard),
    `追加点 ${manualAppends} 处 · 保护条件: ${flat(manualGuard) || '(缺)'}`,
  );
  const unknownGuard = psGuardBefore(repairBody, '$becomesUnknown += $e');
  const psFactors = [
    ['$hasLmDef', /\$hasLmDef\b/],
    ['$afterHasValue', /\$afterHasValue\b/],
    ['$afterValue', /\$afterValue\b/],
  ];
  const psMissing = psFactors.filter(([, re]) => !re.test(unknownGuard || '')).map(([n]) => n);
  check(
    'S17 repair 的 becomesUnknown 判定三要素齐备（$hasLmDef ∧ $afterHasValue ∧ $afterValue；顺序无关）',
    !!unknownGuard && psMissing.length === 0,
    unknownGuard
      ? `保护条件: ${flat(unknownGuard)} · 缺失要素: ${psMissing.join(' / ') || '无'}`
      : '!!! 未找到 $becomesUnknown += $e 之前的 if 条件',
  );
  check(
    'S17 repair 的 JS 侧回传 becomesUnknown',
    /becomesUnknown: asStringArray\(data\.becomesUnknown\)/.test(repairJs),
    '',
  );
  check(
    'S17 EDEV 早退分支回传 dropped（与 ENOTALLOWED 口径一致，UI 靠它提示丢弃项）',
    /code: 'EDEV',[\s\S]{0,200}?\bdropped\b/.test(mainSrc),
    '',
  );
}

// ------------------------------------------------------------------ R) 运行
check(`卸载器产物存在（${VERSION}）`, existsSync(EXE), EXE);
if (existsSync(EXE)) {
  const sizeKb = Math.round(statSync(EXE).size / 1024);
  check('卸载器体积合理（不是空壳）', sizeKb > 40 && sizeKb < 2048, `${sizeKb} KB`);
}

const installedDirs = [join(PROGRAMS, 'QuillPad'), join(PROGRAMS86, 'QuillPad')].filter((p) =>
  existsSync(p),
);

if (VERIFY_CLEAN) {
  // ---------------------------------------------- C) 清后断言
  for (const d of [
    join(PROGRAMS, 'QuillPad'),
    join(PROGRAMS86, 'QuillPad'),
    join(LOCALAPPDATA, 'Programs', 'QuillPad'),
    join(APPDATA, 'QuillPad'),
    join(LOCALAPPDATA, 'QuillPad'),
    join(LOCALAPPDATA, 'quillpad-updater'),
    join(LOCALAPPDATA, 'Temp', 'QuillPad'),
  ]) {
    check(`已删除目录 ${d}`, !existsSync(d));
  }

  for (const f of [
    join(PROFILE, 'Desktop', 'QuillPad.lnk'),
    join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'QuillPad.lnk'),
    join(APPDATA, 'Microsoft', 'Windows', 'Start Menu', 'Programs', '卸载 QuillPad.lnk'),
    join(
      APPDATA,
      'Microsoft',
      'Internet Explorer',
      'Quick Launch',
      'User Pinned',
      'TaskBar',
      'QuillPad.lnk',
    ),
  ]) {
    check(`已删除快捷方式 ${f}`, !existsSync(f));
  }

  const reg = readRegistry();
  check('能读取注册表状态', reg !== null, reg ? '' : 'PowerShell 查询失败');
  if (reg) {
    check('注册表无 QuillPad 卸载项', reg.uninstKeys === 0, `剩 ${reg.uninstKeys} 项`);
    check('注册表无 ProgID', reg.progId === false);
    check('注册表无 App Paths', reg.appPaths === false);
    check('注册表无「用 QuillPad 打开」右键菜单', reg.contextMenu === false);
    check('MuiCache 无 QuillPad 残留', reg.mui === 0, `剩 ${reg.mui} 个值`);
    check('关联 Toast 无 QuillPad 残留', reg.toasts === 0, `剩 ${reg.toasts} 个值`);
    check('「打开方式」列表无 QuillPad 残留', reg.openWithList === 0, `剩 ${reg.openWithList} 个值`);
    check('能力注册已删除（默认应用页不再有 QuillPad）', reg.capabilities === false);
    check('「默认应用」注册表值已删除', reg.registeredApp === false);
    check(
      '默认关联已撤销（.md / .txt 不再指向 QuillPad）',
      reg.defaultMd !== 'QuillPad.TextFile' && reg.defaultTxt !== 'QuillPad.TextFile',
      `.md=${reg.defaultMd || '(空)'} .txt=${reg.defaultTxt || '(空)'}`,
    );
  }

  const scan = runScan();
  check(
    '自扫描确认干净（退出码 0）',
    scan.status === 0,
    `exit=${scan.status}；日志末尾：${scan.log.split('\n').filter(Boolean).slice(-2).join(' / ')}`,
  );
} else {
  // ---------------------------------------------- R) 扫描能力
  const reg = readRegistry();
  if (reg) {
    check('扫描前能读到注册表状态', true, JSON.stringify(reg));
  }

  const scan = runScan();
  // 「有痕迹」的口径必须与扫描器自己的判定对齐。openWithList 也算：
  // 清单**外**扩展名（如 .srt）的「打开方式」MRU 里可能留着指向已删除 exe 的
  // 槽位 —— 这类残留不体现在 uninstKeys / installedDirs / progId 任何一项上，
  // 但扫描器（QP_SWEEP_OPENWITH_MRU）看得见，会如实返回 exit=1。
  // 早先把这一项漏在外面，会让「本机已卸载但仍有 MRU 残留」被误判成「应当干净」。
  const hasTraces =
    (reg && reg.uninstKeys > 0) ||
    installedDirs.length > 0 ||
    (reg && reg.progId) ||
    (reg && reg.openWithList > 0);
  check(
    hasTraces ? '有安装时扫描返回「发现痕迹」(exit=1)' : '无安装时扫描返回「干净」(exit=0)',
    hasTraces ? scan.status === 1 : scan.status === 0,
    `exit=${scan.status}（期望 ${hasTraces ? 1 : 0}）`,
  );
  check('日志确实写入并带 BOM（UTF-16LE 可读）', scan.log.includes(`QuillPad 卸载器 ${VERSION}`), LOG);
  check('日志里能列出安装目录', /目录\s+.*QuillPad/i.test(scan.log));

  if (hasTraces) {
    // 逐项只在「本机确实存在」时断言 —— 刚装完还没启动过时没有 %APPDATA% 数据目录，
    // 那不是扫描器的错。
    if (installedDirs.length) {
      check(
        '能认出 Program Files 下的安装目录',
        scan.log.includes(join(PROGRAMS, 'QuillPad')) ||
          scan.log.includes(join(PROGRAMS86, 'QuillPad')),
      );
    }
    const dataDir = join(APPDATA, 'QuillPad');
    if (existsSync(dataDir)) {
      check('能认出用户数据目录 %APPDATA%\\QuillPad', scan.log.includes(dataDir));
    }
    if (reg && reg.uninstKeys > 0) {
      check(
        '能认出注册表卸载项（含 GUID 命名的键）',
        /卸载项\s+HK(LM|CU)\\.*Uninstall\\/i.test(scan.log),
      );
    }
    if (reg && reg.contextMenu) {
      check('能认出「用 QuillPad 打开」右键菜单', scan.log.includes('*\\shell\\QuillPad'));
    }
    if (reg && reg.appPaths) {
      check('能认出 App Paths 注册项', scan.log.includes('App Paths\\QuillPad.exe'));
    }
  }
}

// ------------------------------------------------------------------ 汇总
const failed = results.filter((r) => !r.ok);
console.log(`\n通过 ${results.length - failed.length}/${results.length}`);
if (failed.length) {
  console.log('失败项：');
  failed.forEach((f) => console.log(`  - ${f.name} ${f.detail}`));
}
process.exit(failed.length ? 1 : 0);
