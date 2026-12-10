/**
 * QuillPad · 文件关联分组（**唯一出处**）
 *
 * 「哪些扩展名算一类、哪些允许被设为默认」的定义只在这里和 `build/traces.nsh`
 * 各写一份 —— NSIS 与前端没法共享代码，改一处必须同步另一处。
 *
 * 同步点现在有**四处**（改动任何一处都必须同时核对其余三处）：
 *
 *   src/core/associations.js : assocGroups() 的 defaultable / openWithOnly 数组
 *   build/traces.nsh         : QP_EXTS_MARKDOWN / _PLAIN / _CODE / _CONFIG
 *                              + QP_EXTS_OPENWITH_ONLY + QP_EACH_DEFAULTABLE
 *   desktop/main.cjs         : ASSOC_DEFAULTABLE / ASSOC_OPENWITH_ONLY 常量
 *                              （CJS 无法 import 本 ESM 模块，只能硬编码一份副本，
 *                              由 scripts/uninstall-check.mjs 的 S8 逐元素比对）
 *                              与 ASSOC_PROGID 常量
 *   build/installer.nsh      : QP_ASSOC_DEFAULT 只允许经 QP_EACH_DEFAULTABLE 展开
 *                              （**文案里禁止硬编码扩展名数量**，数量会漂移）
 *
 * 两侧都要求：分组顺序一致、每组的扩展名集合一致。安装器的「文件关联」页与应用内
 * 「文件关联…」对话框展示的是同一批类型，对不上会让用户勾了一组却只生效一半。
 *
 * ------------------------------------------------------------------ 不变量
 *
 *   defaultable 并集  = 32 个（允许被设为默认打开方式）
 *   openWithOnly 并集 = 18 个（只进「打开方式」列表，**永不接管默认关联**）
 *   两者交集          = 空
 *   并集              = 50 个（与历史版本一致，即 assocAllExts() 的返回值）
 *
 * 为什么要有 openWithOnly：把 `HKCU\Software\Classes\.ext` 的默认值写成我们的
 * ProgID 会**遮蔽** HKLM 的原生关联（HKEY_CLASSES_ROOT 是两者的合并视图，HKCU
 * 覆盖 HKLM），而 `.bat` / `.cmd` / `.js` / `.sh` 这类扩展名的原生关联本身就是
 * 「双击即执行」。接管它们 = 脚本再也跑不起来。`.ts` 还会和 MPEG-TS 视频撞名。
 * 背景与实测证据见 `build/installer.nsh` 里 QP_ASSOC_DEFAULT 的注释。
 *
 * `scripts/uninstall-check.mjs` 的 S1–S6 静态校验这些不变量，且危险名单是
 * **硬编码**在测试里的（不从被测文件推导），所以两处一起改错也抓得到。
 */

import { t } from './i18n.js';

/** 与 installer.nsh / traces.nsh 的 QP_PROGID、main.cjs 的 ASSOC_PROGID 一致。 */
export const ASSOC_PROGID = 'QuillPad.TextFile';

/**
 * 文件关联分组。
 *
 * 标签与提示在调用点求值（不是模块级常量）：语言切换后重新打开对话框要跟着变。
 * 每组只给扩展名清单，展示用的「.js、.ts、…」由界面自己从清单截取生成 ——
 * 手写摘要迟早和清单对不上（增删扩展名时最容易漏改）。
 *
 * `defaultable`  —— 用户勾选后**可以**被设为默认打开方式。
 * `openWithOnly` —— 永远只登记进「打开方式」候选列表：不写 `.ext` 的默认值、
 *                   不动 `UserChoice`。即使用户勾了这一组也不会接管它们。
 * `notes`        —— 可选，仅用于界面提示：按扩展名给出「为什么不能接管」的一句话。
 *
 * @return {Array<{id: string, label: string, defaultable: string[],
 *                 openWithOnly: string[], notes: Record<string, string>}>}
 */
export function assocGroups() {
  return [
    {
      id: 'markdown',
      label: t('Markdown 文档', 'Markdown documents'),
      defaultable: ['.md', '.markdown'],
      openWithOnly: [],
      notes: {},
    },
    {
      id: 'plain',
      label: t('纯文本与日志', 'Plain text & logs'),
      defaultable: ['.txt', '.log'],
      openWithOnly: [],
      notes: {},
    },
    {
      id: 'code',
      label: t('代码文件', 'Source code'),
      defaultable: [
        '.jsx', '.tsx', '.css', '.scss', '.less', '.vue',
        '.java', '.c', '.h', '.cpp', '.hpp', '.cs',
        '.go', '.rs', '.sql',
      ],
      openWithOnly: [
        '.js', '.mjs', '.cjs', '.ts', '.html', '.htm',
        '.py', '.php', '.rb', '.lua',
        '.sh', '.bash', '.zsh', '.bat', '.cmd', '.ps1',
      ],
      notes: {
        '.js': t('双击由 WSH 执行脚本', 'Double-click runs the script through WSH'),
        '.ts': t('与 MPEG-TS 视频同名冲突', 'Name clash with MPEG-TS video files'),
        '.html': t('双击用浏览器打开网页', 'Double-click opens the page in a browser'),
        '.htm': t('双击用浏览器打开网页', 'Double-click opens the page in a browser'),
        '.sh': t('双击由 Git Bash 执行脚本', 'Double-click runs the script through Git Bash'),
        '.bat': t('双击是执行脚本', 'Double-click runs the script'),
        '.cmd': t('双击是执行脚本', 'Double-click runs the script'),
      },
    },
    {
      id: 'config',
      label: t('配置与数据', 'Config & data'),
      defaultable: [
        '.json', '.jsonc', '.xml', '.yml', '.yaml', '.toml',
        '.ini', '.cfg', '.conf', '.properties', '.env',
        '.tex', '.rst',
      ],
      openWithOnly: ['.svg', '.csv'],
      notes: {
        '.svg': t('双击用浏览器打开图形', 'Double-click opens the image in a browser'),
        '.csv': t('双击用表格软件打开', 'Double-click opens the sheet in a spreadsheet app'),
      },
    },
  ];
}

/**
 * 全部支持关联的扩展名（四组并集，50 个）。
 *
 * 顺序 = 每组先 defaultable 后 openWithOnly。历史版本是单数组，顺序略有不同；
 * 调用方只依赖集合，不依赖顺序。
 *
 * @return {string[]}
 */
export function assocAllExts() {
  const out = [];
  for (const group of assocGroups()) {
    for (const ext of group.defaultable) if (!out.includes(ext)) out.push(ext);
    for (const ext of group.openWithOnly) if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

/**
 * 允许被设为默认打开方式的扩展名（32 个）。
 *
 * **这是「哪些类型允许被设为默认」的唯一真值**。`desktop/main.cjs` 因为是 CJS
 * 无法 import 本模块，只能硬编码一份副本（`ASSOC_DEFAULTABLE`），
 * `scripts/uninstall-check.mjs` 的 S8 会逐元素比对，两边漂移会直接让断言变红。
 * 列表外的（含全部 openWithOnly）主进程一律拒绝，哪怕前端误传。
 *
 * @return {string[]}
 */
export function assocDefaultableExts() {
  const out = [];
  for (const group of assocGroups()) {
    for (const ext of group.defaultable) if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

/**
 * 永远只进「打开方式」列表的扩展名（18 个）。
 *
 * 这些类型双击有执行 / 渲染语义，接管默认关联会破坏系统行为，**任何路径都
 * 不得把它们写成默认 ProgID**。
 *
 * @return {string[]}
 */
export function assocOpenWithOnlyExts() {
  const out = [];
  for (const group of assocGroups()) {
    for (const ext of group.openWithOnly) if (!out.includes(ext)) out.push(ext);
  }
  return out;
}

/**
 * 判断某个扩展名属于哪一类。
 *
 * 大小写不敏感（Windows 扩展名不区分大小写），且容忍漏写前导点。
 *
 * @param {string} ext 形如 '.js' / 'js' / '.JS'
 * @return {'defaultable' | 'openwith' | 'unknown'}
 */
export function assocExtKind(ext) {
  let key = String(ext || '').trim().toLowerCase();
  if (!key) return 'unknown';
  if (!key.startsWith('.')) key = `.${key}`;
  if (assocDefaultableExts().includes(key)) return 'defaultable';
  if (assocOpenWithOnlyExts().includes(key)) return 'openwith';
  return 'unknown';
}
