; ---------------------------------------------------------------------------
; QuillPad · NSIS 安装器扩展
;
; 负责四件 electron-builder 默认不做的事：
;   1. 在「所有文件」的右键菜单里加一项「用 QuillPad 打开」；
;   2. 注册 ProgID + 全部支持扩展名的 OpenWithProgids，
;      让 QuillPad 出现在「打开方式」列表里；
;   3. 新增「文件关联」选择页：用户勾选的类型**真正设为默认**（写
;      HKCU\Software\Classes\.ext 的默认值，并撤掉系统的 UserChoice 保护），
;      同时注册 Capabilities，让「设置 → 应用 → 默认应用」里也能看到并改回来；
;   4. 卸载时把这些注册表项、快捷方式与用户数据一并清干净。
;
; 全部写 HKCU：本安装器是 per-user 安装，不需要管理员权限，
; 卸载时也不需要提权就能删干净。
;
; 注意：卸载清理的「痕迹清单」不在本文件里维护，统一来自 build/traces.nsh ——
; 与独立卸载器 QuillPad-Uninstaller-<ver>.exe 共用同一份定义，避免装了什么、
; 删了什么两边对不上。
;
; 编译顺序注意（踩过）：electron-builder 会把本文件 !include 在模板**之前**
; （`scriptGenerator.build() + originalScript`），所以这里不能直接用 MUI 宏 ——
; 那时 MUI2.nsh 还没被包含。页面相关的代码一律写进 `customPageAfterChangeDir`
; 宏里：该宏在 assistedInstaller.nsh 第 43 行展开，MUI2 已就绪。
; ---------------------------------------------------------------------------

!include "LogicLib.nsh"
!include "nsDialogs.nsh"
!include "traces.nsh"

; 关联选择的四组开关（勾 = 设为默认打开方式）。
; 声明放在 !ifndef 里：编译卸载器那一趟（BUILD_UNINSTALLER）用不到它们，
; 而 electron-builder 带 -WX 编译，任何「未使用变量」警告都会直接变成错误。
!ifndef BUILD_UNINSTALLER
  Var QpAssocMd         ; Markdown（.md .markdown）
  Var QpAssocPlain      ; 纯文本与日志（.txt .log）
  Var QpAssocCode       ; 代码
  Var QpAssocCfg        ; 配置与数据
  Var QpAssocCtlMd
  Var QpAssocCtlPlain
  Var QpAssocCtlCode
  Var QpAssocCtlCfg
  Var QpAssocPrevUC     ; 当前 UserChoice 的 ProgId（保护检查 + 备份用）
  Var QpAssocPrevDef    ; 备份：接管前 HKCU\Software\Classes\.ext 的默认值
  Var QpAssocHasPrev    ; 备份：接管前默认值是否存在（0 = 无值，1 = 有值）
  Var QpAssocIdx        ; 枚举值名用的游标
  Var QpAssocName       ; 枚举到的值名
!endif

; ------------------------------------------------------- 关联注册（安装）
; 单条扩展名：写入 OpenWithProgids（候选程序），不动默认关联。
; 清单见 traces.nsh 的 QP_EXTS_* 分组。
;
; **本宏是 18 个 openwith-only 扩展名的唯一注册路径** —— 它们只出现在「打开方式」
; 列表里，双击行为完全不变。已实测：HKCU 键存在但没有默认值时，HKCR 会原样回落
; 到 HKLM 的原生关联（.avi / .iso / .eml / .cab / .cur 五个样本验证）。
!macro QP_ASSOC_EXT EXT
  WriteRegStr HKCU "Software\Classes\${EXT}\OpenWithProgids" "${QP_PROGID}" ""
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}\SupportedTypes" "${EXT}" ""
!macroend

; 单条扩展名：能力清单（设置页展示用，与是否设为默认无关）
!macro QP_ASSOC_CAPABILITY EXT
  WriteRegStr HKCU "Software\QuillPad\Capabilities\FileAssociations" "${EXT}" "${QP_PROGID}"
!macroend

; 单条扩展名：**安全接管为默认打开方式**
;
; 只做可逆写入，**永不删除 UserChoice**。
;
; 为什么不能删 UserChoice（v1.0.3–v1.0.6 的事故根因）：
;   UserChoice 是用户显式选择的最高优先记录，自 Win8 起只要它存在，
;   HKCU\Software\Classes\.ext 的默认值就被完全忽略。它带哈希校验，程序改不了、
;   只能整键删除 —— 而删掉之后**没有任何办法重建**，用户的选择就此永久丢失。
;   所以这里改成：UserChoice 指向别的程序时**整条扩展名都不碰**。
;
; 为什么还要额外备份：接管是可逆的，卸载时要还原成接管之前的样子。
; 备份写在 Software\QuillPad\AssocBackup\${EXT} 下（随 QP_APP_KEY 整键清理，
; 见 traces.nsh 的 QP_SWEEP_REG_MAIN）：
;   PrevDefault          接管前 HKCU\Software\Classes\.ext 的默认值（String，可空）
;   PrevUserChoiceProgId 接管前 UserChoice 的 ProgId（String，可空）
;   HasPrevDefault       接管前默认值是否存在（DWORD 0/1）
;   BackedUp             幂等标记（String "1"）
;
; HasPrevDefault 为什么必须单独记：NSIS 的 ReadRegStr 对「值不存在」与「值是空串」
; 都返回 ""，两者无法区分；而卸载时「删掉默认值」与「写回空串」的语义完全不同
; （前者让 HKCR 回落到 HKLM，后者会继续遮蔽 HKLM）。所以这里用 EnumRegValue
; 遍历值名找空名 —— 注册表默认值的**名字就是空字符串**，只有它存在时才会被枚举到。
;
; EnumRegValue 的可靠性已用只读探针在本机实测（Win11 26300 / NSIS 3.13）：
;   .cmd  ReadRegStr=[QuillPad.TextFile]  idx=0 枚举到空名   → 默认值存在
;   .avi  ReadRegStr=[]                   idx=0 直接 ERRORS  → 无默认值
;   .7z  ReadRegStr=[]                   idx=0 枚举到空名   → 默认值存在但为空串
;   .md   ReadRegStr=[QuillPad.TextFile]  idx=0=Content Type、idx=1=空名
;   不存在的键                            idx=0 直接 ERRORS
; 即「空串 vs 无值」能区分，且空名**不保证在 idx=0**，必须循环遍历。
!macro QP_ASSOC_DEFAULT EXT
  ; ---- 纵深防御：18 个 openwith-only 永不接管 ----
  ; 即使将来有人误把它们加回 QP_EXTS_CODE / QP_EXTS_CONFIG，这里也会拒绝。
  ; 用 LogicLib 的运行时字符串比较（NSIS 的 !if 限 1–4 个参数且不支持续行，
  ; 写不下 18 个条件；LogicLib 写法已用 makensis -WX 验证可编译）。
  ${If} "${EXT}" == ".js"
  ${OrIf} "${EXT}" == ".mjs"
  ${OrIf} "${EXT}" == ".cjs"
  ${OrIf} "${EXT}" == ".ts"
  ${OrIf} "${EXT}" == ".html"
  ${OrIf} "${EXT}" == ".htm"
  ${OrIf} "${EXT}" == ".py"
  ${OrIf} "${EXT}" == ".php"
  ${OrIf} "${EXT}" == ".rb"
  ${OrIf} "${EXT}" == ".lua"
  ${OrIf} "${EXT}" == ".sh"
  ${OrIf} "${EXT}" == ".bash"
  ${OrIf} "${EXT}" == ".zsh"
  ${OrIf} "${EXT}" == ".bat"
  ${OrIf} "${EXT}" == ".cmd"
  ${OrIf} "${EXT}" == ".ps1"
  ${OrIf} "${EXT}" == ".svg"
  ${OrIf} "${EXT}" == ".csv"
    DetailPrint "    ${EXT} 属于「只进打开方式」名单，跳过默认关联"
  ${Else}
    ; ---- 1) 读 UserChoice：非空且不是我们的 → 整条跳过，一个键都不动 ----
    StrCpy $QpAssocPrevUC ""
    ClearErrors
    ReadRegStr $QpAssocPrevUC HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\FileExts\${EXT}\UserChoice" "ProgId"
    ${If} $QpAssocPrevUC != ""
    ${AndIf} $QpAssocPrevUC != "${QP_PROGID}"
      DetailPrint "    ${EXT} 受系统保护（UserChoice = $QpAssocPrevUC），已跳过"
    ${Else}
      ; ---- 2) 备份（幂等：BackedUp 标记已存在就不覆盖）----
      ClearErrors
      ReadRegStr $0 HKCU "Software\QuillPad\AssocBackup\${EXT}" "BackedUp"
      ${If} ${Errors}
        ; 遍历值名找空名 = 判断「默认值是否存在」。空名不保证在 idx=0，
        ; 所以必须循环；索引越界时 NSIS 置错误标志，用它终止。
        StrCpy $QpAssocHasPrev 0
        StrCpy $QpAssocPrevDef ""
        StrCpy $QpAssocIdx 0
        ${Do}
          ClearErrors
          EnumRegValue $QpAssocName HKCU "Software\Classes\${EXT}" $QpAssocIdx
          ${If} ${Errors}
            ${Break}
          ${EndIf}
          ${If} $QpAssocName == ""
            StrCpy $QpAssocHasPrev 1
            ${Break}
          ${EndIf}
          IntOp $QpAssocIdx $QpAssocIdx + 1
          ${If} $QpAssocIdx > 200
            ${Break}
          ${EndIf}
        ${Loop}

        ${If} $QpAssocHasPrev == 1
          ClearErrors
          ReadRegStr $QpAssocPrevDef HKCU "Software\Classes\${EXT}" ""
        ${EndIf}

        WriteRegStr HKCU "Software\QuillPad\AssocBackup\${EXT}" "PrevDefault" "$QpAssocPrevDef"
        WriteRegStr HKCU "Software\QuillPad\AssocBackup\${EXT}" "PrevUserChoiceProgId" "$QpAssocPrevUC"
        WriteRegDWORD HKCU "Software\QuillPad\AssocBackup\${EXT}" "HasPrevDefault" $QpAssocHasPrev
        WriteRegStr HKCU "Software\QuillPad\AssocBackup\${EXT}" "BackedUp" "1"
      ${EndIf}

      ; ---- 3) 写入默认值（唯一的破坏性动作，且已备份）----
      WriteRegStr HKCU "Software\Classes\${EXT}" "" "${QP_PROGID}"
    ${EndIf}
  ${EndIf}
!macroend

!macro QP_REGISTER_ASSOCIATIONS
  ; ---- ProgID：文件类型本体 ----
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}" "" "QuillPad 文本文件"
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}" "FriendlyTypeName" "QuillPad 文本文件"
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}" "AlwaysShowExt" ""
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}\DefaultIcon" "" "$INSTDIR\${QP_APP_EXE},0"
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}\shell\open" "" "用 QuillPad 打开(&Q)"
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}\shell\open\command" "" '"$INSTDIR\${QP_APP_EXE}" "%1"'
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}\shell\edit" "" "编辑(&E)"
  WriteRegStr HKCU "Software\Classes\${QP_PROGID}\shell\edit\command" "" '"$INSTDIR\${QP_APP_EXE}" "%1"'

  ; ---- 应用身份：让「打开方式」列表显示友好名称与图标 ----
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}" "FriendlyAppName" "QuillPad"
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}" "ApplicationCompany" "QuillPad"
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}\DefaultIcon" "" "$INSTDIR\${QP_APP_EXE},0"
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}\shell\open" "" "用 QuillPad 打开(&Q)"
  WriteRegStr HKCU "Software\Classes\Applications\${QP_APP_EXE}\shell\open\command" "" '"$INSTDIR\${QP_APP_EXE}" "%1"'

  !insertmacro QP_EACH_EXT QP_ASSOC_EXT

  ; ---- 能力注册：Windows「设置 → 应用 → 默认应用」里的一条 QuillPad ----
  ; 没有它，用户只能靠「打开方式 → 选择其他应用」；有了它就能成组地改回来。
  WriteRegStr HKCU "Software\QuillPad\Capabilities" "ApplicationName" "QuillPad"
  WriteRegStr HKCU "Software\QuillPad\Capabilities" "ApplicationDescription" "QuillPad 文本与 Markdown 编辑器"
  WriteRegStr HKCU "Software\QuillPad\Capabilities" "ApplicationIcon" "$INSTDIR\${QP_APP_EXE},0"
  !insertmacro QP_EACH_EXT QP_ASSOC_CAPABILITY
  WriteRegStr HKCU "Software\RegisteredApplications" "QuillPad" "Software\QuillPad\Capabilities"
!macroend

; ------------------------------------------------------- 关联注销（卸载）
; 清单与动作都在 traces.nsh 里（QP_SWEEP_ASSOC / QP_SWEEP_REG_MAIN），
; 这里不重复定义，免得两边漂移 —— 独立卸载器用的是同一套。

; ------------------------------------------------------------- 文件关联页
; 展开点在 assistedInstaller.nsh（目录页之后、安装进度页之前），因此这里可以用
; MUI_HEADER_TEXT。静默安装（/S）不会走到页面函数，取值来自 customInit 的默认值。
!macro customPageAfterChangeDir
  Function QpAssocPageCreate
    !insertmacro MUI_HEADER_TEXT "文件关联" "选择哪些文件类型默认用 QuillPad 打开"

    nsDialogs::Create 1018
    Pop $0
    ${If} $0 == error
      Abort
    ${EndIf}

    ${NSD_CreateLabel} 0 0 100% 24u "勾选的类型将在 Windows 未保护的前提下默认用 QuillPad 打开。$\r$\n取消勾选只是把它们放进「打开方式」列表，不会改动系统当前的默认程序。"
    Pop $0

    ${NSD_CreateCheckbox} 0 26u 100% 12u "Markdown 文档（.md、.markdown）"
    Pop $QpAssocCtlMd
    ${NSD_CreateCheckbox} 0 38u 100% 12u "纯文本与日志（.txt、.log）"
    Pop $QpAssocCtlPlain
    ${NSD_CreateCheckbox} 0 50u 100% 12u "代码文件（.jsx、.tsx、.css、.vue 等）"
    Pop $QpAssocCtlCode
    ${NSD_CreateLabel} 12u 63u 100% 14u "以下类型双击是执行或渲染，QuillPad 不接管它们的默认程序，只加入「打开方式」列表：.js .mjs .cjs .ts .html .htm .py .php .rb .lua .sh .bash .zsh .bat .cmd .ps1"
    Pop $0
    SetCtlColors $0 0x808080 transparent
    ${NSD_CreateCheckbox} 0 78u 100% 12u "配置与数据（.json、.yml、.ini、.toml 等）"
    Pop $QpAssocCtlCfg
    ${NSD_CreateLabel} 12u 91u 100% 14u "以下类型双击是执行或渲染，QuillPad 不接管它们的默认程序，只加入「打开方式」列表：.svg .csv"
    Pop $0
    SetCtlColors $0 0x808080 transparent

    ${If} $QpAssocMd == 1
      ${NSD_Check} $QpAssocCtlMd
    ${EndIf}
    ${If} $QpAssocPlain == 1
      ${NSD_Check} $QpAssocCtlPlain
    ${EndIf}
    ${If} $QpAssocCode == 1
      ${NSD_Check} $QpAssocCtlCode
    ${EndIf}
    ${If} $QpAssocCfg == 1
      ${NSD_Check} $QpAssocCtlCfg
    ${EndIf}

    ${NSD_CreateLabel} 0 108u 100% 40u "如果你之前手动指定过某些类型的默认程序，Windows 会继续保留你的选择，QuillPad 不会强行接管 —— 装完可在「设置 → 应用 → 默认应用 → QuillPad」里逐项改为 QuillPad。"
    Pop $0

    nsDialogs::Show
  FunctionEnd

  Function QpAssocPageLeave
    ${NSD_GetState} $QpAssocCtlMd $QpAssocMd
    ${NSD_GetState} $QpAssocCtlPlain $QpAssocPlain
    ${NSD_GetState} $QpAssocCtlCode $QpAssocCode
    ${NSD_GetState} $QpAssocCtlCfg $QpAssocCfg
  FunctionEnd

  Page custom QpAssocPageCreate QpAssocPageLeave
!macroend

; 默认值必须在 .onInit 里就给好：静默安装不经过页面函数，
; 而 customInstall 读的就是这几个变量。
;
; 默认只勾 Markdown 与纯文本（都是纯文本类型，接管它们不会改变任何「双击即
; 执行 / 渲染」的系统行为）。代码与配置两组默认不勾 —— 用户想要时自己在页面上
; 勾选，这样不会在不知情的情况下被接管一大片类型。
!macro customInit
  StrCpy $QpAssocMd 1
  StrCpy $QpAssocPlain 1
  StrCpy $QpAssocCode 0
  StrCpy $QpAssocCfg 0

  ; 静默安装（/S）看不到关联页，用户没有机会做出选择 —— 一律不接管任何默认
  ; 关联，只注册「打开方式」候选与能力清单。自动化测试与无人值守部署都走这里。
  ${If} ${Silent}
    StrCpy $QpAssocMd 0
    StrCpy $QpAssocPlain 0
    StrCpy $QpAssocCode 0
    StrCpy $QpAssocCfg 0
  ${EndIf}

  ; 企业部署 / 自动化测试：/NOASSOC 完全不改默认关联
  ${GetParameters} $R0
  ClearErrors
  ${GetOptions} $R0 "/NOASSOC" $R1
  ${IfNot} ${Errors}
    StrCpy $QpAssocMd 0
    StrCpy $QpAssocPlain 0
    StrCpy $QpAssocCode 0
    StrCpy $QpAssocCfg 0
  ${EndIf}
!macroend

; ------------------------------------------------------------------- 安装
!macro customInstall
  SetShellVarContext current

  ; 所有文件右键 → 用 QuillPad 打开（资源管理器顶层菜单项）
  WriteRegStr HKCU "Software\Classes\*\shell\QuillPad" "" "用 QuillPad 打开(&Q)"
  WriteRegStr HKCU "Software\Classes\*\shell\QuillPad" "Icon" "$INSTDIR\${QP_APP_EXE},0"
  WriteRegStr HKCU "Software\Classes\*\shell\QuillPad" "MultiSelectModel" "Single"
  WriteRegStr HKCU "Software\Classes\*\shell\QuillPad\command" "" '"$INSTDIR\${QP_APP_EXE}" "%1"'

  !insertmacro QP_REGISTER_ASSOCIATIONS

  ; ---- 按勾选把分组设为默认打开方式 ----
  ; 只经由 QP_EXTS_MARKDOWN / _PLAIN / _CODE / _CONFIG 四个组宏展开 —— 它们
  ; 恰好是 QP_EACH_DEFAULTABLE 的组成，**不含** QP_EXTS_OPENWITH_ONLY。
  ; 18 个 openwith-only 只在上面的 QP_EACH_EXT QP_ASSOC_EXT 里注册。
  ${If} $QpAssocMd == 1
    !insertmacro QP_EXTS_MARKDOWN QP_ASSOC_DEFAULT
  ${EndIf}
  ${If} $QpAssocPlain == 1
    !insertmacro QP_EXTS_PLAIN QP_ASSOC_DEFAULT
  ${EndIf}
  ${If} $QpAssocCode == 1
    !insertmacro QP_EXTS_CODE QP_ASSOC_DEFAULT
  ${EndIf}
  ${If} $QpAssocCfg == 1
    !insertmacro QP_EXTS_CONFIG QP_ASSOC_DEFAULT
  ${EndIf}

  ; 让 Win+R 能直接启动
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${QP_APP_EXE}" "" "$INSTDIR\${QP_APP_EXE}"
  WriteRegStr HKCU "Software\Microsoft\Windows\CurrentVersion\App Paths\${QP_APP_EXE}" "Path" "$INSTDIR"

  ; 开始菜单里放一个显眼的卸载入口（卸载文件本体在安装目录）
  Delete "$SMPROGRAMS\卸载 QuillPad.lnk"
  CreateShortCut "$SMPROGRAMS\卸载 QuillPad.lnk" "$INSTDIR\${QP_UNINST_EXE}" "" "$INSTDIR\${QP_UNINST_EXE}" 0

  ; 通知资源管理器刷新关联缓存：右键菜单与默认程序都不用重启才生效
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend

; ------------------------------------------------------------------- 卸载
; 官方卸载器（开始菜单 / 控制面板点进来）也走完整的痕迹清单：不只是删 $INSTDIR，
; 还要把历史版本换个位置装的目录、旧缓存、关联与注册表残留一起收掉。
!macro customUnInstall
  SetShellVarContext current
  StrCpy $QpMode "delete"
  !insertmacro QP_RESET_COUNTERS

  Delete "$SMPROGRAMS\卸载 QuillPad.lnk"

  ; ---- 关联 / 应用身份 / 右键菜单 / App Paths / 开机自启 / MuiCache ----
  ; 顺序硬约束：先 QP_SWEEP_ASSOC 再 QP_SWEEP_REG_MAIN —— 后者整键删除
  ; Software\QuillPad，QP_DROP_EXT 要读它下面的 AssocBackup 才能把默认关联
  ; 还原成接管之前的样子。顺序反了备份就没了。
  !insertmacro QP_SWEEP_ASSOC
  ; 清单**外**扩展名的「打开方式」MRU 残留。QP_SWEEP_ASSOC 只覆盖 QP_EACH_EXT
  ; 那 50 个，但用户用「打开方式 → 选择其他应用」开过别的类型（如 .srt）时，
  ; Windows 会自己在 FileExts\<ext>\OpenWithList 留下指向 QuillPad.exe 的槽位，
  ; 卸载后变成永久失效项。必须与 QP_SWEEP_ASSOC 成对出现，顺序也保持一致。
  !insertmacro QP_SWEEP_OPENWITH_MRU
  !insertmacro QP_SWEEP_REG_MAIN

  ; ---- 用户数据 / 缓存 / 崩溃转储 / 快捷方式 ----
  !insertmacro QP_SWEEP_DATA_DIRS
  !insertmacro QP_SWEEP_STRAY_FILES
  !insertmacro QP_SWEEP_SHORTCUTS
  !insertmacro QP_SWEEP_EMPTY_DIRS

  ; ---- 历史版本：注册表里登记过的所有 QuillPad 卸载项与安装位置 ----
  !insertmacro QP_SWEEP_UNINST_ALL
  StrCpy $QpList "$QpInstallDirs"
  ${Do}
    ${If} $QpList == ""
      ${Break}
    ${EndIf}
    !insertmacro QP_LIST_POP
    ${If} $QpA != ""
      ${If} $QpA != "$INSTDIR"
        ; $INSTDIR 交给 electron-builder 自己删，别和它的收尾抢
        !insertmacro QP_DIR "$QpA"
      ${EndIf}
    ${EndIf}
  ${Loop}

  ; ---- 其他版本的安装目录（换过安装位置的那批）----
  !insertmacro QP_SWEEP_INSTALL_DIRS

  RMDir "$SMPROGRAMS\QuillPad"

  ; 通知资源管理器：关联已变更
  System::Call 'shell32::SHChangeNotify(i 0x08000000, i 0, i 0, i 0)'
!macroend
