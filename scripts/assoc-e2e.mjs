#!/usr/bin/env node
/**
 * QuillPad · 文件关联真机端到端验证（Electron 驱动）
 *
 * 用 playwright-core 的 `_electron` 拉起**真实的** `desktop/main.cjs`（开发模式），
 * 在渲染层通过 `window.quillpadDesktop` 调真实的 IPC 处理器，并直接点真实的
 * 应用内对话框按钮 —— 不重写任何 PowerShell 逻辑，不走任何替身。
 *
 * 每一步前后都用 `scripts/assoc-guard.mjs` 对真实注册表做快照并逐字段比对，
 * 「注册表零变化」是**实测**出来的，不是推断出来的。
 *
 * 用法：
 *   node scripts/assoc-e2e.mjs --phase pre      # 只读 + 机器状态无关的不变量 + 白名单负向 + 取消路径
 *   node scripts/assoc-e2e.mjs --phase fakeuc   # 伪造 UserChoice 场景（needsManual / 去设置链接）
 *   node scripts/assoc-e2e.mjs --phase repair   # 真修复（用户授权）+ 逐字段断言
 *   node scripts/assoc-e2e.mjs --phase unknown --baseline <baseline.json>
 *                                               # 受控复现 becomesUnknown（样本需先手工造好）
 *
 * `--phase pre` **刻意不硬编码「机器处于被旧版本接管状态」** —— 那种断言在已修复的
 * 机器上会永久红，一个永远红的测试会被学会忽略。「被接管态」的覆盖交给
 * `--phase unknown`（受控样本、净变化为零、可重复）与 `--phase repair`。
 *
 * `--phase unknown` 的样本由调用方手工写入（只写 HKCU\Software\Classes\.ext 的默认值
 * = QuillPad.TextFile，且只挑「HKLM 无原生默认值」的类型），因此本阶段只负责验证与
 * 收尾比对，**不自己造样本**。`--baseline` 是造样本**之前**的快照，用于收尾确认
 * 机器回到原状。
 *
 * 退出码：0 = 全部断言通过；1 = 有断言失败；2 = 环境 / 启动失败。
 * 结果同时写到 `<tmp>/report-<phase>.json`，便于回传。
 */

import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { _electron as electron } from 'playwright-core';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const GUARD = path.join(ROOT, 'scripts', 'assoc-guard.mjs');
const ELECTRON_EXE = path.join(ROOT, 'node_modules', 'electron', 'dist', 'electron.exe');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'qp-assoc-e2e-'));

const PROGID = 'QuillPad.TextFile';
/** C3 的四个核心类型：原生 ProgID 与 open 动词期望。 */
const NATIVE = {
  '.cmd': 'cmdfile',
  '.bat': 'batfile',
  '.js': 'JSFile',
  '.sh': 'sh_auto_file',
};

/* ------------------------------------------------------------------ 工具 */

/** @type {Array<{id: string, ok: boolean, detail: string}>} */
const results = [];
const check = (id, ok, detail) => {
  results.push({ id, ok: !!ok, detail: String(detail) });
  process.stdout.write(`${ok ? 'PASS' : 'FAIL'}  ${id}  ::  ${detail}\n`);
};

/**
 * @param {string} cmd
 * @param {string[]} args
 * @return {Promise<{code: number, stdout: string, stderr: string}>}
 */
function run(cmd, args) {
  return new Promise((resolve) => {
    execFile(cmd, args, { cwd: ROOT, windowsHide: true, timeout: 180000, maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, stdout: String(stdout || ''), stderr: String(stderr || '') });
    });
  });
}

const snaps = new Map();
async function snap(name) {
  const file = path.join(TMP, `${name}.json`);
  const r = await run(process.execPath, [GUARD, '--dump', '--out', file]);
  if (r.code !== 0) throw new Error(`快照 ${name} 失败：${r.stderr}`);
  snaps.set(name, file);
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

/** 忽略 meta（时间戳 / 主机名）后的深度相等。 */
function sameRegistry(a, b) {
  const strip = (s) => JSON.stringify({ exts: s.exts, progids: s.progids });
  return strip(a) === strip(b);
}

/** 逐字段列出两份快照的差异（忽略 meta）。 */
function diffFields(a, b) {
  const out = [];
  for (const ext of Object.keys(a.exts)) {
    const ra = a.exts[ext];
    const rb = b.exts[ext];
    if (!rb) { out.push(`${ext}: 缺失`); continue; }
    for (const k of Object.keys(ra)) {
      if (k === 'ext' || k === 'kind') continue;
      if (ra[k] !== rb[k]) out.push(`${ext}.${k}: ${JSON.stringify(ra[k])} -> ${JSON.stringify(rb[k])}`);
    }
  }
  for (const p of Object.keys(a.progids || {})) {
    for (const hive of ['hkcu', 'hklm', 'hkcr']) {
      for (const k of ['keyExists', 'def', 'verbs', 'openCommand', 'runasExists', 'runasCommand']) {
        const va = JSON.stringify(a.progids[p]?.[hive]?.[k]);
        const vb = JSON.stringify(b.progids[p]?.[hive]?.[k]);
        if (va !== vb) out.push(`progid:${p}.${hive}.${k}: ${va} -> ${vb}`);
      }
    }
  }
  return out;
}

async function guardCompare(before, after, allowRepair) {
  const args = [GUARD, '--compare', snaps.get(before), snaps.get(after)];
  if (allowRepair) args.push('--allow-repair');
  return run(process.execPath, args);
}

/* ------------------------------------------------------------------ Electron */

/**
 * 拉起真实 Electron。
 *
 * 沙箱的 Bash 会注入 `ELECTRON_RUN_AS_NODE=1` 与 NODE_OPTIONS shim —— 不删掉
 * 的话 Electron 起不来（会当成普通 node 进程跑）。
 */
async function launch() {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.NODE_OPTIONS;
  const app = await electron.launch({
    executablePath: ELECTRON_EXE,
    args: ['.'],
    cwd: ROOT,
    env,
    timeout: 180000,
  });
  const win = await app.firstWindow();
  await win.waitForFunction(() => !!window.quillpad && !!window.quillpadDesktop, null, { timeout: 120000 });
  return { app, win };
}

async function shutdown(app) {
  try { await app.close(); } catch { /* 忽略 */ }
  try { app.process()?.kill(); } catch { /* 忽略 */ }
}

const ipc = (win, method, ...args) =>
  win.evaluate(([m, a]) => window.quillpadDesktop[m](...a), [method, args]);

/* ------------------------------------------------------------------ 阶段 */

/**
 * 阶段 pre：**全程只读 + 只断言与机器状态无关的不变量**。
 *
 * 设计约束（team-lead 裁定）：本阶段**绝不能**硬编码「机器处于被旧版本接管状态」。
 * 原因：这类断言在已修复的机器上会**永久红**，一个永远红的测试会被学会忽略。
 * 「被接管态」的覆盖全部交给 `--phase unknown`（受控样本、净变化为零、可重复）
 * 与 `--phase repair`（用户授权的真修复）。
 *
 * 因此这里只保留：负向 / 白名单 / 取消路径 / 注册表零变化 / **关系型不变量**
 * （集合包含、互斥、划分、双向口径一致 —— 空集对空集也算一致）。
 * 不做「先探测机器状态再跳过」：每个分支都断言真实的不变量。
 */
async function phasePre() {
  const s0 = await snap('pre-0');
  check('pre.0 基线快照覆盖 50 个扩展名（guard 工作正常）',
    Object.keys(s0.exts || {}).length === 50, `${Object.keys(s0.exts || {}).length} 个扩展名`);

  const { app, win } = await launch();
  try {
    /* ---- 1. qp:assoc-audit 只读体检 ---- */
    const audit = await ipc(win, 'assocAudit');
    check('pre.1 audit 返回 ok', audit.ok === true, JSON.stringify({ ok: audit.ok, code: audit.code, error: audit.error }));
    const hijacked = audit.hijacked || [];
    const auditManual = audit.needsManual || [];
    const auditUnknown = audit.becomesUnknown || [];
    const items = audit.items || [];
    check('pre.1 audit.items 共 50 条', items.length === 50, `${items.length} 条`);
    // 口径裁定（team-lead）：needsManual 只保留「UserChoice 指向我们自己」这一种真正
    // 无法自动修复的情况；「HKLM 无原生默认值」的那 9 个类型改为 becomesUnknown ——
    // 删掉 QuillPad 写的 HKCU 默认值就是恢复它们的系统原生状态，必须照修。
    // 这是**不变量**：集合为空时 vacuously 通过，非空时每一项都必须有我方 UserChoice。
    check('pre.1 audit.needsManual 只含「UserChoice 指向 QuillPad」的类型',
      auditManual.every((e) => items.some((i) => i.ext === e && i.userChoice === PROGID)),
      `needsManual(${auditManual.length}) = ${auditManual.join(' ') || '(空)'}`);
    // 关系型不变量：becomesUnknown 只能出现在被接管的类型里（与机器状态无关）。
    check('pre.1 audit.becomesUnknown ⊆ audit.hijacked（只有被接管的类型才可能「修完无默认程序」）',
      auditUnknown.every((e) => hijacked.includes(e)),
      `becomesUnknown=[${auditUnknown.join(' ') || '(空)'}] · hijacked=[${hijacked.join(' ') || '(空)'}]`);
    const s1 = await snap('pre-1');
    check('pre.1 audit 之后注册表零变化', sameRegistry(s0, s1), diffFields(s0, s1).join(' | ') || '逐字段相同');

    /* ---- 2. qp:assoc-repair dryRun ---- */
    const dry = await ipc(win, 'assocRepair', { dryRun: true });
    check('pre.2 dryRun 返回 ok 且 dryRun=true', dry.ok === true && dry.dryRun === true, JSON.stringify({ ok: dry.ok, dryRun: dry.dryRun, code: dry.code }));
    const dryRepaired = dry.repaired || [];
    const drySkipped = dry.skipped || [];
    const dryManual = dry.needsManual || [];
    const dryUnknown = dry.becomesUnknown || [];
    // 关系型不变量 ①：三个返回集合必须构成 openwith-only 全集的一个**划分**（不重不漏）。
    // openwith-only 的成员由 audit.items[].kind 决定，与机器状态无关。
    const openWithOnly = items.filter((i) => i.kind === 'openwith').map((i) => i.ext).sort();
    const union = [...new Set([...dryRepaired, ...drySkipped, ...dryManual])].sort();
    const overlap = [...dryRepaired, ...drySkipped, ...dryManual].filter(
      (e, i, arr) => arr.indexOf(e) !== i,
    );
    check('pre.2 dryRun 的 repaired / skipped / needsManual 互斥且覆盖全部 openwith-only（划分不变量）',
      overlap.length === 0 && JSON.stringify(union) === JSON.stringify(openWithOnly),
      `openwith-only ${openWithOnly.length} 个 · 并集 ${union.length} 个 · 重叠 ${overlap.length} 个`);
    // 关系型不变量 ②：repair 只修 audit 说「被接管」的类型，且 becomesUnknown ⊆ repaired。
    check('pre.2 dryRun.repaired ⊆ audit.hijacked（repair 绝不碰 audit 没判为被接管的类型）',
      dryRepaired.every((e) => hijacked.includes(e)),
      `repaired=[${dryRepaired.join(' ') || '(空)'}] · hijacked=[${hijacked.join(' ') || '(空)'}]`);
    check('pre.2 dryRun.becomesUnknown ⊆ dryRun.repaired（只有真被修的类型才可能「修完无默认程序」）',
      dryUnknown.every((e) => dryRepaired.includes(e)),
      `becomesUnknown=[${dryUnknown.join(' ') || '(空)'}] · repaired=[${dryRepaired.join(' ') || '(空)'}]`);
    // 口径必须**双向**一致：audit 说「要手动」的，repair 绝不能自动修；反过来
    // repair 判定为「要手动」的，audit 也必须同样判定 —— 只查单向会漏掉
    // 「audit 少报 / repair 多报」这一类漂移。空集对空集也算一致。
    check('pre.2 repair.needsManual 与 audit.needsManual 口径一致（两端必须完全相同，且 audit 说要手动的 repair 绝不自动修）',
      JSON.stringify([...auditManual].sort()) === JSON.stringify([...dryManual].sort()) &&
        !auditManual.some((e) => dryRepaired.includes(e)),
      `audit.needsManual=[${auditManual.join(' ') || '(空)'}] · repair.needsManual=[${dryManual.join(' ') || '(空)'}] · repair.repaired=[${dryRepaired.join(' ') || '(空)'}]`);
    check('pre.2 repair.becomesUnknown 与 audit.becomesUnknown 口径一致（两端必须完全相同）',
      JSON.stringify([...dryUnknown].sort()) === JSON.stringify([...auditUnknown].sort()),
      `audit=[${auditUnknown.join(' ') || '(空)'}] · repair=[${dryUnknown.join(' ') || '(空)'}]`);
    const s2 = await snap('pre-2');
    check('pre.2 dryRun 之后注册表零变化', sameRegistry(s0, s2), diffFields(s0, s2).join(' | ') || '逐字段相同');
    const cmp2 = await guardCompare('pre-0', 'pre-2', false);
    check('pre.2 guard --compare（严格白名单）退出码 0', cmp2.code === 0, cmp2.stdout.split('\n').filter((l) => l.includes('结论') || l.includes('差异')).join(' / '));

    /* ---- 3. 白名单负向：.exe / .foo ---- */
    const bad = await ipc(win, 'assocApply', { exts: ['.exe', '.foo'], on: true });
    check('pre.3 assocApply(.exe/.foo) 被白名单丢弃',
      bad.ok === false && bad.code === 'ENOTALLOWED' && (bad.dropped || []).includes('.exe') && (bad.dropped || []).includes('.foo'),
      JSON.stringify({ ok: bad.ok, code: bad.code, dropped: bad.dropped }));
    const s3 = await snap('pre-3');
    check('pre.3 白名单丢弃后注册表零变化', sameRegistry(s0, s3), diffFields(s0, s3).join(' | ') || '逐字段相同');

    /* ---- 4. .ts（下发 on:true）：openwith-only 永不可设为默认 ---- */
    const ts = await ipc(win, 'assocApply', { exts: ['.ts'], on: true });
    check('pre.4 assocApply(.ts, on:true) 被白名单丢弃（不是 skipped）',
      ts.ok === false && ts.code === 'ENOTALLOWED' && (ts.dropped || []).includes('.ts') && !(ts.skipped || []).includes('.ts'),
      JSON.stringify({ ok: ts.ok, code: ts.code, dropped: ts.dropped, skipped: ts.skipped }));
    const s4 = await snap('pre-4');
    // 只断言「零改动」，不断言 .ts 当前**有没有** UserChoice —— 后者是机器状态。
    check('pre.4 .ts 的 UserChoice / UserChoiceLatest 零改动（无论本机原本有没有）',
      s4.exts['.ts'].userChoiceProgId === s0.exts['.ts'].userChoiceProgId &&
        s4.exts['.ts'].userChoiceExists === s0.exts['.ts'].userChoiceExists &&
        s4.exts['.ts'].userChoiceLatestExists === s0.exts['.ts'].userChoiceLatestExists,
      `uc=${JSON.stringify(s4.exts['.ts'].userChoiceProgId)} exists=${s4.exts['.ts'].userChoiceExists} ucl=${s4.exts['.ts'].userChoiceLatestExists}`);
    check('pre.4 之后注册表零变化', sameRegistry(s0, s4), diffFields(s0, s4).join(' | ') || '逐字段相同');

    /* ---- 5. 混合清单：.exe/.foo + 一个合法类型 ----
     * 开发模式下 qp:assoc-apply 在跑 PowerShell 之前就被 EDEV 挡住（main.cjs:1696），
     * 所以这里能断言的是「一个键都没写」；`.exe`/`.foo` 的白名单丢弃由 pre.3 覆盖。
     * EDEV 早退分支现在与 ENOTALLOWED 一致，**必须**回传 `dropped`
     * （UI 靠它提示「N 个不在可设置范围」，丢了会静默消失）。 */
    const mixed = await ipc(win, 'assocApply', { exts: ['.exe', '.foo', '.md'], on: true });
    check('pre.5 混合清单在开发模式被 EDEV 拦下（未进入任何写入）',
      mixed.ok === false && mixed.code === 'EDEV',
      JSON.stringify({ ok: mixed.ok, code: mixed.code, dropped: mixed.dropped }));
    check('pre.5 EDEV 早退分支回传了 dropped（与 ENOTALLOWED 口径一致）',
      Array.isArray(mixed.dropped) && mixed.dropped.includes('.exe') && mixed.dropped.includes('.foo'),
      JSON.stringify({ dropped: mixed.dropped, droppedMissing: mixed.dropped === undefined }));
    const s5 = await snap('pre-5');
    check('pre.5 之后注册表零变化', sameRegistry(s0, s5), diffFields(s0, s5).join(' | ') || '逐字段相同');

    /* ---- 6. 应用内对话框：取消路径 ----
     * 应用会按 audit 结果弹**两种**框之一，两种都必须验：
     *   A) 没有发现被接管的类型 → 「没有发现」信息框，且必须与 audit 结果一致；
     *   B) 有发现 → 确认框，「将被修复」清单必须等于 dryRun.repaired（不 over-promise）。
     * 分支条件取自**应用自己的行为**，随后与 audit 结果交叉校验 —— 两个分支都在
     * 断言真实不变量，不是「跳过」。 */
    await win.evaluate(() => window.quillpad.run('file.associations'));
    await win.waitForSelector('[data-assoc-repair]', { timeout: 20000 });
    const repairBtnText = await win.locator('[data-assoc-repair]').innerText();
    check('pre.6 对话框里有「检查并修复被旧版本接管的类型…」入口', /检查并修复/.test(repairBtnText), repairBtnText);
    await win.click('[data-assoc-repair]');
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length >= 2, null, { timeout: 30000 });
    const modalInfo = await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      const m = b[b.length - 1];
      return {
        text: m.innerText,
        // 「将被修复：」那一段的 <code>（dialogs.js 里是同一段 <p> 里的 <code>）。
        willRepair: [...m.querySelectorAll('.modal__body > p')]
          .filter((p) => p.textContent.includes('将被修复'))
          .map((p) => (p.querySelector('code') ? p.querySelector('code').textContent.trim() : ''))[0] || '',
        actionCount: m.querySelectorAll('[data-action-index]').length,
        focus: document.activeElement && document.activeElement.textContent,
      };
    });
    const nothingFound = /没有发现被旧版本接管的类型/.test(modalInfo.text);
    check('pre.6 弹出的是「没有发现」还是确认框，与 audit 结果一致（两个分支都验）',
      nothingFound === (hijacked.length === 0 && auditManual.length === 0),
      `弹的是「没有发现」=${nothingFound} · audit.hijacked=${hijacked.length} · audit.needsManual=${auditManual.length}`);
    if (nothingFound) {
      check('pre.6 「没有发现」信息框只有一个「关闭」动作',
        modalInfo.actionCount === 1, `动作数 ${modalInfo.actionCount}`);
    } else {
      check('pre.6 确认框默认焦点在「取消」', /取消/.test(String(modalInfo.focus)), `activeElement=${JSON.stringify(modalInfo.focus)}`);
      // 列表为空时 dialogs.js 渲染占位符 `-`（`willRepair.join(' ') || '-'`）。
      const shownRaw = modalInfo.willRepair.trim();
      const shown = shownRaw === '-' ? [] : shownRaw.split(/\s+/).filter(Boolean).sort();
      check('pre.6 确认框「将被修复」清单 = dryRun.repaired（不 over-promise，与机器状态无关）',
        JSON.stringify(shown) === JSON.stringify([...dryRepaired].sort()),
        `框内=[${shownRaw || '(缺)'}] · dryRun.repaired=[${dryRepaired.join(' ') || '(空)'}]`);
    }
    // 点第一个动作（「取消」/「关闭」）：绝不能出现「修复结果」框
    await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      b[b.length - 1].querySelector('[data-action-index="0"]').click();
    });
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length === 1, null, { timeout: 20000 });
    const afterCancel = await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      return b[b.length - 1].innerText;
    });
    check('pre.6 取消后没有出现「修复结果」框', !/修复结果/.test(afterCancel), afterCancel.replace(/\s+/g, ' ').slice(0, 160));
    const s6 = await snap('pre-6');
    check('pre.6 取消路径之后注册表零变化', sameRegistry(s0, s6), diffFields(s0, s6).join(' | ') || '逐字段相同');

    /* ---- 7. 关闭对话框（取消），确认没有残留 ---- */
    await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      if (b.length) b[b.length - 1].querySelector('[data-action-index="0"]').click();
    });
  } finally {
    await shutdown(app);
  }
  const s7 = await snap('pre-7');
  check('pre.7 整个 pre 阶段结束后注册表零变化', sameRegistry(s0, s7), diffFields(s0, s7).join(' | ') || '逐字段相同');
}

/** 阶段 fakeuc：需要先手工造出「UserChoice 指向 QuillPad」与「UserChoice 指向别家」。 */
async function phaseFakeUc() {
  const s0 = await snap('fake-0');
  const { app, win } = await launch();
  try {
    const audit = await ipc(win, 'assocAudit');
    const item = (audit.items || []).find((i) => i.ext === '.lua');
    check('fake.1 audit 判定 .lua 的 UserChoice 指向 QuillPad', item && item.userChoice === PROGID, JSON.stringify(item && { userChoice: item.userChoice, hijacked: item.hijacked, needsManual: item.needsManual }));
    check('fake.1 audit.needsManual 含 .lua', (audit.needsManual || []).includes('.lua'), `needsManual = ${(audit.needsManual || []).join(' ')}`);

    const dry = await ipc(win, 'assocRepair', { dryRun: true });
    check('fake.2 repair 把 .lua 放进 needsManual', (dry.needsManual || []).includes('.lua'), `needsManual = ${(dry.needsManual || []).join(' ')}`);
    check('fake.2 repair 绝不把 .lua 放进 repaired', !(dry.repaired || []).includes('.lua'), `repaired = ${(dry.repaired || []).join(' ')}`);
    const s1 = await snap('fake-1');
    check('fake.2 dryRun 之后注册表零变化', sameRegistry(s0, s1), diffFields(s0, s1).join(' | ') || '逐字段相同');

    /* ---- 「去设置」链接不得翻转勾选框 ---- */
    await win.evaluate(() => {
      // contextBridge 暴露的 quillpadDesktop 是冻结对象，无法桩掉 openDefaultApps；
      // 这里只负责把对话框打开，链接点击后的默认行为由真实处理函数决定。
      window.quillpad.run('file.associations');
    });
    await win.waitForSelector('[data-assoc-repair]', { timeout: 20000 });
    await win.waitForFunction(
      () => {
        const box = document.querySelector('[data-group="config"]');
        const cell = box && box.closest('label') && box.closest('label').querySelector('.qp-assoc__state');
        return cell && cell.dataset.assocState === 'protected' && cell.querySelector('[data-goto-settings]');
      },
      null,
      { timeout: 30000 },
    );
    // 修复前：`data-state` 既是 CSS 状态值、又是 fillChecked() 的分组查找键
    // （dialogs.js:751 / 768 / 776）。第一次 fillChecked() 之后查找键就被覆盖成
    // 状态值，后续 refresh() 再也找不到这个单元格。现在状态值改到 `data-assoc-state`。
    const lookupAfterFill = await win.evaluate(() => !!document.querySelector('[data-state="config"]'));
    check('fake.3 refresh() 之后状态单元格仍能按分组 id 找到（data-state 未被状态值覆盖）',
      lookupAfterFill === true,
      `document.querySelector('[data-state="config"]') = ${lookupAfterFill}`);
    const before = await win.evaluate(() => {
      const box = document.querySelector('[data-group="config"]');
      const cell = box.closest('label').querySelector('.qp-assoc__state');
      return { checked: box.checked, indeterminate: box.indeterminate, state: cell.dataset.assocState, text: cell.innerText };
    });
    check('fake.3 config 组因 .rst 的非我方 UserChoice 显示「受 Windows 保护」', before.state === 'protected', before.text.replace(/\s+/g, ' '));
    const hrefBefore = await win.evaluate(() => window.location.href);
    await win.click('.qp-assoc__state [data-goto-settings]');
    await win.waitForTimeout(400);
    const after = await win.evaluate(() => {
      const box = document.querySelector('[data-group="config"]');
      return { checked: box.checked, indeterminate: box.indeterminate, href: window.location.href };
    });
    check('fake.3 点「去设置」后勾选框状态未翻转',
      after.checked === before.checked && after.indeterminate === before.indeterminate,
      `checked ${before.checked}->${after.checked} · indeterminate ${before.indeterminate}->${after.indeterminate}`);
    // 链接是 <a href="#">，且在 <label> 里：没有 preventDefault 的话既会跳 hash 又会激活 label。
    // 注意 contextBridge 暴露的对象是冻结的，无法桩掉 openDefaultApps，所以这里用
    // 「默认行为被拦下」作为「处理函数真的跑了」的证据（副作用：会真的打开一次系统设置）。
    check('fake.3 「去设置」的默认行为被拦下（href 未变成 …#，说明处理函数真的跑了）',
      after.href === hrefBefore && !after.href.endsWith('#'),
      `href ${hrefBefore} -> ${after.href}`);
    const s2 = await snap('fake-2');
    check('fake.3 点链接之后注册表零变化', sameRegistry(s0, s2), diffFields(s0, s2).join(' | ') || '逐字段相同');

    /* ---- 确认框里必须列出「无法自动修复」的 .lua，然后取消 ---- */
    await win.click('[data-assoc-repair]');
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length >= 2, null, { timeout: 30000 });
    const confirmText = await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      return b[b.length - 1].innerText;
    });
    check('fake.4 确认框把 .lua 列为「无法自动修复」', /无法自动修复/.test(confirmText) && /\.lua/.test(confirmText), confirmText.replace(/\s+/g, ' ').slice(0, 400));
    await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      b[b.length - 1].querySelector('[data-action-index="0"]').click();
    });
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length === 1, null, { timeout: 20000 });
    const s3 = await snap('fake-3');
    check('fake.4 取消之后注册表零变化', sameRegistry(s0, s3), diffFields(s0, s3).join(' | ') || '逐字段相同');
  } finally {
    await shutdown(app);
  }
  const s4 = await snap('fake-4');
  check('fake.5 整个 fakeuc 阶段结束后注册表零变化', sameRegistry(s0, s4), diffFields(s0, s4).join(' | ') || '逐字段相同');
}

/** 阶段 repair：用户授权的真修复 + 逐字段断言。 */
async function phaseRepair() {
  const s0 = await snap('repair-0');
  const { app, win } = await launch();
  let repaired = [];
  let skipped = [];
  let needsManual = [];
  try {
    const audit = await ipc(win, 'assocAudit');
    check('repair.1 修复前 audit.hijacked 含 .cmd/.bat/.js/.sh',
      ['.cmd', '.bat', '.js', '.sh'].every((e) => (audit.hijacked || []).includes(e)),
      `hijacked(${(audit.hijacked || []).length})`);

    const res = await ipc(win, 'assocRepair', { dryRun: false });
    check('repair.2 真修复返回 ok', res.ok === true, JSON.stringify({ ok: res.ok, code: res.code, error: res.error }));
    repaired = res.repaired || [];
    skipped = res.skipped || [];
    needsManual = res.needsManual || [];
    check('repair.2 repaired 含 .cmd/.bat/.js/.sh',
      ['.cmd', '.bat', '.js', '.sh'].every((e) => repaired.includes(e)),
      `repaired(${repaired.length}) = ${repaired.join(' ')}`);
    check('repair.2 .ts 被 skipped（非我方 UserChoice）', skipped.includes('.ts'), `skipped = ${skipped.join(' ')}`);

    const audit2 = await ipc(win, 'assocAudit');
    const stillHijacked = (audit2.hijacked || []).filter((e) => e !== '.ts');
    check('repair.3 修复后 audit.hijacked 只剩 .ts（被 UserChoice 保护）',
      stillHijacked.length === 0, `hijacked = ${(audit2.hijacked || []).join(' ') || '(无)'}`);
  } finally {
    await shutdown(app);
  }

  const s1 = await snap('repair-1');
  fs.copyFileSync(snaps.get('repair-0'), path.join(os.tmpdir(), 'qp-assoc-repair-before.json'));
  fs.copyFileSync(snaps.get('repair-1'), path.join(os.tmpdir(), 'qp-assoc-repair-after.json'));

  /* ---- 逐字段断言 ---- */
  for (const [ext, native] of Object.entries(NATIVE)) {
    const r = s1.exts[ext];
    check(`repair.4 ${ext} HKCU 不再有默认值`, r.hkcuDefExists === false, `hkcuDefExists=${r.hkcuDefExists} hkcuDef=${JSON.stringify(r.hkcuDef)}`);
    check(`repair.4 ${ext} HKCR 生效默认值 == ${native}`, r.hkcrDef === native, `hkcrDef=${JSON.stringify(r.hkcrDef)}`);
  }
  const cmdfile = s1.progids.cmdfile.hkcr;
  check('repair.5 cmdfile\\shell\\open\\command 仍含 "%1"', /"%1"/.test(cmdfile.openCommand), cmdfile.openCommand);
  check('repair.5 cmdfile\\shell\\runas 键存在', cmdfile.runasExists === true, `runasExists=${cmdfile.runasExists} runasCommand=${cmdfile.runasCommand}`);
  check('repair.5 batfile\\shell\\runas 键存在', s1.progids.batfile.hkcr.runasExists === true, `runasExists=${s1.progids.batfile.hkcr.runasExists}`);
  for (const ext of ['.cmd', '.bat', '.js', '.sh']) {
    const a = s0.exts[ext];
    const b = s1.exts[ext];
    check(`repair.6 ${ext} UserChoice / UserChoiceLatest 零改动`,
      a.userChoiceProgId === b.userChoiceProgId && a.userChoiceExists === b.userChoiceExists && a.userChoiceLatestExists === b.userChoiceLatestExists,
      `uc ${JSON.stringify(a.userChoiceProgId)}->${JSON.stringify(b.userChoiceProgId)} · ucExists ${a.userChoiceExists}->${b.userChoiceExists} · ucl ${a.userChoiceLatestExists}->${b.userChoiceLatestExists}`);
  }
  const defaultableChanged = Object.values(s1.exts)
    .filter((r) => r.kind === 'defaultable')
    .filter((r) => s0.exts[r.ext].hkcuDef !== r.hkcuDef || s0.exts[r.ext].hkcuDefExists !== r.hkcuDefExists)
    .map((r) => r.ext);
  check('repair.7 32 个 defaultable 一个都没动', defaultableChanged.length === 0, defaultableChanged.join(' ') || '全部未变');
  const owpChanged = Object.values(s1.exts).filter((r) => s0.exts[r.ext].openWithProgidsHasQp !== r.openWithProgidsHasQp).map((r) => r.ext);
  check('repair.8 OpenWithProgids 零改动（修复不碰「打开方式」候选）', owpChanged.length === 0, owpChanged.join(' ') || '全部未变');

  /* ---- 守卫判定 ---- */
  const strict = await guardCompare('repair-0', 'repair-1', false);
  const relaxed = await guardCompare('repair-0', 'repair-1', true);
  check('repair.9 guard --compare 严格模式必须 FAIL（.cmd 的 HKCU 默认值确实被删了）', strict.code === 1, strict.stdout.split('\n').filter((l) => l.includes('结论') || l.includes('差异')).join(' / '));
  check('repair.9 guard --compare --allow-repair 必须 PASS', relaxed.code === 0, relaxed.stdout.split('\n').filter((l) => l.includes('结论') || l.includes('差异')).join(' / '));
  fs.writeFileSync(path.join(os.tmpdir(), 'qp-assoc-repair-diff.txt'), `${relaxed.stdout}\n\n===== 严格模式 =====\n${strict.stdout}`, 'utf8');
}

/* ------------------------------------------------------------------ unknown 阶段 */

/**
 * 本阶段验证的三个样本类型。
 *
 * 硬性边界：**只允许**是「HKLM 无原生默认值」的那 9 个里的一部分 —— 它们修复后的
 * 状态就是「没有默认值」，与当前状态相同，所以整个测试**净变化为零**。
 * 绝不能碰 `.cmd` / `.bat` / `.js` / `.sh`（已恢复原生，是上一轮的核心成果）。
 */
const UNKNOWN_SAMPLES = ['.py', '.ps1', '.lua'];

/** 允许在收尾对比里出现的差异字段（QuillPad 私有子树）。 */
const UNKNOWN_TAIL_FIELDS = new Set(['backupExists', 'backupRepairedAt', 'backupBackedUp']);

/**
 * 解析 `diffFields()` 的一行：`.py.hkcuDef: "" -> "QuillPad.TextFile"` /
 * `progid:cmdfile.hkcr.verbs: …` / `.py: 缺失`。
 * @param {string} line
 * @return {{scope: string, field: string}}
 */
function parseDiffLine(line) {
  if (line.startsWith('progid:')) return { scope: 'progid', field: '' };
  const m = /^(\.[a-z0-9]+)\.([A-Za-z]+):/.exec(line);
  if (m) return { scope: m[1], field: m[2] };
  return { scope: '?', field: '?' };
}

/**
 * 阶段 unknown：受控复现并验证 `becomesUnknown`。
 *
 * 前置（调用方手工完成）：给 {@link UNKNOWN_SAMPLES} 的
 * `HKCU\Software\Classes\.ext` 写入默认值 `QuillPad.TextFile`（只写 HKCU）。
 * `--baseline` 指向造样本**之前**的 `assoc-guard --dump` 快照。
 *
 * @param {string} baselinePath
 */
async function phaseUnknown(baselinePath) {
  if (!baselinePath || !fs.existsSync(baselinePath)) {
    throw new Error('--phase unknown 需要 --baseline <造样本之前的快照.json>');
  }
  const baseline = JSON.parse(fs.readFileSync(path.resolve(baselinePath), 'utf8'));
  const samples = UNKNOWN_SAMPLES;
  const expectedHijacked = [...samples, '.ts'].sort();

  /* ---- 0. 样本状态与基线的差异必须只在预期的 3 个类型、预期字段上 ---- */
  const s0 = await snap('unk-0');
  const sampleDiffs = diffFields(baseline, s0);
  // hkcuDef* / hkcrDef* 是造样本本身带来的；backup* 是 QuillPad 私有子树，
  // 会因为**上一轮**真修复写过 RepairedAt 时间戳而与基线不同 —— 两者都合法。
  const allowedSampleFields = new Set([
    'hkcuDef', 'hkcuDefExists', 'hkcrDef', 'hkcrDefExists',
    'backupExists', 'backupRepairedAt', 'backupBackedUp',
  ]);
  const strayDiffs = sampleDiffs.filter((d) => {
    const { scope, field } = parseDiffLine(d);
    return !samples.includes(scope) || !allowedSampleFields.has(field);
  });
  const sampleCoreDiffs = sampleDiffs.filter((d) => {
    const { scope, field } = parseDiffLine(d);
    return samples.includes(scope) && (field === 'hkcuDef' || field === 'hkcuDefExists');
  });
  check('unk.0 造样本只动了 3 个类型（HKCU 默认值 + 派生的 HKCR 视图 / QuillPad 私有 backup 字段）',
    strayDiffs.length === 0 && sampleCoreDiffs.length === samples.length * 2,
    `差异 ${sampleDiffs.length} 条 · 越界 ${strayDiffs.length} 条 · 核心(hkcuDef*) ${sampleCoreDiffs.length} 条`);
  check('unk.0 样本确实处于「被接管」状态',
    samples.every((e) => s0.exts[e].hkcuDef === PROGID && s0.exts[e].hkcuDefExists === true),
    samples.map((e) => `${e}=${s0.exts[e].hkcuDef}`).join(' '));
  check('unk.0 样本的 HKLM 确实没有原生默认值（becomesUnknown 的前提）',
    samples.every((e) => s0.exts[e].hklmDefExists === false),
    samples.map((e) => `${e}:hklmDefExists=${s0.exts[e].hklmDefExists}`).join(' '));
  check('unk.0 样本没有 UserChoice（否则会落到 needsManual）',
    samples.every((e) => s0.exts[e].userChoiceExists === false && s0.exts[e].userChoiceProgId === ''),
    samples.map((e) => `${e}:uc=${JSON.stringify(s0.exts[e].userChoiceProgId)}`).join(' '));

  const { app, win } = await launch();
  let auditUnknown = [];
  let dryUnknown = [];
  let realUnknown = [];
  try {
    /* ---- 3. qp:assoc-audit ---- */
    const audit = await ipc(win, 'assocAudit');
    check('unk.3 audit 返回 ok', audit.ok === true, JSON.stringify({ ok: audit.ok, code: audit.code, error: audit.error }));
    const hijacked = [...(audit.hijacked || [])].sort();
    auditUnknown = [...(audit.becomesUnknown || [])].sort();
    const auditManual = audit.needsManual || [];
    check('unk.3 audit.hijacked 恰好等于 3 个样本 + .ts',
      JSON.stringify(hijacked) === JSON.stringify(expectedHijacked),
      `hijacked=[${hijacked.join(' ')}] · 期望=[${expectedHijacked.join(' ')}]`);
    check('unk.3 audit.becomesUnknown 恰好等于 3 个样本（本轮核心断言）',
      JSON.stringify(auditUnknown) === JSON.stringify([...samples].sort()),
      `becomesUnknown=[${auditUnknown.join(' ') || '(空)'}] · 期望=[${[...samples].sort().join(' ')}]`);
    check('unk.3 audit.needsManual 仍为空（样本没有 UserChoice）',
      auditManual.length === 0, `needsManual=[${auditManual.join(' ') || '(空)'}]`);
    const itemBy = new Map((audit.items || []).map((i) => [i.ext, i]));
    check('unk.3 样本逐项 becomesUnknown=true 且 hijacked=true',
      samples.every((e) => itemBy.get(e) && itemBy.get(e).becomesUnknown === true && itemBy.get(e).hijacked === true),
      samples.map((e) => `${e}:hijacked=${itemBy.get(e)?.hijacked} becomesUnknown=${itemBy.get(e)?.becomesUnknown}`).join(' '));
    check('unk.3 .ts 不在 becomesUnknown 里（有非我方 UserChoice）',
      !auditUnknown.includes('.ts'), `becomesUnknown=[${auditUnknown.join(' ')}]`);
    const s1 = await snap('unk-1');
    check('unk.3 audit 之后注册表零变化', sameRegistry(s0, s1), diffFields(s0, s1).join(' | ') || '逐字段相同');

    /* ---- 4. qp:assoc-repair dryRun ---- */
    const dry = await ipc(win, 'assocRepair', { dryRun: true });
    dryUnknown = [...(dry.becomesUnknown || [])].sort();
    check('unk.4 dryRun 返回 ok', dry.ok === true && dry.dryRun === true, JSON.stringify({ ok: dry.ok, dryRun: dry.dryRun, code: dry.code }));
    check('unk.4 dryRun.becomesUnknown 与 audit 完全相同',
      JSON.stringify(dryUnknown) === JSON.stringify(auditUnknown),
      `audit=[${auditUnknown.join(' ')}] · repair=[${dryUnknown.join(' ') || '(空)'}]`);
    check('unk.4 dryRun.repaired 含 3 个样本',
      samples.every((e) => (dry.repaired || []).includes(e)),
      `repaired=[${(dry.repaired || []).join(' ')}]`);
    check('unk.4 dryRun.skipped 含 .ts', (dry.skipped || []).includes('.ts'), `skipped=[${(dry.skipped || []).join(' ')}]`);
    check('unk.4 dryRun.needsManual 为空', (dry.needsManual || []).length === 0, `needsManual=[${(dry.needsManual || []).join(' ') || '(空)'}]`);
    const s2 = await snap('unk-2');
    check('unk.4 dryRun 之后注册表零变化', sameRegistry(s0, s2), diffFields(s0, s2).join(' | ') || '逐字段相同');
    const cmp2 = await guardCompare('unk-0', 'unk-2', false);
    check('unk.4 guard --compare（严格白名单）差异 0 条', cmp2.code === 0, cmp2.stdout.split('\n').filter((l) => l.includes('结论') || l.includes('差异')).join(' / '));

    /* ---- 4b. B2 UI：确认框必须用 dryRun 预览渲染四分组，不得 over-promise ---- */
    await win.evaluate(() => window.quillpad.run('file.associations'));
    await win.waitForSelector('[data-assoc-repair]', { timeout: 20000 });
    await win.click('[data-assoc-repair]');
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length >= 2, null, { timeout: 30000 });
    const focusLabel = await win.evaluate(() => document.activeElement && document.activeElement.textContent);
    check('unk.4b 确认框默认焦点仍在「取消」', /取消/.test(String(focusLabel)), `activeElement=${JSON.stringify(focusLabel)}`);
    const modal = await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      const m = b[b.length - 1];
      return {
        // 每个 <p> 带上它自己的 <code>（确认框里「修复后将没有默认程序」的清单
        // 在**下一个** <p> 里，不在标题那一段）。
        ps: [...m.querySelectorAll('.modal__body > p')].map((p) => ({
          text: p.textContent.replace(/\s+/g, ' ').trim(),
          code: p.querySelector('code') ? p.querySelector('code').textContent.trim() : '',
        })),
        uls: [...m.querySelectorAll('.modal__body > ul')].map((u) => u.textContent),
        text: m.innerText,
      };
    });
    const idxOf = (needle) => modal.ps.findIndex((p) => p.text.includes(needle));
    const willRepairIdx = idxOf('将被修复');
    const unknownIdx = idxOf('修复后将没有默认程序');
    const willRepairLine = willRepairIdx >= 0 ? modal.ps[willRepairIdx].text : '';
    // 清单在标题的下一个 <p> 里（dialogs.js:999）
    const unknownList = unknownIdx >= 0 && modal.ps[unknownIdx + 1] ? modal.ps[unknownIdx + 1].code : '';
    const skipHeading = modal.ps.some((p) => p.text.includes('不会改动'));
    const manualHeading = modal.ps.some((p) => p.text.includes('无法自动修复'));
    check('unk.4b 确认框「将被修复」= dryRun.repaired（3 个样本，不含 .ts —— 不再 over-promise）',
      willRepairIdx >= 0 &&
        JSON.stringify(willRepairLine.replace('将被修复：', '').trim().split(/\s+/).filter(Boolean).sort()) ===
          JSON.stringify([...(dry.repaired || [])].sort()) &&
        !willRepairLine.includes('.ts'),
      `「${willRepairLine}」· dryRun.repaired=[${(dry.repaired || []).join(' ')}]`);
    check('unk.4b 确认框渲染「修复后将没有默认程序」分组且清单 = dryRun.becomesUnknown',
      unknownIdx >= 0 &&
        JSON.stringify(unknownList.split(/\s+/).filter(Boolean).sort()) === JSON.stringify(dryUnknown),
      `标题=「${unknownIdx >= 0 ? modal.ps[unknownIdx].text : '(缺)'}」· 清单=[${unknownList || '(缺)'}] · dryRun.becomesUnknown=[${dryUnknown.join(' ')}]`);
    check('unk.4b 确认框渲染「不会改动」分组且含 .ts',
      skipHeading && modal.uls.some((t) => t.includes('.ts')),
      `heading=${skipHeading} · ul=${JSON.stringify(modal.uls.map((t) => t.slice(0, 120)))}`);
    check('unk.4b needsManual 为空时确认框不渲染「无法自动修复」分组',
      manualHeading === false, `heading=${manualHeading}`);
    // 取消
    await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      b[b.length - 1].querySelector('[data-action-index="0"]').click();
    });
    await win.waitForFunction(() => document.querySelectorAll('.modal-backdrop').length === 1, null, { timeout: 20000 });
    const s3 = await snap('unk-3');
    check('unk.4b 取消路径之后注册表零变化', sameRegistry(s0, s3), diffFields(s0, s3).join(' | ') || '逐字段相同');
    await win.evaluate(() => {
      const b = document.querySelectorAll('.modal-backdrop');
      if (b.length) b[b.length - 1].querySelector('[data-action-index="0"]').click();
    });

    /* ---- 5. 真修复 ---- */
    const res = await ipc(win, 'assocRepair', { dryRun: false });
    realUnknown = [...(res.becomesUnknown || [])].sort();
    check('unk.5 真修复返回 ok', res.ok === true, JSON.stringify({ ok: res.ok, code: res.code, error: res.error }));
    check('unk.5 repaired 含 3 个样本',
      samples.every((e) => (res.repaired || []).includes(e)), `repaired=[${(res.repaired || []).join(' ')}]`);
    check('unk.5 becomesUnknown 与 audit / dryRun 三处一致',
      JSON.stringify(realUnknown) === JSON.stringify(auditUnknown) && JSON.stringify(realUnknown) === JSON.stringify(dryUnknown),
      `audit=[${auditUnknown.join(' ')}] · dryRun=[${dryUnknown.join(' ')}] · real=[${realUnknown.join(' ')}]`);
  } finally {
    await shutdown(app);
  }

  /* ---- 6. 修复后状态 + 收尾对比 ---- */
  const s4 = await snap('unk-4');
  for (const e of samples) {
    const r = s4.exts[e];
    check(`unk.6 ${e} 修复后 HKCR 没有默认值（回到原生）`,
      r.hkcuDefExists === false && r.hkcrDefExists === false && r.hkcrDef === '',
      `hkcuDefExists=${r.hkcuDefExists} hkcrDefExists=${r.hkcrDefExists} hkcrDef=${JSON.stringify(r.hkcrDef)}`);
    const b = baseline.exts[e];
    check(`unk.6 ${e} UserChoice / UserChoiceLatest / HKLM 零改动`,
      b.userChoiceProgId === r.userChoiceProgId && b.userChoiceExists === r.userChoiceExists &&
        b.userChoiceLatestExists === r.userChoiceLatestExists &&
        b.hklmDef === r.hklmDef && b.hklmDefExists === r.hklmDefExists,
      `uc ${JSON.stringify(b.userChoiceProgId)}->${JSON.stringify(r.userChoiceProgId)} · ucl ${b.userChoiceLatestExists}->${r.userChoiceLatestExists} · hklmDefExists ${b.hklmDefExists}->${r.hklmDefExists}`);
  }
  const tailDiffs = diffFields(baseline, s4);
  const strayTail = tailDiffs.filter((d) => {
    const { scope, field } = parseDiffLine(d);
    return !samples.includes(scope) || !UNKNOWN_TAIL_FIELDS.has(field);
  });
  check('unk.6 收尾：机器回到造样本之前的基线（差异仅限 QuillPad 私有 backup 字段）',
    strayTail.length === 0,
    `差异 ${tailDiffs.length} 条 · 越界 ${strayTail.length} 条 · ${tailDiffs.join(' | ') || '(零差异)'}`);
  const cmpTail = await guardCompare('unk-0', 'unk-4', true);
  check('unk.6 guard --compare --allow-repair（样本态 → 修复后）必须 PASS', cmpTail.code === 0,
    cmpTail.stdout.split('\n').filter((l) => l.includes('结论') || l.includes('差异')).join(' / '));
}

/* ------------------------------------------------------------------ main */

const PHASES = {
  pre: () => phasePre(),
  fakeuc: () => phaseFakeUc(),
  repair: () => phaseRepair(),
  unknown: () => {
    const i = process.argv.indexOf('--baseline');
    return phaseUnknown(i >= 0 ? process.argv[i + 1] : '');
  },
};

async function main() {
  const i = process.argv.indexOf('--phase');
  const phase = i >= 0 ? process.argv[i + 1] : '';
  if (!PHASES[phase]) {
    process.stderr.write(`用法：node scripts/assoc-e2e.mjs --phase <${Object.keys(PHASES).join('|')}>\n`);
    process.exit(2);
  }
  process.stdout.write(`=== assoc-e2e · phase=${phase} · tmp=${TMP} ===\n`);
  await PHASES[phase]();
  const failed = results.filter((r) => !r.ok);
  process.stdout.write(`\n共 ${results.length} 项，通过 ${results.length - failed.length}，失败 ${failed.length}\n`);
  fs.writeFileSync(path.join(TMP, `report-${phase}.json`), JSON.stringify({ phase, tmp: TMP, results }, null, 2), 'utf8');
  process.stdout.write(`报告：${path.join(TMP, `report-${phase}.json`)}\n`);
  return failed.length ? 1 : 0;
}

main()
  .then((code) => process.exit(code))
  .catch((err) => {
    process.stderr.write(`[assoc-e2e] ${err && err.stack ? err.stack : err}\n`);
    process.exit(2);
  });
