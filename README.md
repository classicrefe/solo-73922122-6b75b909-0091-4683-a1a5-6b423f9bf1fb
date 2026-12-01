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
- **未录满即作废**：2 秒内停止试听，本次留样丢弃；此前完成的 WAV 与全部换频记录照留。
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

## 目录结构

```
src/
  main.ts                  UI 状态机、录音收集、WAV 归档、样点号换算
  style.css
  audio/
    reed-worklet.js        AudioWorklet：合成、相位连续换频、帧号打点、录音抓取
    wav.ts                 Float32 → 16-bit PCM WAV 编码
  types/
    audio-worklet-globals.d.ts   worklet 全局环境的 TS 声明
tests/
  e2e.mjs                  Playwright 端到端验证（含 WAV 逐点重算核对）
  screenshot.mjs           演示截图
```

## 实现要点说明

- worklet 用**纯 JavaScript** 编写：Vite 把 `new URL(..., import.meta.url)` 指向的
  worklet 作为静态资源原样输出，浏览器 worklet 作用域不经过打包器转译，
  写成 `.ts` 会因未转译语法加载失败。
- 主线程与音频线程只通过 `MessagePort` 通信；录音分块（4096 帧）以
  Transferable 传回主线程合并，避免大块拷贝。
- 浏览器需在用户手势后创建/恢复 `AudioContext`（“开始试听”按钮即手势）。
