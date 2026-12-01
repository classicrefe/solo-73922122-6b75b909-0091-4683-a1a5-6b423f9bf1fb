/**
 * 端到端验证（Playwright + 真实 Chromium）：
 *  1. 启动试听，两簧等幅正弦叠加发声；
 *  2. 试听中调整簧片 B，校验生效事件与帧号；同值不产生新事件；
 *  3. 留样 2 秒并在录音中途换频，等待录音完成；
 *  4. 下载并解析 WAV：头部字段、长度，以及按记录参数独立重算的波形逐点比对；
 *  5. 未录满停止试听 → 本次作废，上一份 WAV 与换频记录仍保留。
 *
 * 运行：node e2e.mjs （需先在仓库根目录 npm run build，并由 npm run preview 提供服务）
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';

const BASE = process.env.APP_URL || 'http://127.0.0.1:8000';
const TWO_PI = 2 * Math.PI;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const assert = (cond, msg) => {
  if (!cond) throw new Error('断言失败: ' + msg);
};

function parseWav(buf) {
  const dv = new DataView(buf);
  const chars = (o, n) => String.fromCharCode(...new Uint8Array(buf, o, n));
  assert(chars(0, 4) === 'RIFF', 'RIFF 魔数');
  assert(chars(8, 4) === 'WAVE', 'WAVE 标识');
  assert(chars(12, 4) === 'fmt ', 'fmt 子块');
  const audioFormat = dv.getUint16(20, true);
  const channels = dv.getUint16(22, true);
  const sampleRate = dv.getUint32(24, true);
  const bitsPerSample = dv.getUint16(34, true);
  assert(chars(36, 4) === 'data', 'data 子块');
  const dataBytes = dv.getUint32(40, true);
  assert(audioFormat === 1, 'PCM 格式');
  assert(channels === 1, '单声道');
  assert(bitsPerSample === 16, '16-bit');
  const frames = dataBytes / 2;
  const pcm = new Int16Array(buf, 44, frames);
  return { sampleRate, frames, pcm, fileSize: buf.byteLength };
}

/**
 * 按工作线程同样的规则独立重算期望波形：
 * 逐帧累加相位，频率只改增量不清零；事件在对应帧“生成之前”生效。
 * 从全局第 0 帧（处理器创建）开始重放，才能得到录音起点处的真实相位。
 */
function buildExpectedWave(freqA, initialB, globalEvents, startFrame, lengthFrames, sampleRate) {
  const out = new Float64Array(lengthFrames);
  let pA = 0;
  let pB = 0;
  let fB = initialB;
  let evIdx = 0;
  const endFrame = startFrame + lengthFrames;
  for (let globalFrame = 0; globalFrame < endFrame; globalFrame++) {
    while (evIdx < globalEvents.length && globalEvents[evIdx].frame === globalFrame) {
      fB = globalEvents[evIdx].freq;
      evIdx++;
    }
    if (globalFrame >= startFrame) {
      out[globalFrame - startFrame] = 0.5 * Math.sin(pA) + 0.5 * Math.sin(pB);
    }
    pA = (pA + (TWO_PI * freqA) / sampleRate) % TWO_PI;
    pB = (pB + (TWO_PI * fB) / sampleRate) % TWO_PI;
  }
  return out;
}

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const page = await browser.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push(String(e)));
page.on('console', (m) => {
  if (m.type() === 'error') errors.push('console.error: ' + m.text());
});

await page.goto(BASE, { waitUntil: 'networkidle' });

// ---------- 1. 启动试听 ----------
await page.fill('#freqA', '440');
await page.fill('#freqB', '443');
await page.click('#toggleAudition');
await page.waitForFunction(() => window.__app.getState().auditionActive === true, null, {
  timeout: 10000,
});
let state = await page.evaluate(() => window.__app.getState());
console.log('✓ 试听已启动, A=%s B=%s', state.currentFreqA, state.currentFreqB);
assert(state.currentFreqA === 440 && state.currentFreqB === 443, '初始频率正确');

// ---------- 2. 换频：443 → 446 ----------
await page.fill('#newFreqB', '446');
await page.click('#applyFreq');
await page.waitForFunction(
  () => window.__app.getState().sessionLog.length === 1,
  null,
  { timeout: 5000 },
);
state = await page.evaluate(() => window.__app.getState());
assert(state.currentFreqB === 446, '当前 B 频率更新为 446');
assert(state.sessionLog[0].freq === 446, '事件频率 446');
assert(Number.isInteger(state.sessionLog[0].frame) && state.sessionLog[0].frame > 0, '事件带帧号');
const firstEventFrame = state.sessionLog[0].frame;
console.log('✓ 换频生效: 446 Hz @ 全局帧 %s', firstEventFrame);

// 同值重复应用不应产生新事件
await page.click('#applyFreq');
await sleep(300);
state = await page.evaluate(() => window.__app.getState());
assert(state.sessionLog.length === 1, '同值不产生新换频事件');
console.log('✓ 同值重复应用被忽略，仍只有 1 条记录');

// 再来一次 446 → 441.5，验证小数频率
await page.fill('#newFreqB', '441.5');
await page.click('#applyFreq');
await page.waitForFunction(
  () => window.__app.getState().sessionLog.length === 2,
  null,
  { timeout: 5000 },
);
state = await page.evaluate(() => window.__app.getState());
assert(state.sessionLog[1].freq === 441.5 && state.sessionLog[1].frame > firstEventFrame, '第二次换频帧号递增');
console.log('✓ 第二次换频: 441.5 Hz @ 全局帧 %s', state.sessionLog[1].frame);

// 滑杆调频路径（input 同步输入框，change 时生效）
await page.locator('#freqSlider').fill('445');
await page.evaluate(() => document.getElementById('freqSlider').dispatchEvent(new Event('change')));
await page.waitForFunction(
  () => window.__app.getState().sessionLog.length === 3,
  null,
  { timeout: 5000 },
);
state = await page.evaluate(() => window.__app.getState());
assert(state.currentFreqB === 445, '滑杆换频生效为 445');
assert((await page.inputValue('#newFreqB')) === '445', '滑杆联动数字输入框');
console.log('✓ 滑杆调频生效: 445 Hz @ 全局帧 %s', state.sessionLog[2].frame);

// ---------- 3. 留样 2 秒，录音中途换频 ----------
const archiveBefore = (await page.evaluate(() => window.__app.getState())).archive.length;
await page.click('#recordBtn');
await sleep(500); // 录音进行约 0.5 秒后换频
await page.fill('#newFreqB', '452');
await page.click('#applyFreq');
console.log('…录音中已发起换频 452 Hz，等待录满 2 秒…');

await page.waitForFunction(
  (n) => window.__app.getState().archive.length === n + 1,
  archiveBefore,
  { timeout: 15000 },
);
state = await page.evaluate(() => window.__app.getState());
const sample = state.archive[state.archive.length - 1];
assert(sample.lengthFrames === Math.round(sample.sampleRate * 2), '录音长度 = 2 秒对应帧数');
console.log('✓ 留样 #%s 完成: %s 帧 @ %s Hz', sample.id, sample.lengthFrames, sample.sampleRate);
assert(sample.events.length >= 1, '录音内至少记录到 1 次换频');
for (const e of sample.events) {
  assert(e.sampleIndex >= 0 && e.sampleIndex < sample.lengthFrames, `样点号越界检查: ${e.sampleIndex}`);
  console.log('  录音内换频: %s Hz @ WAV 样点号 %s (%s s)', e.freq, e.sampleIndex, (e.sampleIndex / sample.sampleRate).toFixed(4));
}
const midChange = sample.events.find((e) => e.freq === 452);
assert(midChange, '452 Hz 换频被收入留样');
assert(midChange.sampleIndex > 0, '中途换频样点号大于 0');

// ---------- 4. 下载并核对 WAV ----------
const wavB64 = await page.evaluate(async () => {
  const ab = await window.__app.getLatestWav();
  const bytes = new Uint8Array(ab);
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
});
const wavBuf = Buffer.from(wavB64, 'base64');
const wav = parseWav(wavBuf.buffer.slice(wavBuf.byteOffset, wavBuf.byteOffset + wavBuf.byteLength));
assert(wav.sampleRate === sample.sampleRate, 'WAV 采样率与 AudioContext 一致');
assert(wav.frames === sample.lengthFrames, 'WAV 帧数与记录一致');
assert(wav.fileSize === 44 + sample.lengthFrames * 2, 'WAV 文件尺寸 = 44 头 + 2 字节/帧');
console.log('✓ WAV 头部/长度正确: %s 帧, %s 字节', wav.frames, wav.fileSize);
mkdirSync('/workspace/tests/artifacts', { recursive: true });
writeFileSync('/workspace/tests/artifacts/reed-beat-sample-1.wav', wavBuf);
console.log('✓ WAV 已落盘: tests/artifacts/reed-beat-sample-1.wav');

// 独立重算波形并逐点比对（16-bit 量化容差 ±2 LSB）
// 用全部会话事件（含录音前的换频）从全局第 0 帧重放，保证录音起点相位与工作线程一致
const expected = buildExpectedWave(
  440,
  443,
  state.sessionLog,
  sample.startFrame,
  sample.lengthFrames,
  wav.sampleRate,
);
let mismatches = 0;
let maxErr = 0;
const checkPoints = [];
for (let n = 0; n < 300; n++) checkPoints.push(n);
for (let n = midChange.sampleIndex - 50; n <= midChange.sampleIndex + 50; n++) checkPoints.push(n);
for (let n = wav.frames - 300; n < wav.frames; n++) checkPoints.push(n);
for (let k = 0; k < 2000; k++) checkPoints.push(Math.floor((k * 7919) % wav.frames));
const seen = new Set();
for (const n of checkPoints) {
  if (n < 0 || n >= wav.frames || seen.has(n)) continue;
  seen.add(n);
  const actual = wav.pcm[n] / 32768;
  const err = Math.abs(actual - expected[n]);
  maxErr = Math.max(maxErr, err);
  if (err > 2 / 32768) mismatches++;
}
assert(mismatches === 0, `波形逐点比对存在 ${mismatches} 处超差，最大误差 ${maxErr.toExponential(2)}`);
console.log('✓ 重算波形与 WAV 完全吻合（%d 点，最大误差 %s，容差 2 LSB）', seen.size, maxErr.toExponential(2));

// 额外验证相位连续性：换频帧前后采样无突变（相邻差应与正常演化量级相当）
{
  const k = midChange.sampleIndex;
  const diffAt = Math.abs(wav.pcm[k] / 32768 - wav.pcm[k - 1] / 32768);
  let typicalMax = 0;
  for (let n = 1; n < 2000; n++) {
    typicalMax = Math.max(typicalMax, Math.abs(wav.pcm[n] / 32768 - wav.pcm[n - 1] / 32768));
  }
  assert(diffAt <= typicalMax * 1.5, `换频帧相邻差 ${diffAt.toExponential(2)} 未超过典型步长 ${typicalMax.toExponential(2)} 的 1.5 倍`);
  console.log('✓ 换频处相位连续：帧间差 %s ≤ 典型最大步长 %s', diffAt.toExponential(2), typicalMax.toExponential(2));
}

// 等幅叠加幅度合理性：|x| <= 1 且存在明显能量
let peak = 0;
let energy = 0;
for (let n = 0; n < wav.frames; n++) {
  const v = wav.pcm[n] / 32768;
  peak = Math.max(peak, Math.abs(v));
  energy += v * v;
}
assert(peak <= 1, '无削波');
assert(energy / wav.frames > 0.05, '信号能量合理（双簧叠加）');
console.log('✓ 幅度合理: 峰值 %s（≤1 无削波）, 平均能量 %s', peak.toFixed(4), (energy / wav.frames).toFixed(4));

// 页面上的下载链接
const downloadInfo = await page.evaluate(() => {
  const a = document.querySelector('.sample-card a.download');
  return { href: a?.href, download: a?.download };
});
assert(downloadInfo.download === `reed-beat-sample-${sample.id}.wav`, '下载文件名');
assert(downloadInfo.href.startsWith('blob:'), 'blob 下载链接');
console.log('✓ 下载链接可用: %s (%s)', downloadInfo.download, downloadInfo.href.slice(0, 28) + '…');

// 实时换频表行数
const liveRows = await page.locator('#liveLogBody tr:not(.empty)').count();
assert(liveRows === state.sessionLog.length, '实时换频表行数与记录一致');

// ---------- 5. 未录满停止试听 → 作废，旧留样保留 ----------
await page.click('#recordBtn');
await sleep(600); // 只录了约 0.6 秒（未满 2 秒）
await page.click('#toggleAudition'); // 停止试听
await page.waitForFunction(() => window.__app.getState().auditionActive === false, null, {
  timeout: 5000,
});
await sleep(500);
state = await page.evaluate(() => window.__app.getState());
assert(state.auditionActive === false, '试听已停止');
assert(state.archive.length === 1, '作废后留样数量仍为 1（上一份保留）');
assert(state.sessionLog.length === 4, '换频历史记录仍保留（4 次生效换频）');
const statusText = await page.textContent('#statusLine');
assert(/作废/.test(statusText), '状态提示本次作废: ' + statusText);
console.log('✓ 未满 2 秒停止试听 → 本次作废；旧留样与换频记录保留');
console.log('  状态文案: %s', statusText);

// 旧 WAV 仍可下载
const oldWav = await page.evaluate(async () => {
  const ab = await window.__app.getLatestWav();
  return ab ? ab.byteLength : 0;
});
assert(oldWav === wav.fileSize, '旧 WAV 仍可读取且大小不变');
console.log('✓ 旧 WAV 仍可下载（%s 字节）', oldWav);

// 重新开始试听，换频记录延续
await page.click('#toggleAudition');
await page.waitForFunction(() => window.__app.getState().auditionActive === true, null, {
  timeout: 10000,
});
state = await page.evaluate(() => window.__app.getState());
assert(state.sessionLog.length === 4, '重新试听后历史换频记录仍在');
console.log('✓ 重新开始试听，历史换频记录照留');
await page.click('#toggleAudition');

assert(errors.length === 0, '页面无 JS 错误: ' + errors.join(' | '));
await browser.close();
console.log('\n全部端到端断言通过 ✅');
process.exit(0);
