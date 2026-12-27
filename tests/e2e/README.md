# Windows WPF / WebView2 回归

在正式插件工作树、固定.platform/vibetable与真实SDK/CLI/Host/sidecar/web-grid均已由同一提交构建后运行。先用仓库命令打包当前正式插件；脚本不会下载依赖、改pin或构建上游。默认Playwright使用固定平台desktop/web-grid/node_modules/playwright-core（平台锁定版本），可显式传PlaywrightModule兼容已安装模块。所有场景只创建全新合成工作区，不接用户Host，不写真实数据。

## 历史源码

单元测试使用版本化的声明样例，无需旧 Git 记录。下文的旧包安装与升级驱动还需要独立的本地历史源码库。运行这些场景前，把 `PMVT_LEGACY_CONFIG` 设为本机受信任配置文件的绝对路径。该 JSON 包含 `repo`（历史源码库的绝对路径）和 `commits`（从 `0.2.0` 至 `0.6.0` 的版本号到对应完整 Git 提交 ID 的映射）。仅需提供场景涉及的历史版本。配置文件放在仓库外，避免提交本机路径和历史标识。

驱动会核对历史声明与 `fixtures/manifests/` 中的版本样例，使用对应的已提交源码打包。没有历史源码时无法验证原包升级。当前版本的构建、单元测试和领域校验不需要该配置。

## 既有入口

以下命令验证 0.2.0 模型。每次新运行从本地历史库导出 0.2.0 插件，用当前固定宿主的 CLI 建包。0.2.0 到当前正式模型的升级使用下方 `-ModelUpgrade` 场景。

~~~powershell
npm run pack
powershell.exe -NoProfile -File scripts/run-e2e.ps1
# 保留当前目录输出的runId，用于同一隔离工作区接续：
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -RefreshPackage
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -VerifySavedRows
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -Proof binding
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -Proof draft
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -Proof interrupt
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ResumeRun $runId -Proof recover
~~~

既有AC2-6、包升级/冷重开、丢回执观察/原requestId恢复、条款与未知/0、亮暗窄屏等逻辑和入口保留。interrupt/recover的状态必须按真实结果判定；脚本入口存在不代表每台WebView2都支持决定性的断点路径，未跑/失败不得称通过。

## 混合首次映射

~~~powershell
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -MappingFixture
~~~

真实CLI用正式完整模型创建独立种子包：16表168字段，只有packages表、packages.code和materials.name三项显示名异名，无种子规则和业务行。这不是小插件替身。正式插件model-map进入原生窗后，读取181项自动建议，在同一PID/HWND等待至少130秒，再手选上述三个目标。UIA标签必须在本run公开schema/canonical目录唯一匹配；最终原生精确计划逐项确认184ID，完整比对64rules+19decimals后真实保存和公开只读回读QA-MAPPED。不能用逐项自动Select冒充建议预填。

## 正式设置中的安全修复

~~~powershell
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelScenario repair
~~~

直接安装正式0.2包，真实建完整空白模型，规则登记前由实际字段设置创建两个空文本备用。所有修复只点击正式设置model-repair；原生脚本只选择projects.owner或projects.code中的一个字段，完整精确确认仍核全部模型目标。

1. projects.owner改到已知空备用：取消保持原requestId/全部canonical/0行；再明确批准，仅该字段改变。
2. 实际登记正式全部规则后，projects.code改绑显示rule_protected且无批准按钮；取消保持原授权和空行。
3. 真实正式项目表单预览/原生批准保存唯一QA-FORMAL-REPAIR及非默认负责人；公开query回读准确physical字段值与recordId。
4. 已有行/历史后再次改owner，原生history诊断阻断；取消保留同一行与值。

测试只观察真实chrome.webview SDK回执，不发送/修改/替代SDK消息或调用私有模型API。settings model-read触发真实读取，取消/批准用真实回执验证requestId和完整bindings；schema.getTable/query.page仅访问本run已核实表作只读事实断言。

## 正式模型的离线合成stale初态

仅在明确授权该故障夹具时运行：

~~~powershell
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelScenario drift
~~~

这个入口用额外全新、无行且尚未登记规则的正式16/168模型。真实SDK建模、真实UI建空备用后正常退出；确认精确run根、无reparse/硬链接、已退出PID/创建时间、无该run关联进程、同workspaceUUID、16表零行/零revision/零已登记规则与目标canonical。仅将目标projects.owner对应PB provider字段hidden设true（一个metadata更新）；不改行、审计、授权、绑定、回执或manifest/checksum。完整性机制如拒绝输入即保留拒绝并停止，不改校验绕过。

随后脚本用同run新Host进程自动执行drift-verify：正式设置model-diagnostics显示仅该字段stale；实际SDK数据授权拒绝；原生首屏同一行path/旧table-field ID/原因，旧字段不在完整候选而备用可选；取消不改授权；明确精确批准备用后重新确认正式规则，并通过正式建档列表真实SDK查询恢复读取，仍零行。正常UI不能制造该漂移，本测试不得称作正常用户流程。

不要手动给其它工作区执行offline-model-hidden.py。drift-verify只接续已存在唯一注入证明的本run，不构造新故障。若正式模型因关系/历史/规则保护无法安全改绑，保留真实诊断并交回，不放宽断言。

## 证据、守卫与当前验证

所有owner、阶段result、原生文本/计划、Playwright trace/截图和注入/退出证明在ignored.ai-flow/runtime/e2e/<runId>/。所有模式保留固定干净pin、相对平台根、exe/PID创建时间/test-mode隔离、CDP唯一loopback所属WebView2父链与闭集原生控件守卫，Hidden启动，自有正常关闭，不按名kill。

以下命令用于运行前的脚本检查。真实宿主结果以对应 run 的阶段报告、原生确认记录和回读结果为准。

~~~powershell
node --test tests/e2e/model-scenarios.test.mjs
powershell.exe -NoProfile -File tests/e2e/check-native-driver.ps1
node --check tests/e2e/model-scenarios.mjs
node --check tests/e2e/run.mjs
~~~

## 完整模型新装、正式旧包升级与冷重开

准备脚本从0.2.0 和 0.3.0 对应的提交分别导出插件源码，使用固定宿主的 CLI 构建两份安装包。脚本核对包内资产、Git 源码、SDK/CLI/Host 版本及测试进程归属。运行结果保存在本工作树的 `.ai-flow/runtime/`。

~~~powershell
# 从正式提交和当前固定宿主 CLI 准备两个包；已有匹配输入时复核并复用
node tests/e2e/prepare-qualification.mjs
# 只读预检查
node tests/e2e/qualification.mjs .ai-flow/runtime/task4-qualification/input.json

# 一条命令：独立新装→冷重开；正式0.2.0→完整候选→冷重开
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelUpgrade -Qualification .ai-flow/runtime/task4-qualification/input.json
~~~

新装和冷重开成功后，取此次新装的 runId，在同一合成工作区运行物料计划热跑和冷读。源文件、正式包、已完成的模型绑定和测试进程归属都会重新核对。

~~~powershell
$inputFile='.ai-flow/runtime/task4-qualification/input.json'
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase planning-hot
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase planning-cold
~~~

入口创建两个全新 run，串行启动四个真实 Host。新装验证模型 v2 完整实体/字段与全部规则；升级保留正式旧包的16实体/64规则、旧 canonical、真实表单保存的原始 null 与文本 `"10"`、用户改名与 Host grid 实际保存的扩展值。每次建模都逐项核原生实体/字段/类型/关系/操作；旧绑定精确对照，新建项以真实完成回执与每表 schema 回读核实。规则完整逐属性原生确认；冷重开核同 workspace UUID、requestId、完整 canonical 与旧行。仅观察 SDK 回执，Host bridge 只允许对已观察绑定执行 schema.getTable/query.page。

候选必须同时接入完整声明和正式 Authority/设置入口，不能只替换 manifest。此资格不证明列批、定额及物料计划业务 UI，也不替代 Go 权威事务、边界加一和并发约束测试。建组沿用120秒等待；失败保存 `qualification-*-progress.json` 中真实请求/进度和 SDK 证据，停止且不重放 configure，不盲目延时。先由维护者检查原请求，再决定如何在原 owned workspace 恢复；不要重建空白目录替代失败工作区。

~~~powershell
node --test tests/e2e/model-scenarios.test.mjs tests/e2e/qualification.test.mjs
powershell.exe -NoProfile -File tests/e2e/check-native-driver.ps1
powershell.exe -NoProfile -File tests/e2e/check-qualification-driver.ps1
powershell.exe -NoProfile -File tests/e2e/check-qualification-package.ps1
~~~

## 交付阶段（delivery-hot / delivery-cold）

SDK/CLI/Host 固定到已合并的同一提交；构建该提交的真实 Host，再从已提交插件准备：

~~~powershell
node tests/e2e/prepare-qualification.mjs --delivery
node tests/e2e/qualification.mjs .ai-flow/runtime/task5-qualification/input.json
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelUpgrade -Qualification .ai-flow/runtime/task5-qualification/input.json
~~~

Task5 使用独立 `task5-qualification` 目录，升级基线为 0.3.0。新装和升级各用一个全新 owned run；升级前用正式 planning UI 保存计划，再核对原 30 表全部旧字段、行、用户改名和扩展值，新增 3 表不制造业务数据。旧 Task4 入口与证据不覆盖、不删除。

每个 run 串行经历 fresh/upgrade → 对应 cold → delivery-hot → delivery-cold。手动接续时：

~~~powershell
$inputFile='.ai-flow/runtime/task5-qualification/input.json'
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase delivery-hot
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase delivery-cold
~~~

只读视觉重开 `delivery-visual`：只允许同一 qualificationFile/平台/所有权的 delivery-hot、delivery-cold 或 delivery-visual 已结束的运行（对应 passed 状态或 failed）。它不认证业务阶段通过：必须已有目标 QA5-MERGE，发现非空 transaction identity 立即拒绝，要求先由原 delivery-cold 恢复；不会登记规则、提交或消费请求。本阶段正常退出后归档 visual owner 并归还原 owner，使 hot→cold 恢复归属保持；关闭或归属不确定则保留现场。原 hot/cold 门禁保持。result 和截图使用独立的 `qualification-delivery-visual-result.json`、`delivery-visual-*`，原失败证据保留。阶段只读取目标表及拍摄明暗 1120/692 截图，并比较业务快照不变。视觉回归把实际 iframe 高度测量调整到原失败的 596px；记录表 top/bottom/height、iframe/DPR/scrollTop、祖先裁剪和宿主/插件 computed 字体到 `delivery-visual-measurements.json`。表格明确向视口内定位并保留 top ≥ 0、bottom ≤ clientHeight 的零容差断言；不增高视口或用重试掩盖失败。

~~~powershell
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase delivery-visual
~~~

热跑通过正式 UI 创建独立项目、包件、物料、两份确认义务和计划10，真实保存指令10及两个日期的8+2；显式多源2+8合成10得102.22，单源10拆2+8得102.21；同单五用途及原交付退回；执行4后转移6并关闭；实际超发5只分配2，原生拒绝时保留输入，成功后重复点击不再新建。所有只读回查先用公开 schema 的 canonical 字段ID翻译物理 query 键，拒绝截断，核对真实SDK applied回执。

最后一笔未知价格实际在真实 applied 回执到达、SDK消费前由已注册只读 observer 的 debugger 暂停，然后经 owned 控制正常关闭 Host。冷进程恢复相同 workspace UUID、原 requestId 与同一 changeSetId，禁止重提交，再核原 canonical/金额/日期/null和免费0；冷跑没有业务写入步骤。热/冷均对单据列表（展开已保存的 QA5-MERGE 一条真实行及两条来源分配）和空编辑表单的浅色、深色及真实 iframe 1120/692px 测量截图，不把 top viewport 当 iframe 宽度。查看已确认明细不产生业务写入；编辑表单截图只覆盖空表单外壳。

脚本未运行前不算任何真实 Host 证据。当前 Host 没有第二业务应用窗口入口，因此双业务窗口 UI 竞争列为未验；正式声明的真实 PocketBase 双preview竞争、原生单表守卫及拒绝不落部分事实通过 `node tests/run-authority-probe.mjs --delivery` 独立验证。applied后查询刷新失败由插件UI行为回归覆盖，未伪造SDK响应来制造宿主故障。

交付正式 probe 还会在原生草稿行/来源写入用户扩展与头备注，再将真实 canonical 核心字段和宿主 digest 交给 Node 的实际插件命令生成差量计划，验证普通保存、编辑确认和退回草稿引用的持久保全。运行器自动传入同一 Node 可执行路径；编译 probe 不等于运行这些业务断言。已保存明细在 UI 合拆时会明确拒绝以保留扩展和外部引用，当前热跑的合拆均在保存前完成。

`--delivery` 显式使用 Go 测试总预算 `-timeout 30m`。这是根据正式全量场景超过 Go 默认10分钟总预算的实际记录调整；没有跳过场景或降低断言，`--planning` 和原范围 probe 保留原预算。稳定草稿 probe 另在主数据单位改为箱后核对保存/确认仍保留原行件；正式验收须绑定最终固定平台的实际运行证据，编译不算通过。

~~~powershell
node --check tests/e2e/delivery-flow.mjs
node --check tests/e2e/run.mjs
node --test tests/e2e/qualification.test.mjs tests/e2e/delivery-flow.test.mjs
powershell.exe -NoProfile -File tests/e2e/check-qualification-driver.ps1
~~~

## 开票资格（invoice）

SDK/CLI/Host 须使用同一固定平台提交，并支持 `settlementBalance.scopeDimensions`。运行本资格前须先把正式 0.5.0 插件候选提交为正式 Git 源码，脚本读取提交中的 manifest。旧包使用交付基线（0.4.0、model3、33 实体、155 规则、40 decimals）。invoice 候选须为 0.5.0、model4、40 实体、事务声明 v6、192 规则、65 decimals，规则数已达宿主上限。每次资格从固定 0.4.0 基线和独立的合成工作区开始。若工作区已经登记旧 0.5.0 开发候选，保留现场并用新的资格运行验证正式升级。planning/delivery 的 decimal 上限为 64，候选分别固定正式 0.3.0 和 0.4.0。

~~~powershell
node tests/e2e/prepare-qualification.mjs --invoice
node tests/e2e/qualification.mjs .ai-flow/runtime/task6-qualification/input.json
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelUpgrade -Qualification .ai-flow/runtime/task6-qualification/input.json
~~~

此命令分别新建 fresh / upgrade 两个 owned run。upgrade 先通过正式0.4 UI保存旧项目、原始 null/text、计划、条款（含质保/保函）、实际交付的未知价与免费0，再保存 Host 用户改名/扩展；升级和冷重开逐表对照33张旧表全部原字段、原值与 canonical，不重建同名空工作区。每次完整建模与规则确认沿用原生逐属性核对及实际 schema 回读；不能只核数量。

资格流程的普通 Host 操作不假设初始桌面宽度：Host 工作区在 899px CSS 断点以下隐藏侧栏并显示工具栏 `compact-table-switcher` 紧凑表切换器（与侧栏同一 `selectTable` 正式路径），脚本按当前 Host 窗口实际可见的入口选表，不强点隐藏元素、不注入 CSS、不调整操作视口。这与 cold/visual 阶段既有的实际 iframe 1120/692×596 独立视觉断言合同（只调顶层 viewport）互不替代：视口仿真只服务插件 iframe 视觉截图，不声称修复物理屏幕可用性，也不改变上述操作路径。

每个 run 的业务顺序为：

~~~text
fresh/upgrade → 对应 cold
→ invoice-hot → invoice-cold
→ invoice-allocation-hot → invoice-allocation-cold
→ invoice-correction-hot → invoice-correction-cold
~~~

三个 hot 末尾分别在真实原票登记、归属、更正的 applied 回执到达 SDK 消费前暂停 observer，再正常关闭本次 owned Host。对应 cold 仅查询原 request：必须有原始 pending identity、同 workspace UUID、相同 changeSetId 与完整 canonical，提交按钮禁用；不是空 pending 就算恢复，也不重提交。其余业务事实与热跑快照精确对照，允许变化的行限于实际 receipt 声明。拒绝、观察不到回执、前序失败、归属或输入不符都保留现场并停止。

业务通过正式 UI 保存 A10 与 A2+A8、不同真实行组合、一申请两票、同合同跨包件/申请、非零税额守恒、10/100 对10/99.99差异、部分执行关闭、无申请/未映射/缺原蓝/超限真实红票待核对、红申请与真实红票共同预算、正常数量红冲与价格折让数量效果0、缺通知依据草稿、未知与免费0、原生拒绝保留输入、有依据更正保留原票身份。脚本不会把通知重算成真实票面。

cold 以及 hot 中断前对真实已保存列表、明细、编辑草稿拍摄明暗两主题、实际 iframe 1120/692×596px，保留 measurements JSON 和截图；只调顶层 viewport（CDP 连接的 WebView2 页面没有 Playwright 配置 viewport，按实测 innerWidth/innerHeight 与插件 iframe 实际尺寸的差量收敛），不注入 CSS、不伪造 SDK 响应。检查页面横向溢出、明细可见、数字不断行、首错焦点与保留草稿。最终成功后可独立只读视觉重开：

~~~powershell
$inputFile='.ai-flow/runtime/task6-qualification/input.json'
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $inputFile -ResumeRun $runId -QualificationPhase invoice-visual
~~~

visual 只接受同一输入的成功 invoice-correction-cold 前序，且不得有未决请求；截图前后业务快照不变，正常退出后归还原 owner 元数据。任一阶段都可用同名 `-QualificationPhase` 精确运行；失败不自动重放 hot，也不把旧 Task5 的证据标为 Task6 通过。

~~~powershell
node --check tests/e2e/invoice-flow.mjs
node --check tests/e2e/upgrade-qualification.mjs
node --check tests/e2e/run.mjs
node --test tests/e2e/qualification.test.mjs tests/e2e/invoice-flow.test.mjs tests/e2e/delivery-flow.test.mjs
powershell.exe -NoProfile -File tests/e2e/check-invoice-driver.ps1
~~~

这些只验证脚本语法、精确分配/冷恢复证据判断及真实 PowerShell 前序守卫，均不认证 Host 业务通过。正式规则的并发与原生直接修改/旧依据/history restore 拒绝由独立真实 PocketBase/Host 权威探针覆盖；当前宿主没有第二业务窗口，脚本不假装实现双 Host 业务窗口竞争。更正 E2E核同 canonical、同更正 changeSet回执与新增依据关系，完整历史原值/新值的权威审计仍须结合该探针证据验收。

Task6 冷恢复补充：每个 hot checkpoint 独立保存本次业务意图（登记1件/10元原票、指定项目归属、仅日期与新增依据更正）及真实 prepared 的精确 table/id/operation 边界。cold 必须逐字段核对新票面/归属/依据，不能仅凭回执 ID 存在或金额守恒通过；未列入意图的原字段不得变化。三次 cold 均沿用资格阶段的 capture，核对 Task5 全部33表的原 schema、所有原行和用户扩展；允许独立新业务行，原交付、条款、计划、null/text与用户改名/扩展值持续保持。

### Task6 正式 manifest PocketBase 探针

~~~powershell
node --test tests/authority-invoice.test.mjs
node tests/run-authority-probe.mjs --invoice
# 可按 Go 测试名筛选；不接受业务工作区路径
node tests/run-authority-probe.mjs --invoice '^TestPMVTInvoiceRedCompetition$'
~~~

`--invoice` 只读取仓库正式 `plugin/manifest.json`，先核对正式开票或报表模型的准确版本和数量、完整规则及 N6/N7 声明，再通过现有 overlay 运行临时 PocketBase。它复用 planningAuthorityFixture、deliveryProbe native/digest helper 和 transactionBusinessSnapshot；不接受 ignored candidate 或外部业务路径，不修改平台源码。

探针覆盖无申请/未映射/缺原蓝原票、通知10/100对实际10/99.99、红申请双preview竞争及实际结转、混合红因共用量/净/税/总预算、原request只查询、原生直接更改与history restore拒绝、有依据原票更正同changeSet及before/after审计、归属新增/有依据修改/删除、旧依据复用拒绝、N6判别/FK和N7同票/跨票/原蓝related/reference合同，以及红归属项目／包件与原蓝冲突、同一条列批来源跨包件冲突和逐条合法跨包件来源。所有拒绝均核业务行、revision与审计快照不变。

支持正式 0.5.0/model4/40 实体/v6/192 规则/65 decimal，以及 0.6.0/model5/44 实体/v7/202 规则/67 decimal。旧 0.4.0 或规则声明不符时，探针在创建 overlay 和运行 PocketBase 前返回 `WAITING_DEPENDENCY`。使用正式固定宿主复验红申请先确认与原蓝先更正两种提交时序，并核对关闭记录、原申请范围和已有实际红票归属。真实临时 PocketBase 探针与完整 Host 资格以正式提交的运行输出为准。
## 报表与预算

使用 `--overview` 的报表样本，热开与冷重开在建档中输入「合成图号」找到 QA7-A。计划、指令、实际交付、申请与真实票面按同一图号筛选后选择原物料。核对回车不默选、无匹配时保留已选项及清除后返回焦点。窄屏核对真实控件位置，保留 `material-search-*.json` 和截图。用保存后的 `reports-seed.json` 与冷开原表核对同一身份、用量、客户码及原票面内容。

以已提交的模型 v5 候选和 0.5.0 正式版本建立两个安装包。新装与升级各自使用独立合成工作区，均执行报表热跑和关闭后的冷重开。

```powershell
node tests/e2e/prepare-qualification.mjs --reports
$inputFile = '.ai-flow/runtime/task7-qualification/input.json'
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelUpgrade -Qualification $inputFile
```

热跑在正式界面录入合成事实，生成 T01 至 T06，核对预算冻结、受控保存及归档回执。冷重开在同一工作区检索原件，与首次保存的文件逐字节比对，再从冻结数据生成新的文件。报表阶段用独立数据根和真实原生文件选择器；文件只保存在该 run 的 controls 目录。新装和升级初始阶段仍使用既有合成安装控制文件。

另在 overview 的 reports-hot/cold 中，对同一合成项目选 QA7预算乙，把 12 月 r2 的两行起草为次年 1 月 r1。核对原依据、明确填新截至日、整批说明和销售例外，一次确认并按真实回执比对两条预计。冷开查看 T06 的 103.45 与 50.00，旧月两版和归档原件继续逐项核实。证据见 `budget-source.png`、`budget-next-month.json`、`budget-january.png`、`budget-january-cold.png`。另用 `node tests/run-authority-probe.mjs --reports '^TestPMVTReportsNextMonthConflict$'` 核对同一目标月和版本的并发预览不能重复提交。

`--reports` 固定使用 0.6.0 候选。验证当前提交的冻结原件保护，使用 `--overview` 准备候选包，在同一合成工作区依次运行升级、冷重开、报表热跑和报表冷重开。报表热跑会在宿主拒绝归档后检查默认焦点、Escape 保留原件和重新归档，并在另一冻结版本上明确放弃原件，核对新文件句柄与原冻结记录。

```powershell
node tests/e2e/prepare-qualification.mjs --overview
if ($LASTEXITCODE -ne 0) { throw '准备候选包失败' }
$qualification = '.ai-flow/runtime/task8-qualification/input.json'
$runId = [guid]::NewGuid().ToString('N')
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $qualification -QualificationPhase upgrade -QualificationRunId $runId
foreach ($phase in 'upgrade-cold', 'reports-hot', 'reports-cold') {
  if ($LASTEXITCODE -ne 0) { throw "请检查合成运行 $runId 中上一阶段的证据" }
  powershell.exe -NoProfile -File scripts/run-e2e.ps1 -Qualification $qualification -QualificationPhase $phase -ResumeRun $runId
}
if ($LASTEXITCODE -ne 0) { throw "报表冷重开失败，请检查合成运行 $runId" }
```

## 总览与 Goal 组合验收

### 保存前核对建档与条款

使用同一个 `--overview` 正式候选。升级流程在已保存物料的改名预览中检查将保存的字段和真实计划。冷重开核验同一请求，要求手动刷新，随后明确放弃并比对原始数据。报表热跑按原先项目和包件编号验收建档，核对显式清空、普通条款草稿和确认。额外预览同一普通草稿编辑后的特殊条款，检查五段基数及比例、最后一段到期 0 天与保函替代、确认计划结束的草稿。两笔特殊预览都放弃，按原记录重新读回，再正式确认普通条款。

在 QA7-P 项目下查找原包件 QA7-PKG，再分别验证取消和保存。新包件 QA8-PKG2 沿用原总览样本，按项目编号、名称和宿主 ID 核对表单、实际预览、回执及原表。冷重开后从同一项目返回两条归属，检验另一个项目隔离、清除搜索、键盘、窄屏与返回原项目，证据为 `project-packages-*.json` 和同名截图。

以正式 0.6.0 包作为升级来源。在新装工作区依次运行物料计划、交付、开票及原请求恢复、报表和总览。在升级工作区核对已有数据与用户扩展，再验证报表和总览。每一阶段读取同一工作区的前序结果。

~~~powershell
node tests/e2e/prepare-qualification.mjs --overview
$qualificationFile = '.ai-flow/runtime/task8-qualification/input.json'
powershell.exe -NoProfile -File scripts/run-e2e.ps1 -ModelUpgrade -Qualification $qualificationFile
node tests/run-authority-probe.mjs --followup
~~~

使用 `node tests/run-authority-probe.mjs --followup` 在临时 PocketBase 工作区验证同一提醒并发跟进、来源冻结和关闭结果冻结。此探针使用与桌面资格验证相同的正式模型。

### 粘贴物料清单（普通新装）

`--overview` 的 `fresh`、`fresh-cold` 默认用一条现存物料和 30 行制表符文本，检查已有重号、窄屏键盘定位、修改、放弃后恢复、重新预览、单请求提交和后续新建普通项目。按各行编号、名称、空规格、单位和回执 ID 核对宿主原值。再留一行待确认清单，冷重开查询原请求、刷新预览、核对实际内容并放弃。证据见该运行的 `material-list-*.json`、`material-batch-applied.json` 和相应截图。

使用 `node tests/run-authority-probe.mjs --planning '^TestPMVTMaterialBatch(Capacity)?$'`，从插件取得真实计划，在临时 PocketBase 中验证预览后重号整笔拒绝、修正后 30 行一次提交、按原请求恢复回执。容量用例以 4500 条合成历史核对当前规则投影，先检查插件会拦住 600 行，再实际新增 30 行和一个普通项目。只针对本插件声明可见的数据。

### 仪表盘首屏与键盘核对

在 `overview-hot` 和 `overview-cold` 首次从项目总览切入仪表盘，先记录 `dashboard-first-{light,dark}.json` 和同名截图，不预先滚动或折叠。核对有效范围、期间、截至日、可见的交付数值与单位、筛选、查单及待处理提醒入口。`dashboard-selected-{light,dark}` 使用已核对原行的 QA7-P / QA7-PKG / QA7-A，实际交付 3 件。`dashboard-narrow.json` 记录半宽布局，另核实 200% 视觉缩放与键盘焦点。`readback` 在同源合成快照再次记录 `dashboard-first`，核对往返前后读取版本和 40 个来源。

### 大工作区完整分页（独立新装）

使用 `--overview` 准备正式包后，可只为同一个全新资格工作区的 `fresh`、`fresh-cold` 两次调用设置 `PMVT_LARGE_WORKSPACE=1`。此专用样本会改变物料总数，单独运行，不接续其他阶段。普通运行不设置该变量。热启动在真实界面启用完整分页，逐条录入 18 条合法长规格，使普通物料快照达到字节上限。用键盘切换、重读并核对完整规格，再通过正式预览保存一条普通物料。冷开核对默认模式和超限，在一半宽度的真实 WebView2 布局中用 Tab 和 Enter 重新启用，再核对两条记录的原 ID。查看运行目录的 `large-hot*.png`、`large-cold*.png` 和 `large-saved.json`。

大行数边界另用 `node tests/run-authority-probe.mjs --planning '^TestPMVTLargeWorkspace$'`。该用例在临时 PocketBase 写入 4500 + 30 条合成物料，核对全字段快照的容量错误、分页读到的值与保存时的 ID、行守卫和读取前后的版本向量。具体触发超限的记录数随内容变化。

## 总览性能回归

输入使用已冷关闭的合成报表资格工作区。基线和候选从同一合成工作区分别复制，安装各自正式打包的离线包，并在真实 Host 完成已有模型的授权映射。两个快照保存在本工作树的 `.ai-flow/runtime/`，目录均以 `local-data` 结尾，且保留同一资格生成的 `reports-seed.json`。性能脚本验证合成工作区身份，锁定源快照，复制其应用数据到独立 run，并仅重定向副本的工作区路径。

~~~powershell
$seed = '.ai-flow/runtime/e2e/<reports-run-id>/reports-seed.json'
$baseline = '.ai-flow/runtime/overview-perf/baseline/local-data'
$candidate = '.ai-flow/runtime/overview-perf/candidate/local-data'

powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $baseline -Variant baseline -Driver native
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $candidate -Variant candidate -Driver native
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $baseline -Variant baseline -Driver detached-save
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $candidate -Variant candidate -Driver detached-save
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $baseline -Variant baseline
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $candidate -Variant candidate
~~~

### 预热包（manifest.compatibility.surfaceLifecycle）的同入口测量

同一个默认 Playwright/CDP 入口（上例最后一行）对预热包自动切换读法：用户点“运行”时宿主提升后台预热帧，应用自行选中“项目总览”并以正式读取复用预备，没有导航点击可做起点，改以主页面“运行”点击时刻计时。`overview-perf-result.json` 的 `measurements.open`：`autoLanded: true`，`readMs` = 运行点击 → read-1 正式总览完成，`observedUsableMs` = 运行点击 → 页面可操作；复用预备时 `counters` = 完整读取 0 / 版本复用 40 / 批量核验 1（`sdk.reusedPreparation: true`）。前台从点击前开始观测，恰一次 `data.versions`，`snapshot.open` 和 `data.query` 均为 0。后台开始、完成和耗时由页面标准测量记录。旁听在准备开始前已接入时，验证恰一次打开快照、按批读完并释放；接入较晚时，`background.coverage` 为 `partial`，`observed` 仅包含接入后看到的回执，接入前的调用次数未知。旧包（无该兼容声明）保持原导航点击读法不变。

早点击与固定旧宿主 ff6300bf：凡是 SDK 确认前台的打开都以总览落地——预热未完成时用户点击，宿主淘汰未就绪的隐藏帧、新开可见帧并直接通告前台（这一帧从未观测过 background），应用真实冷读而不是等用户再点一次；旧宿主的 `context.read` 已受支持但没有 `surfacePhase`、从不通告生命周期，SDK 归一化为前台，同样直接进总览（公开 SDK 无法区分，也不按相位猜）。驱动按实际落地分流：先等状态区初始化提示（`manager.ts initialized`）再看标题，自动落地不论复用或冷读都以“运行”点击计时（没有导航点击）；`counters.fullReads === 0` 才断言复用预备，否则按 0 预备冷读断言——快照宿主：恰一次 `snapshot.open` + 续读 + `release`、`data.versions` 0、不逐表 query；版本宿主：`snapshot.open` 明确 `plugin_api_unsupported` → `data.versions` 2 次 + 全部来源读行页。只有真正手动启动（宿主缺能力 `plugin_api_unsupported` → 仪表盘，`autoLanded: false`）才等用户点“项目总览”，不靠等待 read-1 超时区分。

### 查单与普通业务导航冷开复核

使用同一正式候选已经完成总览冷重开的合成运行，驱动在独立副本中打开应用，用含首尾空格的小写单号查找 `QA7-REQUEST`，按回车打开原申请并返回。断言原始记录 ID、焦点、当前请求为空和全部来源版本不变。此流程不重放建档或保存，不出具性能结论。结果为 `passed-overview-readback`，见 `overview-perf-result.json` 中的 `measurements.documentLookup`。随后选择首版预算，从普通导航查看真实票面、已确认交付和包件计划来源。返回仪表盘核对预算版本后切回「全部」，确认没有新请求，40 个来源版本不变。正常授权下的结果记在 `measurements.authorizedNavigation`。拒读与绑定失效由真实插件配合合成宿主回复覆盖。

该只读复核还会在两个包件都已办理交付的项目中，按规格查找只在第二个包件确认的物料。搜索时项目仍为 5 件，选择 QA8-B 后为 1 件，选择 QA7-A 为 4 件，缩至 QA7-PKG 后为 3 件，清除筛选后恢复 5 件。全程沿用同一次读取，结果见 `measurements.materialScope` 和 `material-readback.png`。

使用 `--overview` 准备当前候选时，报表热跑会把 QA7-INS 草稿日期从 12 月 30 日改为 12 月 29 日，实际下达日仍用 12 月 30 日。从下达 6 件、实交 3 件的指令中取剩余 3 件里的 1 件，另存 QA90-DRAFT 交付草稿，更新日期并验证原单和指令来源。实际交付仍为 3 件。冷重开从列表载入这份登记草稿，检查日期与编辑类型，验证取消保留、明确放弃后能切换到空白指令。独立只读复核另从查单进入，见 `measurements.draftMode` 和 `draft-mode-readback.png`。

在 `--overview` 升级阶段，用正式包选中原有 QA-QUAL-MATERIAL 并预览改名，不确认。冷重开后核验同一请求，读取宿主原计划，刷新预览，确认版本已递增且操作和原并发守卫未变。选择放弃，复读原始记录和所有原字段，见 `catalog-preview-cold.json` 和 `catalog-preview-cold.png`。

在总览冷重开后的独立只读副本中，打开「项目与合同」，按编号查已保存的 QA7-A，核对名称、规格与单位。临时改名称并填条款备注。填入共同基数 700，切换到阶段独立基数，单独把第四段改为 900。更新可选资料、回看既有五阶段条款和取消放弃时，核对草稿第三段 210.00、第四段 135.00 与历史金额相互独立。再明确放弃两份输入。金额见 `catalog-stages.png`。重选物料后应显示原名，切回项目并返回仪表盘，40 个来源版本不变。结果见 `measurements.catalogRead` 和 `catalog-history.png`。正常保存由前面的正式建档及条款流程完成。在报表建档中，另将 QA7-P 的客户显式选为未知，核对同一项目的实际预览为清空客户和原行守卫。放弃预览后原输入仍在，明确放弃编辑、重读原始数据，QA7-C 关联保持不变，见 `catalog-optional-customer.json`。另在已保存的 QA7-PKG 条款草稿上，选择无依据，核对只有一次指向原草稿的更新，依据为 null，不能正式确认。放弃预览后重读，原始引用仍为 QA7-AGR。重选该合同后完成正式确认并核对版本引用，见 `catalog-optional-basis.json` 和 `reports-seed.json`。在清空客户、初次保存条款草稿的两个预览中，分别核对反向更新 QA7-C 和 QA7-PKG 的行守卫。按同一请求刷新，原计划及每条直接、关联变更完全一致，前者放弃、后者继续确认。见 `catalog-effect-customer.json` 和 `catalog-effect-draft.json`。不可用引用、拒读、旧回调和恢复边界用真实插件搭配合成回复验证。

开票合并回归在正式 overview 的 reports-hot 中使用 QA7-AGR 和 QA7-A。首行按映射带入 QA7-MAPPED，次行清空后手填同码，改选首行编辑再合并 2 件和 3 件。清空合同、选择原合同，分别核对合计 5 件、表内及编辑中的客户码、人工复核提示。放弃本次编辑，复核申请表原记录不变、无待提交请求，再继续原有开票流程。运行证据见 `invoice-merged-code.json` 和 `invoice-merged-code.png`。

总览热开和冷重开会按原交付单、实票、来源及分配的 ID 核对数量。QA7-A 在 12 月 30 日只有指令，累计实际为 0。31 日交付 3 件、实票 1 件、申请剩余 0 件。将统计期间移到一月，两边仍相差 2 件。用键盘从差异明细分别打开原单，返回原筛选与焦点。增加 QA8-PKG2 后同项目两种物料各自计数，检查窄屏核对和业务版本未变。证据保存在该次运行的 `comparison-{hot,after,cold,narrow}.json` 和对应截图。

~~~powershell
$run = ".ai-flow/runtime/e2e/$runId"
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed "$run/reports-seed.json" -Snapshot "$run/local-data" -Variant candidate -Driver readback
~~~

### 预热门禁：`-Driver prewarm`（公开 WPF 验收入口）

~~~powershell
$candidate = '.ai-flow/runtime/overview-perf/candidate/local-data'
powershell.exe -NoProfile -File tests/e2e/overview-perf.ps1 -ReportsSeed $seed -Snapshot $candidate -Variant candidate -Driver prewarm
~~~

只针对预热候选包 + 预热宿主，走已有正常入口（插件中心 → 候选包 → “运行”），不跑 UIA 原生测量，也不做保存回执；成功状态 `passed-overview-prewarm`，证据在 `overview-perf-result.json` 的 `measurements`（`mode: playwright-cdp-prewarm`）。Q 自动恢复的合成工作区意味着 Playwright 连接时主窗口与后台帧可能早已存在，而 `addInitScript` 不会附着现有文档，所以证据不以旁听为前提：

- 后台预备：以帧内冷启标准 `performance.measure("pmvt.project-manager/overview-prewarm")` 为准（不依赖旁听是否挂上），`background.prepareMs` = 整段后台成功耗时（启动预备 → 释放完整快照），`launchToPreparationStartMs` / `launchToPreparationCompleteMs` 以宿主进程启动为起点；只有 `-incomplete` 或没有任何测量直接失败（前台只会冷读，不是预热验收）。
- 打开前：平台表页从正常入口选中 projects 表，`.tabulator-col` 真实命中测试（trial，不写入）→ `host.launchToGridActionableMs`；后台帧必须 `visibility: hidden`、`data-surface-phase=background`、`aria-hidden=true` 且 `document.activeElement` 不是 IFRAME（`host.gridActionableBeforeOpen / backgroundFrameHidden / focusNotStolen`）。
- 打开：主页面捕获阶段记录“运行”的精确点击时刻，预热帧原地提升（帧内标记校验 `open.promotedInPlace`）→ `open.readMs`（点击 → read-1 正式读取）、`open.interactiveMs`（点击 → 帧内观察器首次看到读取版本已发布、刷新可用且有布局、工作区不忙）、`open.observedUsableMs`（点击 → Playwright 观察到）。前台核对 40 向量（`open.sources`）、`0 重读`（`counters` = 完整读取 0 / 复用 40 / 批量核验 1 / 逐表 0）、30 个指标卡（`#ov-metrics[data-state=ready]`，每张 `data-state` ∈ value / zero / unknown；设置 `PMVT_QA_OVERVIEW_METRICS=<json>` 可与固定预期深比较）；点击后窗口 `open.sdk` 必须恰一次 `data.versions`、不开快照、不逐表 query、不建 dataset。
- 测量边界如实记录：旁听覆盖范围 `background.wire.coverage` ∈ `from-document-start` / `from-attach-before-prepare`（这两种才断言后台 snapshot.open / readBatch / release 次数）/ `from-attach-after-prepare-start`（挂上前的回执不可知：`background.wire.mix = null`、`releaseObserved = null`，只以标准测量为准）；`hostWorkspaceActiveAt` 取宿主跟踪日志的 `workspace.activation.activation.completed`，缺失记 null；连接时工作区已打开则 `workspaceOpenObservedAt` 为 null。所有未观察到的边界都列在 `boundaries.notObserved`，不假定为 0。

无 CDP 的 UI Automation 运行使用实际窗口按钮和读取状态计时。结果文件 `overview-perf-native-result.json` 记录第一次打开总览、显式刷新、完成时显示的新读版本及 40 个来源，以及再次观察到刷新按钮可操作的时间上界。顺序运行基线和候选，比较相同驱动的 `readMs`。预热包被打开时应用可能已自行进入“项目总览”（read-1 早于脚本切换页面的点击，再点一次只是空操作，等不到新的 read-1 会一直等到超时），`Measure-Read` 先看该页是否已选中：已选中则不再点击（`trigger: auto-landing`，以打开应用的点击时刻为起点），否则照常点击（`trigger: toggle`）；陈旧保护不变。

两个原生测量模式都在启动前从 Host 已登记的活动离线包核对版本和基线或候选的应用资产特征。`detached-save` 要求两个快照都含 QA7-PKG 的原合成验收日期及依据；Playwright 准备阶段的保存前读版本记为 `read-N`（从设置返回时须比先前多一次，自动落地可为 read-2），原生复核期望保存后回到总览的下一读 = N + 2。Playwright 在真实总览准备成对清除这两个字段的预览，然后断开连接并退出。原生驱动核对同一 requestId 和专属环回监听端口无已连接客户端，经精确计划守卫批准，并记录第一次看到已应用、项目总览导航重新可用及返回总览后的下一读版本。监听端口在保存测量期间仍存在。正常冷关后按界面 requestId 只读检查宿主协调器持久回执及唯一审计变更。`hostCommitMs` 表示宿主在事务内记录回执的时间，`observedAppliedMs` 和 `observedUsableMs` 是 UI Automation 观测上界。真实 SDK 到达时间由默认 Playwright 模式采集。

默认 Playwright 运行连接同一固定宿主的 WebView2，输出 `overview-perf-result.json`。它核对完整模型绑定、两次成功读取的 40 个来源 canonical 表与 schema/data 版本、无写入刷新版本不变，以及候选的完整读取、复用、批量核验、逐表回退计数。脚本再按正式表单保存一个合成包件验收里程碑，由既有精确规则和事务原生确认守卫核对并批准，保存延迟分别量到真实 SDK 回执、可见已应用状态、控件恢复和持久字段回读。计时以原生批准按钮调用为起点。回执、实际更新边界、读版本推进和持久字段都需符合预期。基线没有批量统计控件，计数记录为 null。Playwright/CDP 的延迟是辅助数据。

每次运行均保留新 run 目录及真实失败证据，失败后重新排查输入或宿主。脚本不会自动重放已经发出的事务。首次打开与刷新各取单次样本，比较波动时可按上面的配对命令重复获取独立样本。

固定 Host 缺少能在 applied 后稳定中断当前插件实例只读刷新、随后恢复的测试入口。保存成功后刷新失败、旧快照过期、另一份草稿保留与只读重试，均由 `tests/overview-panel.test.mjs` 的面板行为测试覆盖。