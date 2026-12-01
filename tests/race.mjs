/**
 * 停播留样竞态专项验证 + 演示脚本（Playwright + 真实 Chromium）。
 *
 * 覆盖任务要求的两类操作：
 *  A. 提前停播：先完成一份录满的留样（旧档案 + WAV 可下载），再开一段录音并在
 *     未满 2 秒时点“停止试听” → 仅本次作废（状态给出实际录到帧数），旧档案/WAV/换频记录照留。
 *  B. 录满结果迟到时停播并重开：用测试缝 holdRound 把第 1 轮 worklet→主线程的全部消息
 *     （recording / freqchange / recchunk / recdone）挂起；真实音频线程已录满 2 秒后点停止，
 *     随即重开第 2 轮、调频并完成新留样；最后释放第 1 轮迟到消息 → 旧留样仍按原轮次归档，
 *     换频清单只含录音区间内实际生效的变化，样点号与 WAV 逐点重算吻合；新一轮提示/留样不受影响。
 *  C. 自然时序压力：在约 2 秒临界点停止并反复重开，断言任何记录都到达终态，
 *     录满者必归档且 WAV 完整，未满者才作废（不丢失已录满结果）。
 *
 * 运行：
 *   先启动站点（任选其一）：
 *     docker compose up --build -d            # http://localhost:8080
 *     npm run build && npm run preview        # http://127.0.0.1:8000
 *   然后：
 *     APP_URL=http://localhost:8080 node tests/race.mjs
 *     APP_URL=http://127.0.0.1:8000 node tests/race.mjs
 *
 * 产物：tests/artifacts/race-*.png、race-*.wav、race-report.json
 */
import { chromium } from 'playwright';
import { writeFileSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

const HERE = dirname(fileURLToPath(import.meta.url));
const ART = join(HERE, 'artifacts');
mkdirSync(ART, { recursive: true });

const BASE = process.env.APP_URL || 'http://127.0.0.1:8000';
const TWO_PI = 2 * Math.PI;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const results = [];
let passCount = 0;
const log = (...args) => console.log(...args);
function check(cond, msg) {
  if (!cond) throw new Error('断言失败: ' + msg);
  passCount += 1;
  log('  ✓ ' + msg);
  results.push({ ok: true, msg });
}

function parseWav(buf) {
  const dv = new DataView(buf);
  const chars = (o, n) => String.fromCharCode(...new Uint8Array(buf, o, n));
  check(chars(0, 4) === 'RIFF', 'WAV RIFF 魔数');
  check(chars(8, 4) === 'WAVE', 'WAV WAVE 标识');
  check(chars(12, 4) === 'fmt ', 'WAV fmt 子块');
  const audioFormat = dv.getUint16(20, true);
  const channels = dv.getUint16(22, true);
  const sampleRate = dv.getUint32(24, true);
  const bitsPerSample = dv.getUint16(34, true);
  check(chars(36, 4) === 'data', 'WAV data 子块');
  const dataBytes = dv.getUint32(40, true);
  check(audioFormat === 1 && channels === 1 && bitsPerSample === 16, 'WAV 为 16-bit 单声道 PCM');
  const frames = dataBytes / 2;
  const pcm = new Int16Array(buf, 44, frames);
  return { sampleRate, frames, pcm, fileSize: buf.byteLength };
}

/** 与 worklet 同规则独立重放：事件在对应帧“生成之前”生效，频率只改增量不清相位。 */
function buildExpectedWave(freqA, initialB, events, startFrame, lengthFrames, sampleRate) {
  const sorted = [...events].sort((a, b) => a.frame - b.frame || a.seq - b.seq);
  const out = new Float64Array(lengthFrames);
  let pA = 0;
  let pB = 0;
  let fB = initialB;
  let evIdx = 0;
  const endFrame = startFrame + lengthFrames;
  for (let globalFrame = 0; globalFrame < endFrame; globalFrame++) {
    while (evIdx < sorted.length && sorted[evIdx].frame === globalFrame) {
      fB = sorted[evIdx].freq;
      evIdx += 1;
    }
    if (globalFrame >= startFrame) {
      out[globalFrame - startFrame] = 0.5 * Math.sin(pA) + 0.5 * Math.sin(pB);
    }
    pA = (pA + (TWO_PI * freqA) / sampleRate) % TWO_PI;
    pB = (pB + (TWO_PI * fB) / sampleRate) % TWO_PI;
  }
  return out;
}

async function fetchWav(page, id) {
  const b64 = await page.evaluate(async (wid) => {
    const ab = await window.__app.getWavById(wid);
    if (!ab) return null;
    const bytes = new Uint8Array(ab);
    let binary = '';
    const chunk = 0x8000;
    for (let i = 0; i < bytes.length; i += chunk) {
      binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
    }
    return btoa(binary);
  }, id);
  check(b64 !== null, `留样 #${id} 的 WAV 可经 blob 读取`);
  return Buffer.from(b64, 'base64');
}

function verifyWavAgainstEvents(wavBuf, sample, eventsForReplay, initialB, label) {
  const wav = parseWav(wavBuf.buffer.slice(wavBuf.byteOffset, wavBuf.byteOffset + wavBuf.byteLength));
  check(wav.sampleRate === sample.sampleRate, `${label}: WAV 采样率 ${wav.sampleRate} 与记录一致`);
  check(wav.frames === sample.lengthFrames, `${label}: WAV 帧数 ${wav.frames} == 清单帧数 ${sample.lengthFrames}`);
  check(wav.fileSize === 44 + sample.lengthFrames * 2, `${label}: WAV 字节数 = 44 头 + 2×帧数`);

  const expected = buildExpectedWave(440, initialB, eventsForReplay, sample.startFrame, sample.lengthFrames, wav.sampleRate);
  const checkPoints = new Set();
  for (let n = 0; n < 300; n++) checkPoints.add(n);
  for (const e of sample.events) {
    for (let n = e.sampleIndex - 60; n <= e.sampleIndex + 60; n++) {
      if (n >= 0 && n < wav.frames) checkPoints.add(n);
    }
  }
  for (let n = wav.frames - 300; n < wav.frames; n++) checkPoints.add(n);
  for (let k = 0; k < 3000; k++) checkPoints.add(Math.floor((k * 7919) % wav.frames));
  let mismatches = 0;
  let maxErr = 0;
  for (const n of checkPoints) {
    const actual = wav.pcm[n] / 32768;
    const err = Math.abs(actual - expected[n]);
    maxErr = Math.max(maxErr, err);
    if (err > 2 / 32768) mismatches += 1;
  }
  check(mismatches === 0, `${label}: WAV 逐点重算吻合（${checkPoints.size} 点，最大误差 ${maxErr.toExponential(2)}，容差 2 LSB）`);

  let peak = 0;
  for (let n = 0; n < wav.frames; n++) peak = Math.max(peak, Math.abs(wav.pcm[n] / 32768));
  check(peak <= 1, `${label}: 无削波（峰值 ${peak.toFixed(4)}）`);
  return wav;
}

async function newPage(browser, scenarioErrors) {
  const page = await browser.newPage({ viewport: { width: 1180, height: 1500 } });
  page.on('pageerror', (e) => scenarioErrors.push(String(e)));
  page.on('console', (m) => {
    if (m.type() === 'error') scenarioErrors.push('console.error: ' + m.text());
  });
  await page.goto(BASE, { waitUntil: 'networkidle' });
  await page.waitForFunction(() => !!window.__app, null, { timeout: 10000 });
  return page;
}

async function startAudition(page, a = '440', b = '443') {
  await page.fill('#freqA', a);
  await page.fill('#freqB', b);
  await page.click('#toggleAudition');
  await page.waitForFunction(() => window.__app.getState().auditionActive === true, null, { timeout: 10000 });
}

async function applyBFreq(page, value) {
  await page.fill('#newFreqB', String(value));
  await page.click('#applyFreq');
}

const browser = await chromium.launch({
  args: ['--no-sandbox', '--disable-dev-shm-usage', '--autoplay-policy=no-user-gesture-required'],
});
const report = { baseUrl: BASE, startedAt: new Date().toISOString(), scenarios: [] };

// ================= 场景 A：提前停播，本次作废，旧档案照留 =================
{
  log('\n========== 场景 A：提前停播（未满 2 秒 → 仅作废本次，旧留样保留） ==========');
  const errors = [];
  const page = await newPage(browser, errors);
  try {
    await startAudition(page);
    await applyBFreq(page, '446');
    await page.waitForFunction(() => window.__app.getState().sessionLog.some((e) => e.freq === 446), null, { timeout: 5000 });
    log('① 第 1 轮试听启动，先换频 443→446');

    // 先完成一份录满 2 秒、含中途换频的旧留样 #1
    await page.click('#recordBtn');
    await sleep(450);
    await applyBFreq(page, '452');
    await page.waitForFunction((n) => window.__app.getState().archive.length === n + 1, 0, { timeout: 15000 });
    let state = await page.evaluate(() => window.__app.getState());
    const oldSample = state.archive[0];
    check(oldSample.id === 1, '旧留样 #1 录满归档');
    check(oldSample.lengthFrames === Math.round(oldSample.sampleRate * 2), `旧留样长度 = 2 秒（${oldSample.lengthFrames} 帧 @ ${oldSample.sampleRate}）`);
    check(oldSample.events.some((e) => e.freq === 452), '旧留样清单含录音内 452 Hz 换频');
    for (const e of oldSample.events) {
      check(e.sampleIndex >= 0 && e.sampleIndex < oldSample.lengthFrames, `旧留样事件样点号越界检查 #${e.seq}: ${e.sampleIndex}`);
    }
    const oldWavBuf = await fetchWav(page, 1);
    verifyWavAgainstEvents(oldWavBuf, oldSample, state.sessionLog, 443, '场景A-旧留样#1');
    writeFileSync(join(ART, 'race-a-old-sample-1.wav'), oldWavBuf);
    await page.screenshot({ path: join(ART, 'race-a1-old-completed.png'), fullPage: true });
    log('② 旧留样 #1 的 WAV 已核对并落盘 race-a-old-sample-1.wav');

    // 再开一段录音，约 0.7 秒后提前停止
    await page.click('#recordBtn'); // 留样 #2
    await sleep(700);
    await page.click('#toggleAudition'); // 停止试听
    await page.waitForFunction(() => window.__app.getState().auditionActive === false, null, { timeout: 5000 });
    await sleep(1000); // 等待 reccancelled 结局往返与状态落定

    state = await page.evaluate(() => window.__app.getState());
    check(state.archive.length === 1, '提前停播后档案仍只有旧留样 1 份');
    check(state.archive[0].id === 1, '保留的是旧留样 #1');
    const round1 = state.rounds.find((r) => r.roundId === 1);
    const rec2 = round1.records.find((r) => r.id === 2);
    check(!!rec2 && rec2.phase === 'voided', `第 2 段记录终态为 voided（实际 ${rec2?.capturedFrames}/${rec2?.requestedLength} 帧）`);
    check(!!rec2 && rec2.capturedFrames !== null && rec2.capturedFrames > 0 && rec2.capturedFrames < rec2.requestedLength,
      '作废依据是停播时实际录到的样点数（>0 且 < 2 秒请求帧数）');
    const statusText = await page.textContent('#statusLine');
    check(/作废/.test(statusText), '状态行明确提示本次作废: ' + statusText);
    check(statusText.includes(`${rec2.capturedFrames}/${rec2.requestedLength}`), '状态文案给出实际/请求帧数');
    const oldWavStill = await page.evaluate(async () => (await window.__app.getWavById(1))?.byteLength ?? 0);
    check(oldWavStill === 44 + oldSample.lengthFrames * 2, '旧 WAV 仍可读取且字节数不变');
    const cardCount = await page.locator('.sample-card').count();
    check(cardCount === 1, '档案区只有旧留样卡片');
    const dl = await page.getAttribute('[data-sample-id="1"] a.download', 'download');
    check(dl === 'reed-beat-sample-1.wav', '旧留样下载文件名不变');
    await page.screenshot({ path: join(ART, 'race-a2-early-stop.png'), fullPage: true });
    log('③ 提前停播演示完成：新记录作废，旧留样 #1 与 WAV 完好');
    report.scenarios.push({ name: 'A-early-stop', ok: true, captured: rec2.capturedFrames, requested: rec2.requestedLength });
  } catch (e) {
    report.scenarios.push({ name: 'A-early-stop', ok: false, error: String(e && e.stack || e) });
    await page.screenshot({ path: join(ART, 'race-a-FAIL.png'), fullPage: true }).catch(() => {});
    await browser.close();
    console.error('场景 A 失败:', e);
    writeFileSync(join(ART, 'race-report.json'), JSON.stringify(report, null, 2));
    process.exit(1);
  } finally {
    if (errors.length) {
      console.error('场景 A 页面错误:\n' + errors.join('\n'));
      const sc = report.scenarios[report.scenarios.length - 1];
      if (sc) sc.pageErrors = errors;
    }
    await page.close();
  }
}

// ================= 场景 B：录满结果迟到 → 停播并重开，旧结果归原轮次 =================
{
  log('\n========== 场景 B：录满结果迟到时停播并重开（确定性挂起旧轮消息） ==========');
  const errors = [];
  const page = await newPage(browser, errors);
  let round1Id = null;
  try {
    await startAudition(page); // 第 1 轮
    let state = await page.evaluate(() => window.__app.getState());
    round1Id = state.rounds[0].roundId;
    log(`① 第 ${round1Id} 轮试听启动；启用消息挂起缝 holdRound(${round1Id}, true)`);
    const held = await page.evaluate((id) => window.__app.holdRound(id, true), round1Id);
    check(held === true, '旧轮消息挂起成功（worklet 消息在主线程排队不分发）');

    await page.click('#recordBtn'); // 旧留样 #1 开始；其 recording/分块/recdone 全部排队
    await sleep(500);
    await applyBFreq(page, '452'); // 录音区间内换频（freqchange 也进入挂起队列）
    log('② 旧留样录音中发起 452 Hz 换频；真实音频线程继续录音');
    await sleep(2300); // 远超 2 秒：worklet 已录满并发出 recdone，但主线程尚未分发

    state = await page.evaluate(() => window.__app.getState());
    const r1Before = state.rounds.find((r) => r.roundId === round1Id);
    check(r1Before.records[0].phase === 'recording', '挂起期间主线程视角旧记录仍在录音（结局消息迟到）');
    check(state.archive.length === 0, '旧留样尚未归档（结果迟到）');

    await page.click('#toggleAudition'); // 点“停止试听”
    await page.waitForFunction(() => window.__app.getState().auditionActive === false, null, { timeout: 5000 });
    const stopStatus = await page.textContent('#statusLine');
    check(/正在按实际录到的样点核对/.test(stopStatus), '停止后进入按实际录点核对的中间态: ' + stopStatus);
    check(!/留样 #\d+（第 \d+ 轮）作废|本次留样丢弃/.test(stopStatus), '核对阶段未提前给出作废结论: ' + stopStatus);
    log('③ 已点停止：状态为核对中（未误报作废），UI 立即允许重开');
    await page.screenshot({ path: join(ART, 'race-b1-stop-before-restart.png'), fullPage: true });

    // 立即重开新一轮并调频、留样
    await page.click('#toggleAudition'); // 开始试听（第 2 轮）
    await page.waitForFunction(
      (rid) => window.__app.getState().rounds.some((r) => r.roundId === rid + 1 && r.active),
      round1Id,
      { timeout: 10000 },
    );
    state = await page.evaluate(() => window.__app.getState());
    const round2 = state.rounds.find((r) => r.active);
    check(!!round2 && round2.roundId === round1Id + 1, '新一轮（第 2 轮）已启动且为当前活动轮');

    await applyBFreq(page, '447');
    await page.waitForFunction(
      () => window.__app.getState().sessionLog.some((e) => e.roundId === 2 && e.freq === 447),
      null,
      { timeout: 5000 },
    );
    log('④ 第 2 轮调频 447 Hz 已生效（新轮消息正常分发；该变化在录音前，不应进入新留样清单）');

    await page.click('#recordBtn'); // 新留样 #2
    await sleep(500);
    await applyBFreq(page, '449'); // 录音区间内再换一次频
    await page.waitForFunction(() => window.__app.getState().archive.some((s) => s.id === 2), null, { timeout: 15000 });
    state = await page.evaluate(() => window.__app.getState());
    const newSample = state.archive.find((s) => s.id === 2);
    check(!!newSample && newSample.roundId === 2, '新一轮留样 #2 先完成归档（旧 #1 仍迟到）');
    check(newSample.events.some((e) => e.freq === 449 && e.roundId === 2), '新留样清单含录音内第 2 轮的 449 换频');
    check(!newSample.events.some((e) => e.freq === 447), '新留样清单不含录音开始前的 447 变化（只列录音中实际生效的变化）');
    for (const e of newSample.events) {
      check(e.sampleIndex >= 0 && e.sampleIndex < newSample.lengthFrames, `新留样样点号不越界 #${e.seq}: ${e.sampleIndex}`);
    }
    const newWavBuf = await fetchWav(page, 2);
    verifyWavAgainstEvents(newWavBuf, newSample, state.sessionLog.filter((e) => e.roundId === 2), 443, '场景B-新留样#2');
    writeFileSync(join(ART, 'race-late-new-sample-2.wav'), newWavBuf);

    const statusDuringNew = await page.textContent('#statusLine');
    check(/留样 #2 完成/.test(statusDuringNew), '新一轮完成提示正常显示: ' + statusDuringNew);
    await page.screenshot({ path: join(ART, 'race-b2-new-round-done-old-pending.png'), fullPage: true });
    log('⑤ 新一轮调频/提示/留样全部照常；此时旧留样 #1 仍未归档');

    // 释放旧轮迟到消息：按原顺序补分发，旧记录归位到原来的留样 #1
    const released = await page.evaluate((id) => window.__app.holdRound(id, false), round1Id);
    check(released === true, '释放旧轮挂起消息队列');
    await page.waitForFunction(() => window.__app.getState().archive.some((s) => s.id === 1), null, { timeout: 5000 });
    await sleep(300);

    state = await page.evaluate(() => window.__app.getState());
    const oldSample = state.archive.find((s) => s.id === 1);
    check(!!oldSample && oldSample.roundId === 1, '迟到的旧结果归到原留样 #1（第 1 轮），未混入新一轮');
    check(state.archive.length === 2, '档案共 2 份（#1 迟到归档 + #2 先归档）');
    check(oldSample.lengthFrames === Math.round(oldSample.sampleRate * 2), `旧留样按实际录满帧数归档：${oldSample.lengthFrames} 帧 @ ${oldSample.sampleRate}`);
    check(oldSample.events.length === 1, `旧留样清单只含录音区间内实际生效的 1 次换频（实际 ${oldSample.events.length}）`);
    const oldEvt = oldSample.events[0];
    check(oldEvt && oldEvt.freq === 452 && oldEvt.roundId === 1, '旧留样清单为第 1 轮录音内的 452 Hz 变化');
    const round1LogEvt = state.sessionLog.find((e) => e.roundId === 1 && e.freq === 452);
    check(!!round1LogEvt, '旧轮 452 换频进入全局换频流水且带 roundId=1 归属');
    check(oldEvt.sampleIndex === round1LogEvt.frame - oldSample.startFrame,
      `样点号严格换算：${round1LogEvt.frame} − ${oldSample.startFrame} = ${oldEvt.sampleIndex}`);
    check(oldEvt.sampleIndex >= 0 && oldEvt.sampleIndex < oldSample.lengthFrames, '旧留样样点号落在 WAV 帧范围内');
    check(!oldSample.events.some((e) => e.freq === 447 || e.freq === 449), '旧留样清单不含新一轮的 447/449 变化');
    check(!newSample.events.some((e) => e.freq === 452), '新留样清单不含旧轮 452 变化');

    const oldWavBuf = await fetchWav(page, 1);
    verifyWavAgainstEvents(oldWavBuf, oldSample, state.sessionLog.filter((e) => e.roundId === 1), 443, '场景B-迟到旧留样#1');
    writeFileSync(join(ART, 'race-late-old-sample-1.wav'), oldWavBuf);

    const statusAfterRelease = await page.textContent('#statusLine');
    check(/留样 #2 完成/.test(statusAfterRelease), '旧结果归档未覆盖新一轮状态提示: ' + statusAfterRelease);
    const r1After = state.rounds.find((r) => r.roundId === round1Id);
    const rec1 = r1After.records[0];
    check(rec1.phase === 'archived' && rec1.archiveId === 1, '旧记录终态 archived 且关联留样 #1');
    check(r1After.closed === true, '旧轮音频图在结局归位后已关闭');
    const dl1 = await page.getAttribute('[data-sample-id="1"] a.download', 'download');
    const dl2 = await page.getAttribute('[data-sample-id="2"] a.download', 'download');
    check(dl1 === 'reed-beat-sample-1.wav' && dl2 === 'reed-beat-sample-2.wav', '两份留样下载文件名各自正确');
    const cardOrder = await page.$$eval('.sample-card', (cards) => cards.map((c) => c.dataset.sampleId));
    check(cardOrder.includes('1') && cardOrder.includes('2'), `档案区同时列出两份卡片（当前顺序 ${cardOrder.join(',')}）`);
    await page.screenshot({ path: join(ART, 'race-b3-late-result-archived.png'), fullPage: true });
    log('⑥ 释放后：旧留样 #1 补归档、WAV 逐点吻合；新一轮 #2 与提示全程不受影响');
    report.scenarios.push({
      name: 'B-late-full-result-stop-restart',
      ok: true,
      oldSample: { id: oldSample.id, roundId: oldSample.roundId, frames: oldSample.lengthFrames, events: oldSample.events },
      newSample: { id: newSample.id, roundId: newSample.roundId, frames: newSample.lengthFrames, events: newSample.events },
    });
  } catch (e) {
    report.scenarios.push({ name: 'B-late-full-result-stop-restart', ok: false, error: String(e && e.stack || e) });
    await page.screenshot({ path: join(ART, 'race-b-FAIL.png'), fullPage: true }).catch(() => {});
    console.error('场景 B 失败:', e);
    writeFileSync(join(ART, 'race-report.json'), JSON.stringify(report, null, 2));
    await browser.close();
    process.exit(1);
  } finally {
    if (errors.length) {
      console.error('场景 B 页面错误:\n' + errors.join('\n'));
      const sc = report.scenarios[report.scenarios.length - 1];
      if (sc) sc.pageErrors = errors;
    }
    await page.close();
  }
}

// ================= 场景 C：临界点自然停播压力（多次停播/重开） =================
{
  log('\n========== 场景 C：2 秒临界点自然停播 + 重开压力（2 轮循环） ==========');
  const errors = [];
  const page = await newPage(browser, errors);
  try {
    await startAudition(page);
    for (const [i, stopAtMs] of [2010, 2060].entries()) {
      const cycleNo = i + 1;
      const roundsBefore = (await page.evaluate(() => window.__app.getState())).rounds.length;
      await page.click('#recordBtn');
      const recId = await page.evaluate(() => window.__app.getState().rounds.flatMap((r) => r.records).at(-1).id);
      await sleep(stopAtMs);
      await page.click('#toggleAudition'); // 临界点停止：可能先于或晚于 recdone 分发
      await page.waitForFunction(() => window.__app.getState().auditionActive === false, null, { timeout: 5000 });
      await sleep(1200);

      const state = await page.evaluate(() => window.__app.getState());
      const newestRound = state.rounds[state.rounds.length - 1];
      const rec = newestRound.records.find((r) => r.id === recId);
      check(!!rec, `循环 ${cycleNo}: 找到本次记录 #${recId}`);
      check(rec.phase === 'archived' || rec.phase === 'voided',
        `循环 ${cycleNo}: 记录到达终态（实际 phase=${rec.phase}）`);
      if (rec.phase === 'archived') {
        const sample = state.archive.find((s) => s.id === recId);
        check(!!sample && sample.lengthFrames === rec.finalLength, `循环 ${cycleNo}: 录满记录 #${recId} 已归档且帧数一致`);
        const buf = await fetchWav(page, recId);
        const wav = parseWav(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
        check(wav.frames === sample.lengthFrames, `循环 ${cycleNo}: 临界停止的录满留样 WAV 完整（${wav.frames} 帧）`);
        for (const e of sample.events) check(e.sampleIndex >= 0 && e.sampleIndex < sample.lengthFrames, `循环 ${cycleNo}: 样点号不越界`);
        log(`  循环 ${cycleNo}: 临界点停止时结果已录满 → 正确归档 #${recId}（${sample.lengthFrames} 帧，${sample.events.length} 次录音内换频）`);
      } else {
        check(rec.capturedFrames < rec.requestedLength, `循环 ${cycleNo}: 未满记录 #${recId} 按实际 ${rec.capturedFrames}/${rec.requestedLength} 帧作废`);
        log(`  循环 ${cycleNo}: 停止时实际未满 → 正确作废 #${recId}（${rec.capturedFrames}/${rec.requestedLength} 帧）`);
      }

      // 重开新一轮，验证下一轮调频/留样链路不受影响
      await page.click('#toggleAudition');
      await page.waitForFunction((n) => window.__app.getState().rounds.length === n + 1, roundsBefore, { timeout: 10000 });
      await page.waitForFunction(() => window.__app.getState().auditionActive === true, null, { timeout: 5000 });
      await applyBFreq(page, '438');
      await page.waitForFunction(
        (rid) => window.__app.getState().sessionLog.some((e) => e.roundId === rid && e.freq === 438),
        (await page.evaluate(() => window.__app.getState().rounds.length)),
        { timeout: 5000 },
      );
      log(`  循环 ${cycleNo}: 重开第 ${(await page.evaluate(() => window.__app.getState())).rounds.length} 轮并调频 438 Hz 成功`);
    }
    await page.screenshot({ path: join(ART, 'race-c-natural-timing.png'), fullPage: true });
    check(errors.length === 0, '场景 C 无页面 JS 错误' + (errors.length ? ':\n' + errors.join('\n') : ''));
    report.scenarios.push({ name: 'C-natural-race-stress', ok: true });
  } catch (e) {
    report.scenarios.push({ name: 'C-natural-race-stress', ok: false, error: String(e && e.stack || e) });
    await page.screenshot({ path: join(ART, 'race-c-FAIL.png'), fullPage: true }).catch(() => {});
    console.error('场景 C 失败:', e);
    writeFileSync(join(ART, 'race-report.json'), JSON.stringify(report, null, 2));
    await browser.close();
    process.exit(1);
  } finally {
    if (errors.length) console.error('场景 C 页面错误:\n' + errors.join('\n'));
    await page.close();
  }
}

await browser.close();
report.finishedAt = new Date().toISOString();
report.assertionsPassed = passCount;
writeFileSync(join(ART, 'race-report.json'), JSON.stringify(report, null, 2));
log(`\n全部竞态场景通过 ✅（断言 ${passCount} 项）`);
log('报告: tests/artifacts/race-report.json');
log('截图/WAV: tests/artifacts/race-*.png / race-*.wav');
process.exit(0);
