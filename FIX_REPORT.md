# 停播留样修复报告（双簧拍音留样台）

日期：2026-12-01　范围：`src/`、`index.html`、`tests/`、`README.md`

## 1. 问题现象

点击「停止试听」时，录音在音频线程里其实已经录满 2 秒，但网页可能提示「本次留样作废」，
录满的 WAV 也不会出现在档案里。任务要求：

1. 停播处理以**实际停播时录下的样点数**为准；录满的留样必须能下载 WAV；
2. 换频清单只列录音中**实际生效**的变化，样点号与 WAV 对得上；
3. 没录满才只作废本次，旧档案照留；
4. 停播和重开都可以先于旧留样归档完成；上一轮晚到的消息只归原留样/原换频记录，
   新一轮的调频、提示、留样照常；
5. 用 Docker Compose 启动并演示「提前停播」与「录满结果迟到时停播并重开」。

## 2. 根因（修复前代码）

旧实现把「是否作废」的判定放在主线程点击处理里，并且只有一个全局 `activeRecord`：

- `stopAudition()` 一点击就把 `activeRecord.cancelled = true`、立即设置
  「未满 2 秒，本次留样作废」文案，随后**同步** `activeRecord = null`、`disconnect()`、
  `ctx.close()`（`src/main.ts` 旧 123–144 行）。
- 若 2 秒恰好在音频线程录满，worklet 已在 `process` 内 `finishRecording(true)` 并按顺序
  发出最后一个 `recchunk` 与 `recdone`；当点击任务先于端口消息任务被调度时，
  主线程已经清空 `activeRecord`，迟到的 `recdone/recchunk` 被
  `if (activeRecord && activeRecord.id === ...)` 直接丢弃 —— 录满的留样既不归档也无 WAV，
  状态却已报作废。
- 只有一个全局 `ctx/workletNode/activeRecord/sessionLog` 处理器，停止后立刻重开时，
  旧节点晚到的 `freqchange`（帧号属于旧上下文）可能被挂到新记录上，造成跨轮次污染；
  `eventSeq` 每轮归零，流水序号重复。
- 留样事件只做了下界过滤 `evt.frame >= startFrame`，没有上界，也没有在终稿时按
  「实际帧数」收敛区间；`startFrame` 初值为 0、依赖异步 `recording` 消息回填，
  迟到/竞态下清单与 WAV 长度可能不一致。
- worklet 的 `cancelRecord` 无条件走 `finishRecording(false)`，即使实际已录满也回报取消。

## 3. 修复内容

### 3.1 `src/audio/reed-worklet.js`（音频线程，纯 JS）

- 新增 `stopRecord` 消息处理与 `resolveStop()`：停播核对时**以 `recordedFrames` 为唯一准绳**
  —— `recordedFrames >= recordLength` 走 `finishRecording(true)`（回传 `recdone`，
  `lengthFrames = 实际帧数`，并带 `requestedLength`）；否则走 `finishRecording(false)`
  （回传 `reccancelled`，带 `capturedFrames = 实际样点数` 与 `requestedLength`）。
- 保留 `cancelRecord` 作为同义别名，同样按实际录点判定（不再无条件报取消）。
- 录满自动完成后 `recording=false、recordId=0`，此后到达的 `stopRecord/cancelRecord`
  被守卫忽略，天然保证一个记录只有一个终态、不会重复结局。
- 取消时丢弃未成块尾部缓冲并重建 chunk；`startRecord` 重置 chunk，避免跨记录串样。

### 3.2 `src/main.ts`（主线程状态机重写）

- **轮次（Round）隔离**：每次 `startAudition()` 生成 `roundId`、独立
  `AudioContext/AudioWorkletNode`，并把 `node.port.onmessage` 绑定到该轮的闭包处理器
  `handleWorkletMessage(round, msg)`。旧轮晚到的消息只进入旧 `Round.records`，
  物理上不可能写入新轮记录；全局流水 `sessionLog` 每条带 `roundId`，序号 `eventSeq`
  跨轮单调递增。
- **记录注册表与延迟终稿**：每个 `RecordState` 有
  `phase: recording → finishing → archived/voided`，保存在 `round.records` 中；
  停止时只把在途记录置为 `finishing`、发 `stopRecord`、显示「正在按实际录点核对」，
  **不再提前下作废结论、不再立即清空记录**；`recdone/reccancelled` 按 `id` 归位后才
  归档或作废。旧轮音频图在结局归位后才 `teardownRound()`（另有 10 s 看门狗兜底关闭），
  因此「停播 + 重开先于旧留样归档」完全成立。
- **以实际帧数为准归档**：`recdone.lengthFrames` 作为 WAV 帧数；分块合并后
  `encodeWav(merged.subarray(0, lengthFrames), sampleRate)`，生成 blob 与下载链接，
  推入全局 `archive` 并渲染卡片。
- **清单精确过滤与样点号对齐**：终稿时只保留候选事件中
  `startFrame ≤ frame < startFrame + lengthFrames` 且确有 worklet `freqchange`
  回执的变化，`sampleIndex = frame − startFrame`（事件帧即新频率第一帧的全局帧号，
  与 WAV 第 0 帧同坐标系），按帧排序。录音前/录音结束后的换频不进清单；
  样点号越界在测试中逐一断言。
- **提示归属**：`freqchange` 的状态文案与归档/作废文案只在
  `currentRound === round`（或已停止且未重开）时写 `#statusLine`；新一轮进行中旧结果
  只更新档案卡片，不覆盖新一轮提示。
- **作废语义**：`reccancelled` 时 `phase=voided`、清空 `chunks`（不编码 WAV、不进 archive），
  状态行给出 `留样 #id（第 N 轮）作废：实际 captured/requested 帧`；旧 archive 与
  sessionLog 原样保留。
- **测试接缝**（与原有 `window.__app` 同性质，不影响使用）：
  `getState()` 增加 `rounds`（每轮每条记录的相位/帧数/候选数等）；
  新增 `getWavById(id)`、`getRounds()`、`holdRound(roundId, hold)` ——
  挂起时该轮 worklet→主线程消息在页面内排队，释放时按到达顺序补分发，
  用于确定性复现「录满结果迟到」。

### 3.3 `index.html` / `src/style.css`

- 实时换频表由 4 列改为 5 列，新增「轮次」列（空态 `colspan=5`），标题改为
  「全部轮次换频记录（实时，按试听轮次归属）」并补充迟到消息归属说明。
- 副标题与记录按钮文案改为新停播语义（`留样进行中…（停止时按实际录点核对）`）。
- 新增 `.round-tag` 轮次徽标样式；档案卡片带 `data-sample-id/data-round-id` 便于自动化核对。

### 3.4 `tests/race.mjs`（新增，444 行）

竞态专项演示/回归脚本，3 组场景共 94 项断言，全部通过（见第 5 节）。
原有 `tests/e2e.mjs` 未改逻辑，在修复后的构建上同样全绿。

## 4. 核对与试跑环境

- 工具链：Node v22.23.4、npm 10.9.9；根目录 `npm install`（lockfile 与基线一致，
  `npm ci --dry-run` 通过）；`tests/` 安装 Playwright 1.49.1 + Chromium 131（build 1148）。
  本沙箱无 root，Chromium 缺失的系统库以 `apt-get download` 方式取 Debian bookworm 包
  解到 `/tmp/chrome-libs`，运行时 `LD_LIBRARY_PATH` 注入（仅验证环境，不在仓库内）；
  另装文泉驿微米黑到用户字体目录以便截图显示中文。
- 构建：`npm run build`（`tsc --noEmit` 严格模式 + `vite build`）退出码 0；
  worklet 仍以纯 JS 原样输出为 `dist/assets/reed-worklet-U49eikTQ.js`（含
  `registerProcessor`，未被转译），主包引用该哈希资源。
- 站点：
  - `npm run preview`（Vite 预览，127.0.0.1:8000）；
  - 另用用户态解压的 nginx 以**仓库 `nginx.conf` 的同一 server 规则**
    （SPA `try_files`、`/assets/` immutable 缓存、gzip）监听 **127.0.0.1:8080**
    托管 `dist`（`nginx -t` 通过；`/` 200 text/html、worklet 200 application/javascript、
    深路径回退 200、资源 `Cache-Control: public, immutable`）——与 Docker Compose
    映射的 8080 运行路径等价。

## 5. 实测结果

### 5.1 原有端到端 `tests/e2e.mjs`（含 WAV 逐点重算）

- 对 preview:8000：**全部断言通过**。关键数据：AudioContext 44100 Hz；
  留样 #1 = 88200 帧（2.000 s）/176444 字节；录音内 452 Hz 事件
  `WAV 样点号 24192 (0.5486 s)`；独立重放波形比对 2684 点、最大误差 `6.04e-5`
  （容差 2/32768）；换频处相位连续；峰值 0.9999 无削波。
  提前停止第二段时回报 `27264/88200` 帧并正确作废，旧 WAV 仍 176444 字节；
  重开后历史 4 条换频记录保留；无页面 JS 错误。
- 对 nginx:8080（等价 Compose 运行时）：**同样全部断言通过**
  （提前停止回报 `26880/88200` 帧）。

### 5.2 新增竞态演示 `tests/race.mjs`（最终一次按 README 根目录命令
`APP_URL=http://127.0.0.1:8080 node tests/race.mjs` 运行，对应随仓库的
`tests/artifacts/race-report.json` 与截图/WAV；**94 项断言全部通过，退出码 0**）：

- **场景 A 提前停播**：先完成旧留样 #1（88200 帧，含 452 Hz 录音内换频，
  WAV 3697 点逐点重算最大误差 `5.99e-5`，峰值 1.0000）；第二段录约 0.7 s 后停止 →
  记录 #2 终态 `voided`，本次实测实际 **32256/88200** 帧（不同调度轮次会在
  26880–32256 之间，均为真实录点数）；状态行原文
  「留样 #2（第 1 轮）作废：停止时实际只录到 32256/88200 帧（未满 2 秒），
  本次留样丢弃；此前完成的 WAV 档案与全部换频记录照留。」；档案仍只有 #1 卡片，
  旧 WAV 字节数不变、下载名 `reed-beat-sample-1.wav`。
  截图：`race-a2-early-stop.png`；WAV：`race-a-old-sample-1.wav`。
- **场景 B 录满结果迟到 → 停播并重开**（`holdRound(1,true)` 确定性挂起旧轮全部消息；
  真实音频线程录满 2 s 后才点停止）：
  - 停止瞬间状态为「正在按实际录到的样点核对…」，**未提前报作废**；UI 立即切回
    「开始试听」并启动第 2 轮；
  - 第 2 轮调频 447（录音前，正确地**不进入**新清单）、录音中换 449；
    新留样 #2 先归档：88200 帧，清单仅 449 一条（本次运行
    `frame 29568 − startFrame 5248 = 样点 24320`，0.5515 s），
    WAV 3694 点重算最大误差 `5.86e-5`；状态行显示「留样 #2 完成…」；
  - 释放旧轮队列后，旧结果归到**原留样 #1（第 1 轮）**：88200 帧，清单仅
    452 一条，全局流水序号为 3（晚于第 2 轮的 seq 1/2），
    **`样点号严格换算：27264 − 3072 = 24192`（0.5486 s）**；
    其 WAV（`race-late-old-sample-1.wav`）3697 点独立重算最大误差 `5.99e-5`；
  - 交叉隔离断言：#1 清单不含 447/449，#2 清单不含 452；释放后状态行仍是
    「留样 #2 完成…」（旧归档未覆盖新一轮提示）；旧轮 `closed=true`；
    两张卡片下载名分别为 `reed-beat-sample-1.wav` / `reed-beat-sample-2.wav`；
    最终截图 `race-b3-late-result-archived.png` 同时呈现两张卡片与带轮次徽标的流水表。
  - 注：前几轮试跑（同一份修复代码）曾测得 `26496 − 2176 = 24320`、
    A 段 `31744/88200` 等，帧号随调度变化，但区间过滤与样点换算恒成立。
- **场景 C 临界点自然停播压力**：在录音开始后 2010 ms、2060 ms 各停止并循环重开
  （共 2 个循环、3 个轮次），两条记录在本次调度下均在停止前后已录满 →
  均正确归档完整 88200 帧 WAV（`parseWav` 帧数一致、样点号不越界），
  随后重开调频 438 成功；全程无页面 JS 错误。

产物清单（`tests/artifacts/`）：`race-report.json`（含每个场景的结构化结果）、
`race-a1-old-completed.png`、`race-a2-early-stop.png`、
`race-b1-stop-before-restart.png`、`race-b2-new-round-done-old-pending.png`、
`race-b3-late-result-archived.png`、`race-c-natural-timing.png`、
`race-a-old-sample-1.wav`、`race-late-old-sample-1.wav`、
`race-late-new-sample-2.wav`；另刷新了 `demo-screenshot.png` 与基线
`reed-beat-sample-1.wav`。

复现命令（有 Docker 的环境）：

```bash
docker compose up --build -d          # http://localhost:8080
cd tests && npm install && npx playwright install chromium && cd ..
APP_URL=http://localhost:8080 node tests/race.mjs
```

## 6. 余项与环境限制（如实说明）

1. **本沙箱无法实际执行 Docker Compose**：环境内没有 `docker`/`docker compose`  CLI、
   没有 Docker 守护进程或 socket，当前用户非 root（`CapEff=0`），且
   `unshare -Urm` 被禁止（无法跑 rootless daemon）。因此未能在本机跑出
   `docker compose up` 的容器日志。作为等价核对：Dockerfile 的构建命令
   `npm ci`（dry-run 通过、lockfile 未改）与 `npm run build`（tsc + vite，通过）
   均已在本机执行；运行阶段用用户态 nginx 加载仓库 `nginx.conf` 的同一 server 规则
   监听 Compose 映射的 8080 端口托管同一 `dist`，`e2e.mjs` 与 `race.mjs` 均对该
   服务全绿。在具备 Docker 的交付/评分环境按 README 命令即可完整复现。
2. 为运行无头 Chromium，在 `/tmp` 下临时准备了依赖库与中文字体（不在仓库、不进入
   Docker 镜像；容器内只跑 nginx 静态文件，发声与字体均在访问者浏览器侧）。
3. `holdRound` 是自动化专用消息延迟接缝，与既有 `window.__app` 钩子一样仅用于测试；
   正常点击使用的是真实 `stopRecord` 结局路径，场景 C 已对无接缝的自然时序做压力覆盖。
4. 未执行 git commit（用户未要求）；全部改动在工作区，可直接核对/提交。
5. 测试环境 AudioContext 采样率为 44100 Hz（2 s = 88200 帧）；代码与断言均按
   `ctx.sampleRate × 2` 自适应，48 kHz 环境对应 96000 帧，逻辑不变。
