# 手风琴双簧拍音留样台

手风琴维修场景：把调双簧时听到的拍音留给同事复听。网页录入两支簧片的频率，
用 Web Audio 播放**等幅正弦叠音**（`0.5·sin(φA) + 0.5·sin(φB)`，拍频 = 两频之差），
试听中可随时调整其中一支簧片（簧片 B），并把连续 2 秒的实际合成声录成可下载 WAV。

## 功能与规则

- **等幅正弦叠音**：两支簧各占 0.5 振幅，叠加峰值 ≤ 1，不削波。
- **换频相位连续**：频率切换只改变相位增量，相位变量保留 —— 接着原相位发声，无断点。
- **块边界生效 + 精确帧号**：换频在 AudioWorklet 的渲染块边界统一生效，
  事件以工作线程采样帧号打时间戳；录音在同一帧号体系内，因此每个换频在 WAV 中的
  样点号可精确换算（`样点号 = 事件帧号 − 录音起始帧号`）。
- **留样 2 秒**：录的就是送往扬声器的同一批采样（worklet 内同步抓取），
  自动编码为 16-bit PCM 单声道 WAV，页面提供下载链接。
- **录音中可照常调频**：落在录音区间内的换频全部收入该份留样清单（频率 + WAV 样点号）。
- **停播按实际录点核对（修复要点）**：点“停止试听”时不再由主线程预判“一定没录满”。
  工作线程收到 `stopRecord` 后，以**停播瞬间实际录到的样点数**给出权威结局：
  实际录满 2 秒 → 回传 `recdone`（带实际帧数）照常归档为可下载 WAV；
  未满 → 回传 `reccancelled`（带 `capturedFrames`）仅作废本次，状态行显示 `实际/请求帧数`。
  即使 2 秒恰在音频线程录满、`recdone` 与点击竞态或结果消息迟到，已录满的留样也不会被误作废。
- **未录满即作废**：未满 2 秒停止试听，本次留样丢弃（采样分块不编码）；此前完成的 WAV 与全部换频记录照留。
- **轮次隔离、迟到消息归位**：每次“开始试听”都是独立轮次（独立 `AudioContext`/`AudioWorkletNode`
  与帧号体系，消息处理器按轮次闭包绑定）。停止与重开都可以先于旧留样归档完成；
  上一轮晚到的消息只归入原来的留样和换频记录（流水带“第 N 轮”归属），
  新一轮的调频、状态提示与留样照常，旧结果归档不会覆盖新一轮提示。
- **清单只列录音中实际生效的变化**：留样清单在终稿时按录音区间
  `[startFrame, startFrame + 实际帧数)` 过滤候选换频，`WAV 样点号 = 事件帧号 − 录音起始帧号`，
  与 WAV 逐点对应；录音前或录音结束后的换频不进入该份清单。
- 同值重复应用不产生新记录；数字输入（回车）与滑杆（松手）两种调频方式。

## 本地开发

```bash
npm install
npm run dev        # 开发服务器
npm run build      # tsc 类型检查 + Vite 生产构建（输出 dist/）
npm run preview    # 本地预览生产构建
```

## Docker Compose 启动

```bash
docker compose up --build -d
# 浏览器打开 http://localhost:8080
docker compose logs -f
docker compose down
```

多阶段构建：Node 20 构建静态资源 → Nginx 1.27 托管（见 `Dockerfile`、`nginx.conf`）。

### 停播竞态演示与回归（提前停播 / 录满结果迟到后停播并重开）

```bash
cd tests
npm install            # 安装 playwright（已在 tests/package.json 声明）
npx playwright install chromium
cd ..
# Compose 启动后（站点在 8080）：
APP_URL=http://localhost:8080 node tests/race.mjs
# 若用 npm run preview（默认 8000）：
APP_URL=http://127.0.0.1:8000 node tests/race.mjs
# 原有完整端到端（含 WAV 逐点重算）：
APP_URL=http://127.0.0.1:8000 node tests/e2e.mjs
```

`tests/race.mjs` 共 3 组场景、94 项断言：
- **A 提前停播**：先完成一份含中途换频的录满留样（WAV 逐点重算），再录约 0.7 秒后停止 →
  第 2 段按实际录点数作废（实测 `32256/88200` 帧，随调度略有变化），旧留样卡片与 WAV 字节不变；
- **B 录满结果迟到时停播并重开**：用测试钩子 `__app.holdRound` 确定性挂起第 1 轮全部
  worklet 消息，真实录满 2 秒后停止、立即重开第 2 轮并调频（447/449）、完成新留样；
  释放旧轮队列后，旧留样 #1 按原轮次归档，452 Hz 样点号严格等于
  `事件帧 − 起始帧`（实测 `27264 − 3072 = 24192`），两份 WAV 均独立重算吻合，
  且旧结果不覆盖新一轮状态提示；
- **C 临界点自然停播压力**：2.01/2.06 秒处停止并循环重开，所有记录均到达终态，
  录满者必归档完整 WAV，未满者才作废。

运行产物在 `tests/artifacts/`：`race-a2-early-stop.png`、`race-b3-late-result-archived.png`、
`race-*.wav`、`race-report.json`。修复内容与实测记录见 `FIX_REPORT.md`。

## 目录结构

```
src/
  main.ts                  UI 状态机、轮次隔离、录音收集、停播核对、WAV 归档、样点号换算
  style.css
  audio/
    reed-worklet.js        AudioWorklet：合成、相位连续换频、帧号打点、录音抓取、停播按实际录点结局
    wav.ts                 Float32 → 16-bit PCM WAV 编码
  types/
    audio-worklet-globals.d.ts   worklet 全局环境的 TS 声明
tests/
  e2e.mjs                  Playwright 端到端验证（含 WAV 逐点重算核对）
  race.mjs                 停播竞态专项：提前停播 + 录满结果迟到停播重开 + 临界点压力（演示脚本）
  screenshot.mjs           演示截图
FIX_REPORT.md              本次停播留样修复内容与实测结果
```

## 实现要点说明

- worklet 用**纯 JavaScript** 编写：Vite 把 `new URL(..., import.meta.url)` 指向的
  worklet 作为静态资源原样输出，浏览器 worklet 作用域不经过打包器转译，
  写成 `.ts` 会因未转译语法加载失败。
- 主线程与音频线程只通过 `MessagePort` 通信；录音分块（4096 帧）以
  Transferable 传回主线程合并，避免大块拷贝。
- 浏览器需在用户手势后创建/恢复 `AudioContext`（“开始试听”按钮即手势）。
