import { encodeWav } from './audio/wav';
import './style.css';

interface FreqChangeEvent {
  seq: number; // 全局单调序号（跨试听轮次，保证实时表 # 唯一）
  roundId: number; // 所属试听轮次（对应一个 AudioContext / AudioWorkletNode）
  freq: number;
  frame: number; // 该轮工作线程全局帧号（= 该轮 AudioContext 采样帧号）
  contextTimeSec: number;
}

interface RecordedEvent extends FreqChangeEvent {
  sampleIndex: number; // 在本份 WAV 中的样点号（0 = WAV 第一帧）
}

type RecordPhase = 'recording' | 'finishing' | 'archived' | 'voided';

interface RecordState {
  token: string; // `${roundId}:${id}`，全局唯一
  roundId: number;
  id: number; // 全局单调留样号（同时是 worklet 记录 id 与下载文件名）
  requestedLength: number; // 2 秒对应的请求帧数
  sampleRate: number;
  startFrame: number | null; // 录音首帧的全局帧号（recording / recdone 回填）
  chunks: Float32Array[];
  candidates: FreqChangeEvent[]; // 录音期间该轮收到的换频候选，终稿时按区间过滤
  phase: RecordPhase;
  stopRequested: boolean; // 本次记录是否由“停止试听”触发核对
  capturedFrames: number | null; // 停播/完成时工作线程回报的实际样点数
  finalLength: number | null; // 最终写入 WAV 的帧数
  archive: ArchivedSample | null;
}

interface ArchivedSample {
  id: number;
  roundId: number;
  createdAt: string;
  blobUrl: string;
  sizeBytes: number;
  sampleRate: number;
  lengthFrames: number; // WAV 实际帧数（以实际录点为准）
  startFrame: number;
  events: RecordedEvent[]; // 仅录音区间内“实际生效”的换频
}

interface Round {
  roundId: number;
  ctx: AudioContext;
  node: AudioWorkletNode;
  freqA: number;
  currentFreqB: number;
  records: RecordState[]; // 本轮所有留样（含已归档/已作废，供迟到消息归位与调试）
  closed: boolean;
  teardownTimer: ReturnType<typeof setTimeout> | null;
  /** 测试缝：true 时该轮 worklet→主线程消息只入队不分发，用于确定性复现“结果迟到” */
  held: boolean;
  heldQueue: Record<string, unknown>[];
}

const RECORD_SECONDS = 2;
/** 停止核对结局长时间未到时的兜底关闭定时器（正常路径几毫秒内即有结局） */
const STOP_WATCHDOG_MS = 10_000;

const $ = <T extends HTMLElement>(id: string): T => {
  const el = document.getElementById(id);
  if (!el) throw new Error(`缺少元素 #${id}`);
  return el as T;
};

const freqAInput = $<HTMLInputElement>('freqA');
const freqBInput = $<HTMLInputElement>('freqB');
const newFreqBInput = $<HTMLInputElement>('newFreqB');
const freqSlider = $<HTMLInputElement>('freqSlider');
const toggleBtn = $<HTMLButtonElement>('toggleAudition');
const recordBtn = $<HTMLButtonElement>('recordBtn');
const applyBtn = $<HTMLButtonElement>('applyFreq');
const statusLine = $<HTMLParagraphElement>('statusLine');
const liveLogBody = $<HTMLTableSectionElement>('liveLogBody');
const samplesList = $<HTMLDivElement>('samplesList');
const adjustPanel = $<HTMLElement>('adjustPanel');

let roundSeq = 0;
let eventSeq = 0;
let recordSeq = 0;

/** 当前处于“试听中”的轮次；点停止后立即置空（UI 可马上重开），旧轮次仍在 rounds 中收尾 */
let currentRound: Round | null = null;
let auditionActive = false; // 与 currentRound 同步，供守卫与测试钩子读取
let lastFreqA = 440;
let lastFreqB = 440;

const rounds = new Map<number, Round>();
const archive: ArchivedSample[] = [];
/** 全局累计的“实际生效换频”流水（跨轮次保留，每条带 roundId 归属） */
const sessionLog: FreqChangeEvent[] = [];

function setStatus(text: string): void {
  statusLine.textContent = text;
}

function setAdjustEnabled(enabled: boolean): void {
  newFreqBInput.disabled = !enabled;
  freqSlider.disabled = !enabled;
  applyBtn.disabled = !enabled;
  adjustPanel.setAttribute('aria-disabled', String(!enabled));
}

function inflightRecord(round: Round): RecordState | null {
  return (
    round.records.find((r) => r.phase === 'recording' || r.phase === 'finishing') ?? null
  );
}

function findRecordById(round: Round, id: unknown): RecordState | null {
  if (typeof id !== 'number') return null;
  return round.records.find((r) => r.id === id) ?? null;
}

function refreshButtons(): void {
  const active = currentRound !== null;
  const rec = currentRound ? inflightRecord(currentRound) : null;
  toggleBtn.textContent = active ? '停止试听' : '开始试听';
  toggleBtn.classList.toggle('primary', !active);
  toggleBtn.classList.toggle('danger', active);
  freqAInput.disabled = active;
  freqBInput.disabled = active;
  recordBtn.disabled = !active || rec !== null;
  recordBtn.textContent = rec
    ? '留样进行中…（停止时按实际录点核对）'
    : `留样 ${RECORD_SECONDS} 秒`;
  setAdjustEnabled(active);
}

function parseFreq(input: HTMLInputElement): number | null {
  const v = Number.parseFloat(input.value);
  if (!Number.isFinite(v) || v < 20 || v > 5000) return null;
  return v;
}

function postToRound(round: Round, msg: Record<string, unknown>): void {
  try {
    round.node.port.postMessage(msg);
  } catch {
    // 端口可能随节点关闭而不可用；结局消息走的是 worklet→主线程方向，这里仅影响控制消息
  }
}

/** 关闭一轮的音频图；幂等。已在主线程消息队列里的 worklet 消息不受影响。 */
function teardownRound(round: Round): void {
  if (round.closed) return;
  round.closed = true;
  if (round.teardownTimer !== null) {
    clearTimeout(round.teardownTimer);
    round.teardownTimer = null;
  }
  try {
    round.node.disconnect();
  } catch {
    /* 节点可能已断开 */
  }
  void round.ctx.close().catch(() => undefined);
}

function armTeardownWatchdog(round: Round): void {
  if (round.teardownTimer !== null) clearTimeout(round.teardownTimer);
  round.teardownTimer = setTimeout(() => {
    teardownRound(round);
  }, STOP_WATCHDOG_MS);
}

async function startAudition(): Promise<void> {
  const fa = parseFreq(freqAInput);
  const fb = parseFreq(freqBInput);
  if (fa === null || fb === null) {
    setStatus('频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }

  // 在点击手势的同步调用段内创建 AudioContext，保证浏览器允许发声
  const audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule(new URL('./audio/reed-worklet.js', import.meta.url));
  const node = new AudioWorkletNode(audioCtx, 'reed-beat-processor');

  const roundId = (roundSeq += 1);
  const round: Round = {
    roundId,
    ctx: audioCtx,
    node,
    freqA: fa,
    currentFreqB: fb,
    records: [],
    closed: false,
    teardownTimer: null,
    held: false,
    heldQueue: [],
  };
  // 关键：每个轮次的节点绑定各自的闭包处理器。旧轮次晚到的消息只会进入旧 Round，
  // 不可能写入新轮次的记录或覆盖新轮次状态。
  node.port.onmessage = (e: MessageEvent) => {
    handleWorkletMessage(round, e.data as Record<string, unknown>);
  };
  node.connect(audioCtx.destination);
  node.port.postMessage({ type: 'init', freqA: fa, freqB: fb, round: roundId });

  rounds.set(roundId, round);
  currentRound = round;
  auditionActive = true;
  lastFreqA = fa;
  lastFreqB = fb;

  newFreqBInput.value = String(fb);
  freqSlider.value = String(Math.min(460, Math.max(420, fb)));
  refreshButtons();
  setStatus(
    `试听中（第 ${roundId} 轮）：A=${fa.toFixed(1)} Hz，B=${fb.toFixed(1)} Hz，拍频≈${Math.abs(fa - fb).toFixed(2)} Hz。可随时调整 B 并留样。`,
  );
}

function stopAudition(): void {
  const round = currentRound;
  if (!round) return;

  // UI 立即回到“未试听”，用户可以马上重开新一轮；旧轮次的留样结局在后台归位。
  currentRound = null;
  auditionActive = false;
  refreshButtons();

  const rec = inflightRecord(round);
  if (rec) {
    // 不在主线程预判“未满”：请工作线程按停播瞬间实际录下的样点数回报权威结局。
    // 若 2 秒已在音频线程录满，recdone 可能已在消息队列中，stopRecord 会被 worklet 安全忽略。
    rec.phase = 'finishing';
    rec.stopRequested = true;
    postToRound(round, { type: 'stopRecord', id: rec.id });
    armTeardownWatchdog(round);
    setStatus(
      `停止试听：留样 #${rec.id} 正在按实际录到的样点核对——录满 ${RECORD_SECONDS} 秒即归档 WAV，未满则仅作废本次，旧档案不受影响…`,
    );
  } else {
    setStatus('试听已停止。');
    teardownRound(round);
  }
}

function applyFrequency(): void {
  const round = currentRound;
  if (!auditionActive || !round) return;
  const next = parseFreq(newFreqBInput);
  if (next === null) {
    setStatus('新频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }
  if (Math.abs(next - round.currentFreqB) < 1e-9) {
    setStatus(`频率未变化（B 仍为 ${round.currentFreqB.toFixed(1)} Hz），不产生换频记录。`);
    return;
  }
  // 工作线程在下一个音频块开头按原相位接续，并回传带精确帧号的生效事件
  postToRound(round, { type: 'setFreqB', freq: next });
  setStatus(`换频请求已发出：B → ${next.toFixed(1)} Hz，等待音频线程在下一块边界生效…`);
}

function startRecording(): void {
  const round = currentRound;
  if (!auditionActive || !round || inflightRecord(round)) return;

  recordSeq += 1;
  const lengthFrames = Math.round(round.ctx.sampleRate * RECORD_SECONDS);
  const rec: RecordState = {
    token: `${round.roundId}:${recordSeq}`,
    roundId: round.roundId,
    id: recordSeq,
    requestedLength: lengthFrames,
    sampleRate: round.ctx.sampleRate,
    startFrame: null,
    chunks: [],
    candidates: [],
    phase: 'recording',
    stopRequested: false,
    capturedFrames: null,
    finalLength: null,
    archive: null,
  };
  round.records.push(rec);
  postToRound(round, { type: 'startRecord', id: rec.id, lengthFrames });
  refreshButtons();
  setStatus(
    `留样 #${recordSeq}（第 ${round.roundId} 轮）开始：录制接下来 ${RECORD_SECONDS} 秒实际合成声，期间可继续调频；停止时以实际录点为准。`,
  );
}

// ---- worklet 消息路由（按轮次闭包进入）----

function handleWorkletMessage(round: Round, msg: Record<string, unknown>): void {
  // 测试缝：挂起时把消息存入该轮队列，释放时按到达顺序补分发，确定性模拟“结果迟到”
  if (round.held) {
    round.heldQueue.push(msg);
    return;
  }
  dispatchWorkletMessage(round, msg);
}

function dispatchWorkletMessage(round: Round, msg: Record<string, unknown>): void {
  switch (msg.type) {
    case 'freqchange':
      onFreqChange(round, msg);
      break;
    case 'recording':
      onRecordingAck(round, msg);
      break;
    case 'recchunk':
      onRecChunk(round, msg);
      break;
    case 'recdone':
      onRecDone(round, msg);
      break;
    case 'reccancelled':
      onRecCancelled(round, msg);
      break;
    default:
      break;
  }
}

function onFreqChange(round: Round, msg: Record<string, unknown>): void {
  eventSeq += 1;
  const frame = msg.frame as number;
  const evt: FreqChangeEvent = {
    seq: eventSeq,
    roundId: round.roundId,
    freq: msg.freq as number,
    frame,
    contextTimeSec: Number.isFinite(round.ctx.sampleRate) ? frame / round.ctx.sampleRate : 0,
  };
  round.currentFreqB = evt.freq;
  sessionLog.push(evt);
  appendLiveLogRow(evt);

  // 挂到本轮当前在途记录作为候选；是否进清单在终稿时按实际录音区间精确过滤
  const rec = inflightRecord(round);
  if (rec) rec.candidates.push(evt);

  // 状态提示只归当前正在操作的轮次：旧轮迟到消息不得覆盖新一轮的提示
  if (currentRound === round) {
    lastFreqB = evt.freq;
    setStatus(
      `换频生效（第 ${round.roundId} 轮）：B=${evt.freq.toFixed(1)} Hz @帧 ${frame}（相位连续）。录音区间内的换频会记入该留样清单。`,
    );
  }
}

function onRecordingAck(round: Round, msg: Record<string, unknown>): void {
  const rec = findRecordById(round, msg.id);
  if (!rec || rec.phase === 'archived' || rec.phase === 'voided') return;
  if (typeof msg.startFrame === 'number') rec.startFrame = msg.startFrame;
}

function onRecChunk(round: Round, msg: Record<string, unknown>): void {
  const rec = findRecordById(round, msg.id);
  if (!rec || (rec.phase !== 'recording' && rec.phase !== 'finishing')) return;
  const samples = msg.samples as Float32Array | undefined;
  if (samples instanceof Float32Array) rec.chunks.push(samples);
}

function onRecDone(round: Round, msg: Record<string, unknown>): void {
  const rec = findRecordById(round, msg.id);
  if (!rec || rec.phase === 'archived') return;

  // 以工作线程回报的“实际录得帧数”为准（停播竞态下可能与请求帧数同值或一致）
  const actualLength =
    typeof msg.lengthFrames === 'number' ? msg.lengthFrames : rec.requestedLength;
  const startFrame = typeof msg.startFrame === 'number' ? msg.startFrame : rec.startFrame;
  const sampleRate = typeof msg.sampleRate === 'number' ? msg.sampleRate : rec.sampleRate;
  if (startFrame !== null) rec.startFrame = startFrame;
  rec.capturedFrames = actualLength;

  finalizeArchive(round, rec, sampleRate, actualLength);
  refreshButtons();

  // 若是“停止试听”触发的核对，结局已归位，关闭这一轮的音频图
  if (rec.stopRequested) teardownRound(round);
}

function onRecCancelled(round: Round, msg: Record<string, unknown>): void {
  const rec = findRecordById(round, msg.id);
  if (!rec || rec.phase === 'voided') return;

  const captured = typeof msg.capturedFrames === 'number' ? msg.capturedFrames : 0;
  rec.phase = 'voided';
  rec.capturedFrames = captured;
  rec.finalLength = 0;
  rec.chunks = []; // 未录满：采样随本次记录一起丢弃，绝不编码 WAV

  refreshButtons();
  if (currentRound === null || currentRound === round) {
    setStatus(
      `留样 #${rec.id}（第 ${round.roundId} 轮）作废：停止时实际只录到 ${captured}/${rec.requestedLength} 帧` +
        `（未满 ${RECORD_SECONDS} 秒），本次留样丢弃；此前完成的 WAV 档案与全部换频记录照留。`,
    );
  }
  if (rec.stopRequested) teardownRound(round);
}

function finalizeArchive(
  round: Round,
  rec: RecordState,
  sampleRate: number,
  actualLength: number,
): void {
  const total = rec.chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of rec.chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }

  const startFrame = rec.startFrame ?? 0;
  // 正常顺序下终块先于 recdone 到达，merged.length === actualLength；min 仅作防御
  const lengthFrames = Math.max(0, Math.min(actualLength, merged.length));
  const blob = encodeWav(merged.subarray(0, lengthFrames), sampleRate);
  const blobUrl = URL.createObjectURL(blob);

  // 换频清单只列录音区间 [startFrame, startFrame + lengthFrames) 内实际生效的变化。
  // 事件帧就是“新频率第一帧”的全局帧号，与 WAV 第一帧同一坐标系：
  //   WAV 样点号 = 事件帧号 − 录音起始帧号
  const endFrame = startFrame + lengthFrames;
  const events: RecordedEvent[] = rec.candidates
    .filter((e) => e.frame >= startFrame && e.frame < endFrame)
    .map((e) => ({ ...e, sampleIndex: e.frame - startFrame }))
    .sort((a, b) => a.frame - b.frame || a.seq - b.seq);

  const sample: ArchivedSample = {
    id: rec.id,
    roundId: rec.roundId,
    createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    blobUrl,
    sizeBytes: blob.size,
    sampleRate,
    lengthFrames,
    startFrame,
    events,
  };

  rec.phase = 'archived';
  rec.finalLength = lengthFrames;
  rec.archive = sample;
  archive.push(sample);
  renderSample(sample);

  // 仅当用户仍停留在该轮（或已停止且未重开）时更新主状态行；
  // 若新一轮已在进行，旧留样只安静地进入档案区，不打断新一轮提示。
  if (currentRound === null || currentRound === round) {
    setStatus(
      rec.stopRequested
        ? `停止核对完成：留样 #${sample.id} 在停播时已实际录满 ${lengthFrames} 帧` +
            `（${(lengthFrames / sampleRate).toFixed(3)} 秒），按实际录点归档并可下载 WAV；` +
            `录音区间内 ${events.length} 次换频实际生效，样点号与 WAV 一一对应。`
        : `留样 #${sample.id} 完成：${lengthFrames} 帧 / ${(lengthFrames / sampleRate).toFixed(3)} 秒，` +
            `${events.length} 次换频落在录音区间内。WAV 已可下载。`,
    );
  }
}

function appendLiveLogRow(evt: FreqChangeEvent): void {
  const empty = liveLogBody.querySelector('.empty');
  empty?.remove();
  const tr = document.createElement('tr');
  tr.dataset.roundId = String(evt.roundId);
  tr.dataset.seq = String(evt.seq);
  tr.innerHTML =
    `<td>${evt.seq}</td>` +
    `<td><span class="round-tag">第 ${evt.roundId} 轮</span></td>` +
    `<td>${evt.freq.toFixed(1)}</td>` +
    `<td>${evt.frame}</td>` +
    `<td>${evt.contextTimeSec.toFixed(4)}</td>`;
  liveLogBody.appendChild(tr);
}

function renderSample(sample: ArchivedSample): void {
  const placeholder = samplesList.querySelector('.hint');
  placeholder?.remove();

  const card = document.createElement('div');
  card.className = 'sample-card';
  card.dataset.sampleId = String(sample.id);
  card.dataset.roundId = String(sample.roundId);
  const rows = sample.events.length
    ? sample.events
        .map(
          (e) =>
            `<tr><td>${e.seq}</td><td>${e.freq.toFixed(1)}</td><td>${e.sampleIndex}</td>` +
            `<td>${(e.sampleIndex / sample.sampleRate).toFixed(4)}</td></tr>`,
        )
        .join('')
    : '<tr class="empty"><td colspan="4">录音区间内没有换频</td></tr>';

  card.innerHTML =
    `<div class="sample-head">
       <strong>留样 #${sample.id}</strong>
       <span class="round-tag">第 ${sample.roundId} 轮</span>
       <span>${sample.createdAt} · ${sample.sampleRate} Hz · ${sample.lengthFrames} 帧 · ${sample.sizeBytes} 字节</span>
       <a class="download" href="${sample.blobUrl}" download="reed-beat-sample-${sample.id}.wav">下载 WAV</a>
     </div>
     <table>
       <thead><tr><th>换频流水 #</th><th>生效频率 (Hz)</th><th>WAV 样点号</th><th>WAV 内时刻 (s)</th></tr></thead>
       <tbody>${rows}</tbody>
     </table>`;
  samplesList.prepend(card);
}

// ---- 事件绑定 ----
toggleBtn.addEventListener('click', () => {
  if (auditionActive) stopAudition();
  else void startAudition();
});
recordBtn.addEventListener('click', startRecording);
applyBtn.addEventListener('click', applyFrequency);
newFreqBInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') applyFrequency();
});
freqSlider.addEventListener('input', () => {
  newFreqBInput.value = freqSlider.value;
});
freqSlider.addEventListener('change', applyFrequency);

// 初始状态与 HTML 的 disabled 属性保持一致，并统一按钮文案/样式
refreshButtons();

// ---- 测试钩子（供浏览器自动化核对，不影响正常使用）----
interface DebugRecordState {
  id: number;
  phase: RecordPhase;
  requestedLength: number;
  startFrame: number | null;
  capturedFrames: number | null;
  finalLength: number | null;
  chunkFrames: number;
  candidateCount: number;
  archivedEventCount: number;
  archiveId: number | null;
}

interface DebugRoundState {
  roundId: number;
  active: boolean;
  closed: boolean;
  held: boolean;
  records: DebugRecordState[];
}

interface AppState {
  auditionActive: boolean;
  currentFreqA: number;
  currentFreqB: number;
  sessionLog: FreqChangeEvent[];
  archive: ArchivedSample[];
  rounds: DebugRoundState[];
}

interface TestApi {
  getState: () => AppState;
  getLatestWav: () => Promise<ArrayBuffer | null>;
  getWavById: (id: number) => Promise<ArrayBuffer | null>;
  getRounds: () => DebugRoundState[];
  /** 挂起/释放指定轮次的 worklet→主线程消息（确定性模拟结果迟到） */
  holdRound: (roundId: number, hold: boolean) => boolean;
}

function summarizeRound(round: Round): DebugRoundState {
  return {
    roundId: round.roundId,
    active: currentRound === round,
    closed: round.closed,
    held: round.held,
    records: round.records.map((r) => ({
      id: r.id,
      phase: r.phase,
      requestedLength: r.requestedLength,
      startFrame: r.startFrame,
      capturedFrames: r.capturedFrames,
      finalLength: r.finalLength,
      chunkFrames: r.chunks.reduce((n, c) => n + c.length, 0),
      candidateCount: r.candidates.length,
      archivedEventCount: r.archive ? r.archive.events.length : 0,
      archiveId: r.archive ? r.archive.id : null,
    })),
  };
}

function wavBufferFor(sample: ArchivedSample | undefined): Promise<ArrayBuffer | null> {
  if (!sample) return Promise.resolve(null);
  return fetch(sample.blobUrl).then((res) => res.arrayBuffer());
}

(window as unknown as { __app: TestApi }).__app = {
  getState: () => ({
    auditionActive,
    currentFreqA: currentRound?.freqA ?? lastFreqA,
    currentFreqB: currentRound?.currentFreqB ?? lastFreqB,
    sessionLog: [...sessionLog],
    archive: archive.map((s) => ({ ...s, events: [...s.events] })),
    rounds: [...rounds.values()].map(summarizeRound),
  }),
  getLatestWav: () => wavBufferFor(archive[archive.length - 1]),
  getWavById: (id: number) => wavBufferFor(archive.find((s) => s.id === id)),
  getRounds: () => [...rounds.values()].map(summarizeRound),
  holdRound: (roundId: number, hold: boolean) => {
    const round = rounds.get(roundId);
    if (!round) return false;
    round.held = hold;
    if (!hold) {
      const queued = round.heldQueue.splice(0, round.heldQueue.length);
      for (const msg of queued) dispatchWorkletMessage(round, msg);
    }
    return true;
  },
};
