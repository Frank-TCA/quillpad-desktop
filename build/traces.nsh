; ---------------------------------------------------------------------------
; QuillPad · 卸载痕迹清单与清理原语
;
; 谁在用它
;   build/installer.nsh     装进系统的官方卸载器（customUnInstall）
;   build/uninstaller.nsi   独立卸载器 QuillPad-Uninstaller-<ver>.exe
;
; 为什么单独抽出来
;   安装端「写了什么」和卸载端「删了什么」必须一一对应。放在两个文件里迟早
;   漂移 —— 1.1.x 时期就漏了 CrashDumps、MuiCache、任务栏固定项和历史版本的
;   安装目录（换过安装位置的那批）。这里只描述「痕迹在哪」，动作由调用方决定。
;
; 硬约束：本文件里不许出现 Call
;   electron-builder 生成的卸载段只允许 Call `un.*` 函数，而共享代码会被编进
;   那个卸载段。用 StrFunc 的 ${StrCase}/${StrLoc}（内部就是 Call）会直接编译
;   失败（"Call must be used with function names starting with un."）。所以：
;     · 字符串比较一律用 LogicLib 的 ${If} $a == "b" —— 底层 StrCmp 本身就不
;       区分大小写，够用；
;     · 子串查找自己用逐字符循环实现（QP_STRSTR）；
;     · 日志直接 DetailPrint + FileWriteUTF16LE，不做函数转发。
;
; 两种模式（$QpMode）
;   "scan"    只统计 + 记日志，不动任何东西。用于卸载前的预览，以及自动化
;             测试里做「能不能发现历史痕迹」的断言。
;   "delete"  真删，删不掉（占用 / 权限）的登记 REBOOTOK 并计入失败数。
; ---------------------------------------------------------------------------

!include "LogicLib.nsh"
!include "x64.nsh"
!include "FileFunc.nsh"

; ------------------------------------------------------------------ 常量
!define QP_UNINST_ROOT "Software\Microsoft\Windows\CurrentVersion\Uninstall"
!define QP_PROGID "QuillPad.TextFile"
!define QP_APP_EXE "QuillPad.exe"
!define QP_UNINST_EXE "Uninstall QuillPad.exe"
!define QP_APP_KEY "Software\QuillPad"

; ------------------------------------------------------------------ 状态
; 只在「真的会用到这些变量」的编译阶段声明。
;   QP_STANDALONE      独立卸载器自己定义了（见 uninstaller.nsi 顶部）
;   BUILD_UNINSTALLER  electron-builder 生成卸载器的那一趟
; 安装器那一趟这两者都没有：此时本文件里的宏一个都不会展开，声明了只会换来
; 「Variable not referenced」警告，而 electron-builder 把警告当错误（编译失败）。
!ifdef QP_STANDALONE
  !define QP_DECLARE_VARS
!endif
!ifdef BUILD_UNINSTALLER
  !define QP_DECLARE_VARS
!endif

!ifdef QP_DECLARE_VARS
  Var QpMode            ; "scan" | "delete"
  Var QpHitDirs         ; 命中目录数
  Var QpHitFiles        ; 命中文件数
  Var QpHitKeys         ; 命中注册表键数
  Var QpHitVals         ; 命中注册表值数
  Var QpFail            ; 删除失败数
  Var QpInstallDirs     ; 从注册表捞到的安装目录，以 "|" 分隔
  Var QpLogHandle       ; 日志文件句柄（仅独立卸载器使用）

  ; 临时变量（统一 Qp 前缀，避免和 NSIS 的 $R0-$R9 抢）
  Var QpA
  Var QpB
  Var QpC
  Var QpD
  Var QpHay             ; QP_STRSTR 的干草堆副本（不破坏调用方变量）
  Var QpNLen            ; QP_STRSTR 的针长
  Var QpS               ; QP_STRSTR 的游标
  Var QpPos             ; QP_STRSTR 的结果："" = 未找到，否则是 0 起的偏移
  Var QpIdx
  Var QpList            ; 用于 QP_LIST_POP 的待切分列表
  Var QpName
  Var QpData
  Var QpCount
!endif

; ------------------------------------------------------------------ 原语
; 记一行日志：详情面板 + 日志文件（没打开日志文件时只打详情面板）。
!macro QP_LOGLINE TEXT
  DetailPrint "${TEXT}"
  ${If} $QpLogHandle != ""
    FileWriteUTF16LE $QpLogHandle "${TEXT}$\r$\n"
  ${EndIf}
!macroend

; 不区分大小写地在 HAY 里找 NEEDLE，结果写进 POS（"" = 没找到）。
; 只用指令与 LogicLib，不产生 Call —— 见文件头「硬约束」。
!macro QP_STRSTR HAY NEEDLE POS
  StrCpy ${POS} ""
  StrCpy $QpHay "${HAY}"
  StrLen $QpNLen "${NEEDLE}"
  ${If} $QpNLen > 0
    StrCpy $QpS 0
    ${Do}
      StrCpy $QpB $QpHay 1 $QpS
      ${If} $QpB == ""
        ${Break}
      ${EndIf}
      StrCpy $QpC $QpHay "$QpNLen" "$QpS"
      ${If} $QpC == "${NEEDLE}"
        StrCpy ${POS} "$QpS"
        ${Break}
      ${EndIf}
      IntOp $QpS $QpS + 1
      ${If} $QpS > 400
        ${Break}
      ${EndIf}
    ${Loop}
  ${EndIf}
!macroend

; 从 $QpList 里取出首个 "|" 之前的片段写进 $QpA，$QpList 同步缩短。
; 「注册表里捞到的安装目录」就是这样一个个取出来删的。
!macro QP_LIST_POP
  StrCpy $QpA ""
  !insertmacro QP_STRSTR "$QpList" "|" "$QpPos"
  ${If} $QpPos == ""
    StrCpy $QpA "$QpList"
    StrCpy $QpList ""
  ${Else}
    StrCpy $QpA "$QpList" "$QpPos"
    IntOp $QpD $QpPos + 1
    StrCpy $QpList "$QpList" "" "$QpD"
  ${EndIf}
!macroend

; 目录：统计 + 删除
!macro QP_DIR PATH
  ${If} ${FileExists} "${PATH}\*.*"
    IntOp $QpHitDirs $QpHitDirs + 1
    !insertmacro QP_LOGLINE "    目录    ${PATH}"
  ${EndIf}
  ${If} $QpMode == "delete"
    RMDir /r "${PATH}"
    ${If} ${FileExists} "${PATH}\*.*"
      RMDir /r /REBOOTOK "${PATH}"
      IntOp $QpFail $QpFail + 1
      !insertmacro QP_LOGLINE "    ! 未能立即删除（占用或权限不足），已登记重启后清理：${PATH}"
    ${EndIf}
  ${EndIf}
!macroend

; 文件（支持通配符）：统计 + 删除
!macro QP_FILE PATH
  ${If} ${FileExists} "${PATH}"
    IntOp $QpHitFiles $QpHitFiles + 1
    !insertmacro QP_LOGLINE "    文件    ${PATH}"
    ${If} $QpMode == "delete"
      Delete "${PATH}"
      ${If} ${FileExists} "${PATH}"
        Delete /REBOOTOK "${PATH}"
        IntOp $QpFail $QpFail + 1
        !insertmacro QP_LOGLINE "    ! 未能立即删除（占用或权限不足），已登记重启后清理：${PATH}"
      ${EndIf}
    ${EndIf}
  ${EndIf}
!macroend

; 注册表键（连子键一起删）。存在性探测：默认值 / 首个子键 / 首个值，任一非空
; 即认为键存在 —— 本产品的键都带值，误判概率可忽略。
!macro QP_REGKEY ROOT KEY
  StrCpy $QpData ""
  ReadRegStr $QpData ${ROOT} "${KEY}" ""
  ${If} $QpData == ""
    EnumRegKey $QpData ${ROOT} "${KEY}" 0
  ${EndIf}
  ${If} $QpData == ""
    EnumRegValue $QpData ${ROOT} "${KEY}" 0
  ${EndIf}
  ${If} $QpData != ""
    IntOp $QpHitKeys $QpHitKeys + 1
    !insertmacro QP_LOGLINE "    注册表  ${KEY}"
  ${EndIf}
  ${If} $QpMode == "delete"
    DeleteRegKey ${ROOT} "${KEY}"
  ${EndIf}
!macroend

; 注册表值（删完顺手删空键）
!macro QP_REGVAL ROOT KEY VALUE
  ReadRegStr $QpData ${ROOT} "${KEY}" "${VALUE}"
  ${If} $QpData != ""
    IntOp $QpHitVals $QpHitVals + 1
    !insertmacro QP_LOGLINE "    注册表值 ${KEY} :: ${VALUE}"
  ${EndIf}
  ${If} $QpMode == "delete"
    DeleteRegValue ${ROOT} "${KEY}" "${VALUE}"
    DeleteRegKey /ifempty ${ROOT} "${KEY}"
  ${EndIf}
!macroend

; 按「值名包含某子串」批量清理。MuiCache、ApplicationAssociationToasts 这类
; 键名不确定、只有值名里带 QuillPad 的位置用它。
; 删除会让后面的值前移，所以删完不递增索引；$QpCount 兜底防死循环。
!macro QP_PURGE_VALS_BY_NAME ROOT KEY NEEDLE
  StrCpy $QpIdx 0
  StrCpy $QpCount 0
  ${Do}
    EnumRegValue $QpName ${ROOT} "${KEY}" $QpIdx
    ${If} $QpName == ""
      ${Break}
    ${EndIf}
    !insertmacro QP_STRSTR "$QpName" "${NEEDLE}" "$QpPos"
    ${If} $QpPos != ""
      IntOp $QpHitVals $QpHitVals + 1
      !insertmacro QP_LOGLINE "    注册表值 ${KEY} :: $QpName"
      ${If} $QpMode == "delete"
        DeleteRegValue ${ROOT} "${KEY}" "$QpName"
      ${Else}
        IntOp $QpIdx $QpIdx + 1
      ${EndIf}
    ${Else}
      IntOp $QpIdx $QpIdx + 1
    ${EndIf}
    IntOp $QpCount $QpCount + 1
    ${If} $QpCount > 2000
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

; 按「值数据包含某子串」批量清理（OpenWithList 的 a/b/c 槽位存的是 exe 名）
!macro QP_PURGE_VALS_BY_DATA ROOT KEY NEEDLE
  StrCpy $QpIdx 0
  StrCpy $QpCount 0
  ${Do}
    EnumRegValue $QpName ${ROOT} "${KEY}" $QpIdx
    ${If} $QpName == ""
      ${Break}
    ${EndIf}
    ReadRegStr $QpA ${ROOT} "${KEY}" "$QpName"
    !insertmacro QP_STRSTR "$QpA" "${NEEDLE}" "$QpPos"
    ${If} $QpPos != ""
      IntOp $QpHitVals $QpHitVals + 1
      !insertmacro QP_LOGLINE "    注册表值 ${KEY} :: $QpName = $QpA"
      ${If} $QpMode == "delete"
        DeleteRegValue ${ROOT} "${KEY}" "$QpName"
      ${Else}
        IntOp $QpIdx $QpIdx + 1
      ${EndIf}
    ${Else}
      IntOp $QpIdx $QpIdx + 1
    ${EndIf}
    IntOp $QpCount $QpCount + 1
    ${If} $QpCount > 2000
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

; 去掉命令行首尾引号与后面的参数，结果写回 $QpA。
; 只用 $QpD（专用游标）与 $QpB（专用字符），不碰调用方的 $QpIdx/$QpCount。
!macro QP_STRIP_CMDLINE INPUT
  StrCpy $QpA "${INPUT}"
  StrCpy $QpB $QpA 1
  ${If} $QpB == '"'
    StrCpy $QpA $QpA "" 1
    StrCpy $QpD 0
    ${Do}
      StrCpy $QpB $QpA 1 $QpD
      ${If} $QpB == '"'
        StrCpy $QpA $QpA $QpD
        ${Break}
      ${EndIf}
      ${If} $QpB == ""
        ${Break}
      ${EndIf}
      IntOp $QpD $QpD + 1
    ${Loop}
  ${Else}
    StrCpy $QpD 0
    ${Do}
      StrCpy $QpB $QpA 1 $QpD
      ${If} $QpB == " "
        StrCpy $QpA $QpA $QpD
        ${Break}
      ${EndIf}
      ${If} $QpB == ""
        ${Break}
      ${EndIf}
      IntOp $QpD $QpD + 1
    ${Loop}
  ${EndIf}
!macroend

; ------------------------------------------------------------- 文件系统痕迹
; 安装目录：历史上出现过的所有落点。RMDir /r 顺带删目录自身，空目录也能收掉。
; 别写小写变体 —— NTFS 不区分大小写，同一个目录会被数两遍。
!macro QP_SWEEP_INSTALL_DIRS
  ${If} ${RunningX64}
    ; 64 位：$PROGRAMFILES64 = C:\Program Files，$PROGRAMFILES = C:\Program Files (x86)
    !insertmacro QP_DIR "$PROGRAMFILES64\QuillPad"
    !insertmacro QP_DIR "$PROGRAMFILES\QuillPad"
  ${Else}
    !insertmacro QP_DIR "$PROGRAMFILES\QuillPad"
  ${EndIf}
  !insertmacro QP_DIR "$LOCALAPPDATA\Programs\QuillPad"
!macroend

; 用户数据与缓存（%APPDATA%\QuillPad 是 Electron userData，卸载的主要目标）
!macro QP_SWEEP_DATA_DIRS
  !insertmacro QP_DIR "$APPDATA\QuillPad"
  !insertmacro QP_DIR "$APPDATA\QuillPad-Data"
  !insertmacro QP_DIR "$LOCALAPPDATA\QuillPad"
  !insertmacro QP_DIR "$LOCALAPPDATA\quillpad-updater"
  !insertmacro QP_DIR "$LOCALAPPDATA\Temp\QuillPad"
!macroend

; 快捷方式。$DESKTOP / $SMPROGRAMS / $QUICKLAUNCH 受 SetShellVarContext 影响，
; 所以这个宏要按「当前用户」「所有用户」各跑一遍。
!macro QP_SWEEP_SHORTCUTS
  !insertmacro QP_FILE "$DESKTOP\QuillPad.lnk"
  !insertmacro QP_FILE "$SMPROGRAMS\QuillPad.lnk"
  !insertmacro QP_FILE "$SMPROGRAMS\卸载 QuillPad.lnk"
  !insertmacro QP_FILE "$SMPROGRAMS\QuillPad\QuillPad.lnk"
  !insertmacro QP_FILE "$SMPROGRAMS\QuillPad\卸载 QuillPad.lnk"
  !insertmacro QP_FILE "$SMSTARTUP\QuillPad.lnk"
  !insertmacro QP_FILE "$QUICKLAUNCH\QuillPad.lnk"
  !insertmacro QP_FILE "$QUICKLAUNCH\User Pinned\TaskBar\QuillPad.lnk"
!macroend

; 与 shell 上下文无关的零散残留（崩溃转储 / 临时文件）
!macro QP_SWEEP_STRAY_FILES
  !insertmacro QP_FILE "$LOCALAPPDATA\CrashDumps\QuillPad.exe.*.dmp"
  !insertmacro QP_FILE "$LOCALAPPDATA\Temp\QuillPad*.tmp"
!macroend

; 开始菜单里可能残留的空目录
!macro QP_SWEEP_EMPTY_DIRS
  ${If} $QpMode == "delete"
    RMDir "$SMPROGRAMS\QuillPad"
  ${EndIf}
!macroend

; ------------------------------------------------------------- 注册表痕迹
; Uninstall 子树：键名是 productName / appId / appId 派生的 GUID，各不相同，
; 所以按 DisplayName 模糊匹配，命中即删，并把 InstallLocation（或从
; UninstallString 解析出的目录）记进 $QpInstallDirs 供自定义安装路径清理。
!macro QP_SWEEP_UNINST_ROOT ROOT
  StrCpy $QpIdx 0
  StrCpy $QpCount 0
  ${Do}
    EnumRegKey $QpName ${ROOT} "${QP_UNINST_ROOT}" $QpIdx
    ${If} $QpName == ""
      ${Break}
    ${EndIf}
    IntOp $QpIdx $QpIdx + 1

    ReadRegStr $QpA ${ROOT} "${QP_UNINST_ROOT}\$QpName" "DisplayName"
    ${If} $QpA != ""
      !insertmacro QP_STRSTR "$QpA" "quillpad" "$QpPos"
      ${If} $QpPos != ""
        IntOp $QpHitKeys $QpHitKeys + 1
        !insertmacro QP_LOGLINE "    卸载项  ${ROOT}\${QP_UNINST_ROOT}\$QpName  ($QpA)"

        ; ---- 安装位置：优先 InstallLocation，其次从 UninstallString 反推 ----
        StrCpy $QpData ""
        ReadRegStr $QpData ${ROOT} "${QP_UNINST_ROOT}\$QpName" "InstallLocation"
        ${If} $QpData == ""
          ReadRegStr $QpData ${ROOT} "${QP_UNINST_ROOT}\$QpName" "UninstallString"
          ${If} $QpData != ""
            !insertmacro QP_STRIP_CMDLINE "$QpData"
            StrCpy $QpData "$QpA"
            ${GetParent} "$QpData" $QpData
          ${EndIf}
        ${EndIf}
        ${If} $QpData != ""
          StrCpy $QpInstallDirs "$QpInstallDirs|$QpData"
        ${EndIf}

        ${If} $QpMode == "delete"
          DeleteRegKey ${ROOT} "${QP_UNINST_ROOT}\$QpName"
          IntOp $QpIdx $QpIdx - 1
        ${EndIf}
      ${EndIf}
    ${EndIf}
    IntOp $QpCount $QpCount + 1
    ${If} $QpCount > 500
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

!macro QP_SWEEP_UNINST_ALL
  !insertmacro QP_SWEEP_UNINST_ROOT HKCU
  ${If} ${RunningX64}
    SetRegView 64
    !insertmacro QP_SWEEP_UNINST_ROOT HKLM
    SetRegView 32
    !insertmacro QP_SWEEP_UNINST_ROOT HKLM
    SetRegView lastused
  ${Else}
    !insertmacro QP_SWEEP_UNINST_ROOT HKLM
  ${EndIf}
!macroend

; 关联 / 应用身份 / 右键菜单 / App Paths / 开机自启
!macro QP_SWEEP_REG_MAIN
  !insertmacro QP_REGKEY HKCU "Software\Classes\${QP_PROGID}"
  !insertmacro QP_REGKEY HKCU "Software\Classes\Applications\${QP_APP_EXE}"
  !insertmacro QP_REGKEY HKCU "Software\Classes\*\shell\QuillPad"
  !insertmacro QP_REGKEY HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${QP_APP_EXE}"
  ; 整键删除 Software\QuillPad —— Capabilities 与安装端写的 AssocBackup 备份
  ; （Software\QuillPad\AssocBackup\.ext）都挂在这下面，随它一起清干净，
  ; 不需要单独列。**新增任何 QuillPad 私有注册表项时请挂到这个键下**，
  ; 否则卸载会漏。
  !insertmacro QP_REGKEY HKCU "${QP_APP_KEY}"
  !insertmacro QP_REGKEY HKCU "Software\${QP_APP_EXE}"
  ; 「设置 → 默认应用」里那条 QuillPad 记录（能力注册见 installer.nsh）
  !insertmacro QP_REGVAL HKCU "Software\RegisteredApplications" "QuillPad"
  !insertmacro QP_REGVAL HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "QuillPad"

  ; 资源管理器 / 任务栏的可见痕迹：值名里带 QuillPad 的都清掉
  !insertmacro QP_PURGE_VALS_BY_NAME HKCU "Software\Classes\Local Settings\Software\Microsoft\Windows\Shell\MuiCache" "quillpad"
  !insertmacro QP_PURGE_VALS_BY_NAME HKCU "Software\Microsoft\Windows\CurrentVersion\ApplicationAssociationToasts" "quillpad"
  !insertmacro QP_PURGE_VALS_BY_NAME HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FeatureUsage\AppSwitched" "quillpad"
!macroend

; 扩展名清单：安装端注册、卸载端清理都用这一份，谁也别想偷偷加一个。
;
; 按「文件关联页上的勾选项」分成四组（Markdown / 纯文本 / 代码 / 配置与数据），
; 外加一组**永不接管**的 QP_EXTS_OPENWITH_ONLY。结构与不变量：
;
;   QP_EXTS_MARKDOWN / _PLAIN / _CODE / _CONFIG   = 「可设为默认」的四组，合计 32 个
;   QP_EXTS_OPENWITH_ONLY                         = 「只进打开方式」，18 个
;   两者交集为空；并集 50 个（QP_EACH_EXT 的展开结果，与历史版本一致）
;
;   QP_EACH_EXT         = 四组 + OPENWITH_ONLY，展开 50 个。
;                         「打开方式」注册（QP_ASSOC_EXT）、能力注册与卸载端清理
;                         用它 —— 勾没勾过都要清，否则漏掉的那几个会指向不存在的 exe。
;   QP_EACH_DEFAULTABLE = 只展开四组，32 个。
;                         **安装端所有「设为默认」的调用必须且只能经过它。**
;
; 为什么 openwith-only 不能设为默认：把 HKCU\Software\Classes\.ext 的默认值写成
; 我们的 ProgID 会遮蔽 HKLM 的原生关联（HKEY_CLASSES_ROOT 是合并视图，HKCU 覆盖
; HKLM）。`.bat` / `.cmd` 的原生关联是 cmdfile / batfile，其 shell\open\command
; 是 "%1" %* —— 双击即执行；接管后变成 QuillPad 编辑，脚本再也跑不起来，
; 「以管理员身份运行」动词也一并消失。`.js` 原生是 JSFile → WScript.exe，
; `.sh` 是 sh_auto_file → git-bash.exe，`.ts` 会和 MPEG-TS 视频撞名。
;
; 对应的 UI 侧定义在 src/core/associations.js（assocGroups() 的 defaultable /
; openWithOnly）。两处必须同步，scripts/uninstall-check.mjs 的 S1–S4 会静态校验。
!macro QP_EXTS_MARKDOWN CALLER
  !insertmacro ${CALLER} ".md"
  !insertmacro ${CALLER} ".markdown"
!macroend

!macro QP_EXTS_PLAIN CALLER
  !insertmacro ${CALLER} ".txt"
  !insertmacro ${CALLER} ".log"
!macroend

!macro QP_EXTS_CODE CALLER
  !insertmacro ${CALLER} ".jsx"
  !insertmacro ${CALLER} ".tsx"
  !insertmacro ${CALLER} ".css"
  !insertmacro ${CALLER} ".scss"
  !insertmacro ${CALLER} ".less"
  !insertmacro ${CALLER} ".vue"
  !insertmacro ${CALLER} ".java"
  !insertmacro ${CALLER} ".c"
  !insertmacro ${CALLER} ".h"
  !insertmacro ${CALLER} ".cpp"
  !insertmacro ${CALLER} ".hpp"
  !insertmacro ${CALLER} ".cs"
  !insertmacro ${CALLER} ".go"
  !insertmacro ${CALLER} ".rs"
  !insertmacro ${CALLER} ".sql"
!macroend

!macro QP_EXTS_CONFIG CALLER
  !insertmacro ${CALLER} ".json"
  !insertmacro ${CALLER} ".jsonc"
  !insertmacro ${CALLER} ".xml"
  !insertmacro ${CALLER} ".yml"
  !insertmacro ${CALLER} ".yaml"
  !insertmacro ${CALLER} ".toml"
  !insertmacro ${CALLER} ".ini"
  !insertmacro ${CALLER} ".cfg"
  !insertmacro ${CALLER} ".conf"
  !insertmacro ${CALLER} ".properties"
  !insertmacro ${CALLER} ".env"
  !insertmacro ${CALLER} ".tex"
  !insertmacro ${CALLER} ".rst"
!macroend

; 永不接管默认关联的 18 个：只进「打开方式」候选列表。
; 与四组宏的顺序保持一致（code 组的 16 个在前，config 组的 2 个在后），
; 便于和 src/core/associations.js 逐项对照。
!macro QP_EXTS_OPENWITH_ONLY CALLER
  !insertmacro ${CALLER} ".js"
  !insertmacro ${CALLER} ".mjs"
  !insertmacro ${CALLER} ".cjs"
  !insertmacro ${CALLER} ".ts"
  !insertmacro ${CALLER} ".html"
  !insertmacro ${CALLER} ".htm"
  !insertmacro ${CALLER} ".py"
  !insertmacro ${CALLER} ".php"
  !insertmacro ${CALLER} ".rb"
  !insertmacro ${CALLER} ".lua"
  !insertmacro ${CALLER} ".sh"
  !insertmacro ${CALLER} ".bash"
  !insertmacro ${CALLER} ".zsh"
  !insertmacro ${CALLER} ".bat"
  !insertmacro ${CALLER} ".cmd"
  !insertmacro ${CALLER} ".ps1"
  !insertmacro ${CALLER} ".svg"
  !insertmacro ${CALLER} ".csv"
!macroend

; 全部 50 个（「打开方式」注册 / 能力注册 / 卸载端清理）。
!macro QP_EACH_EXT CALLER
  !insertmacro QP_EXTS_MARKDOWN ${CALLER}
  !insertmacro QP_EXTS_PLAIN ${CALLER}
  !insertmacro QP_EXTS_CODE ${CALLER}
  !insertmacro QP_EXTS_CONFIG ${CALLER}
  !insertmacro QP_EXTS_OPENWITH_ONLY ${CALLER}
!macroend

; 只展开「可设为默认」的 32 个。
; **安装端凡是写 HKCU\Software\Classes\.ext 默认值的宏（QP_ASSOC_DEFAULT），
;   必须且只能经由本宏或它展开的四个组宏调用** —— 走 QP_EACH_EXT 会把 18 个
;   openwith-only 一起接管，那正是 v1.0.3–v1.0.6 破坏 .cmd 双击执行的成因。
!macro QP_EACH_DEFAULTABLE CALLER
  !insertmacro QP_EXTS_MARKDOWN ${CALLER}
  !insertmacro QP_EXTS_PLAIN ${CALLER}
  !insertmacro QP_EXTS_CODE ${CALLER}
  !insertmacro QP_EXTS_CONFIG ${CALLER}
!macroend

; 「打开方式」候选列表里的一项：删值、删空的 OpenWithProgids、撤销指向我们的
; UserChoice、清 OpenWithList 里指向本程序的槽位。
;
; 还要把「默认关联」收回来：装机（或应用内勾选）时会把 HKCU\Software\Classes\.ext
; 的默认值写成本产品的 ProgID。卸载时只动指向自己的那一个 —— 用户后来在系统
; 设置里改回别的程序时，那个值不是我们的，不能动。
;
; **优先按备份还原**。备份写在 Software\QuillPad\AssocBackup\.ext（写入方见
; installer.nsh 的 QP_ASSOC_DEFAULT 与 desktop/main.cjs 的 Backup-Ext）：
;   HasPrevDefault = 1 → 写回 PrevDefault（接管前有默认值）
;   HasPrevDefault = 0 → 只删值（接管前无默认值；写空串会继续遮蔽 HKLM，必须删）
;   没有备份          → 只删值（与历史行为一致）
;
; 顺序硬约束：QP_SWEEP_ASSOC 必须在 QP_SWEEP_REG_MAIN **之前**展开 —— 后者会
; 整键删掉 Software\QuillPad，备份跟着一起没，就还原不成了。
;
; UserChoiceLatest 全程不碰（Win11 24H2+ 的新键，语义未验证）。
;
; 临时变量：$QpC = 是否有备份，$QpD = 读到的备份值。QP_STRSTR 会覆盖 $QpB/$QpC，
; 但它只在本宏后半段（QP_PURGE_VALS_BY_DATA）才展开，两处不重叠。
!macro QP_DROP_EXT EXT
  DeleteRegValue HKCU "Software\Classes\${EXT}\OpenWithProgids" "${QP_PROGID}"
  DeleteRegKey /ifempty HKCU "Software\Classes\${EXT}\OpenWithProgids"
  DeleteRegValue HKCU "Software\Classes\Applications\${QP_APP_EXE}\SupportedTypes" "${EXT}"

  ReadRegStr $QpA HKCU "Software\Classes\${EXT}" ""
  ${If} $QpA == "${QP_PROGID}"
    IntOp $QpHitVals $QpHitVals + 1
    ${If} $QpMode == "delete"
      StrCpy $QpC "0"
      ClearErrors
      ReadRegStr $QpD HKCU "${QP_APP_KEY}\AssocBackup\${EXT}" "BackedUp"
      ${IfNot} ${Errors}
        ${If} $QpD == "1"
          StrCpy $QpC "1"
        ${EndIf}
      ${EndIf}

      ${If} $QpC == "1"
        ClearErrors
        ReadRegStr $QpD HKCU "${QP_APP_KEY}\AssocBackup\${EXT}" "HasPrevDefault"
        ${If} ${Errors}
          StrCpy $QpD "0"
        ${EndIf}
        ${If} $QpD == "1"
          ClearErrors
          ReadRegStr $QpD HKCU "${QP_APP_KEY}\AssocBackup\${EXT}" "PrevDefault"
          WriteRegStr HKCU "Software\Classes\${EXT}" "" "$QpD"
          !insertmacro QP_LOGLINE "    默认关联 ${EXT} → 已还原为接管前的值：$QpD"
        ${Else}
          DeleteRegValue HKCU "Software\Classes\${EXT}" ""
          !insertmacro QP_LOGLINE "    默认关联 ${EXT} → 已删除（接管前无默认值，HKCR 回落到系统原生关联）"
        ${EndIf}
      ${Else}
        DeleteRegValue HKCU "Software\Classes\${EXT}" ""
        !insertmacro QP_LOGLINE "    默认关联 ${EXT} → 已撤销（无备份记录）"
      ${EndIf}
    ${Else}
      !insertmacro QP_LOGLINE "    默认关联 ${EXT} → 待撤销"
    ${EndIf}
  ${EndIf}

  !insertmacro QP_PURGE_VALS_BY_DATA HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\${EXT}\OpenWithList" "quillpad"

  ${If} $QpMode == "delete"
    ReadRegStr $QpA HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\${EXT}\UserChoice" "ProgId"
    ${If} $QpA == "${QP_PROGID}"
      DeleteRegKey HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\${EXT}\UserChoice"
      !insertmacro QP_LOGLINE "    默认关联 FileExts\${EXT}\UserChoice → 已撤销"
    ${EndIf}
  ${EndIf}
!macroend

!macro QP_SWEEP_ASSOC
  !insertmacro QP_EACH_EXT QP_DROP_EXT
!macroend

; 「打开方式」MRU 槽位的**全量**清扫（覆盖清单外的扩展名）。
;
; 为什么 QP_SWEEP_ASSOC 不够：QP_DROP_EXT 只按 QP_EACH_EXT 那 50 个扩展名清
; OpenWithList。但用户完全可能用「打开方式 → 选择其他应用」拿 QuillPad 开过清单
; **之外**的类型（比如 .srt），Windows 会自己在
;   HKCU\...\Explorer\FileExts\.srt\OpenWithList
; 里写下一个指向 QuillPad.exe 的槽位（值名 a/b/c，值数据是 exe 名）。卸载后 exe
; 已经不存在，这条失效项会一直挂在右键「打开方式」里 —— v1.0.6 实测残留正是它。
; 清单是「我们注册过什么」，而 MRU 是「用户实际用过什么」，后者没有上限，所以这里
; 不看清单，直接枚举 FileExts 下的**全部**子键逐个清。
;
; 边界（硬约束，别越界）：
;   · 只碰 <ext>\OpenWithList，**绝不**删 FileExts\<ext> 本身；
;   · **绝不**碰 UserChoice / UserChoiceLatest —— 用户显式选择，删了无法重建；
;   · delete 模式下 OpenWithList 被清空时用 DeleteRegKey /ifempty 收掉空键
;     （与 QP_DROP_EXT 里 OpenWithProgids 的做法一致）。还留着别的程序槽位时
;     /ifempty 不会动它。
;
; 扫描模式（$QpMode != "delete"）只计数 + 写日志，由 QP_PURGE_VALS_BY_DATA 自己
; 按 $QpMode 分支 —— 独立卸载器的 /SCAN 因此能报出这类清单外残留。
;
; 临时变量（必须避开内层宏占用的那一批）：
;   $QpD    = 外层子键游标，兼作「已枚举数量」上限（外层从不删 FileExts 子键，
;             游标单调递增，所以不需要像 QP_SWEEP_UNINST_ROOT 那样回退）
;   $QpData = 枚举到的子键名
; 内层 QP_PURGE_VALS_BY_DATA 占用 $QpIdx / $QpName / $QpA / $QpPos / $QpCount，
; QP_STRSTR 再占用 $QpHay / $QpNLen / $QpS / $QpB / $QpC —— 外层一个都不能用。
; 这两个变量内层一个都不碰，可以安全跨内层调用存活；也**不新增 Var 声明**
; （新变量在 BUILD_UNINSTALLER 那一趟会因「未引用」被 electron-builder 的 -WX
; 变成编译错误，所以复用已声明的 $QpD / $QpData）。
;
; 兜底：ClearErrors + ${Errors} 与空名双重终止，外加 $QpD > 2000 上限。
!macro QP_SWEEP_OPENWITH_MRU
  !insertmacro QP_LOGLINE "    打开方式 MRU：枚举 FileExts 下全部扩展名（含清单外）"
  StrCpy $QpD 0
  ${Do}
    ClearErrors
    EnumRegKey $QpData HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts" $QpD
    ${If} ${Errors}
      ${Break}
    ${EndIf}
    ${If} $QpData == ""
      ${Break}
    ${EndIf}
    IntOp $QpD $QpD + 1

    !insertmacro QP_PURGE_VALS_BY_DATA HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\$QpData\OpenWithList" "quillpad"

    ${If} $QpMode == "delete"
      DeleteRegKey /ifempty HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\$QpData\OpenWithList"
    ${EndIf}

    ${If} $QpD > 2000
      ${Break}
    ${EndIf}
  ${Loop}
!macroend

; ------------------------------------------------------------------ 总闸
; 调用方只需：设 $QpMode → 调 QP_SWEEP_ALL。幂等，可先 scan 再 delete。
;
; **QP_SWEEP_ASSOC 必须排在 QP_SWEEP_REG_MAIN 之前**：后者整键删除
; Software\QuillPad，而 QP_DROP_EXT 要读它下面的 AssocBackup 才能把默认关联
; 还原成接管之前的样子。顺序反了备份就没了。
!macro QP_SWEEP_ALL
  !insertmacro QP_SWEEP_INSTALL_DIRS
  !insertmacro QP_SWEEP_DATA_DIRS
  !insertmacro QP_SWEEP_STRAY_FILES
  !insertmacro QP_SWEEP_SHORTCUTS
  !insertmacro QP_SWEEP_EMPTY_DIRS
  !insertmacro QP_SWEEP_ASSOC
  !insertmacro QP_SWEEP_OPENWITH_MRU
  !insertmacro QP_SWEEP_REG_MAIN
  !insertmacro QP_SWEEP_UNINST_ALL
!macroend

!macro QP_RESET_COUNTERS
  StrCpy $QpHitDirs 0
  StrCpy $QpHitFiles 0
  StrCpy $QpHitKeys 0
  StrCpy $QpHitVals 0
  StrCpy $QpFail 0
  StrCpy $QpInstallDirs ""
!macroend
