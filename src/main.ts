import { encodeWav } from './audio/wav';
import './style.css';

interface FreqChangeEvent {
  seq: number;
  freq: number;
  frame: number; // 工作线程全局帧号（= AudioContext 采样帧号）
  contextTimeSec: number;
}

interface RecordedEvent extends FreqChangeEvent {
  sampleIndex: number; // 在本份 WAV 中的样点号（0 = WAV 第一帧）
}

interface ActiveRecord {
  id: number;
  startFrame: number;
  lengthFrames: number;
  chunks: Float32Array[];
  events: RecordedEvent[];
  cancelled: boolean;
}

interface ArchivedSample {
  id: number;
  createdAt: string;
  blobUrl: string;
  sizeBytes: number;
  sampleRate: number;
  lengthFrames: number;
  startFrame: number;
  events: RecordedEvent[];
}

const RECORD_SECONDS = 2;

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

let ctx: AudioContext | null = null;
let workletNode: AudioWorkletNode | null = null;
let auditionActive = false;
let currentFreqA = 440;
let currentFreqB = 440;
let eventSeq = 0;
let recordSeq = 0;
let activeRecord: ActiveRecord | null = null;
const archive: ArchivedSample[] = [];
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

function refreshButtons(): void {
  toggleBtn.textContent = auditionActive ? '停止试听' : '开始试听';
  toggleBtn.classList.toggle('primary', !auditionActive);
  toggleBtn.classList.toggle('danger', auditionActive);
  freqAInput.disabled = auditionActive;
  freqBInput.disabled = auditionActive;
  recordBtn.disabled = !auditionActive || activeRecord !== null;
  recordBtn.textContent = activeRecord ? '留样进行中…（停止试听即作废）' : `留样 ${RECORD_SECONDS} 秒`;
  setAdjustEnabled(auditionActive);
}

function parseFreq(input: HTMLInputElement): number | null {
  const v = Number.parseFloat(input.value);
  if (!Number.isFinite(v) || v < 20 || v > 5000) return null;
  return v;
}

async function startAudition(): Promise<void> {
  const fa = parseFreq(freqAInput);
  const fb = parseFreq(freqBInput);
  if (fa === null || fb === null) {
    setStatus('频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }

  const audioCtx = new AudioContext();
  await audioCtx.audioWorklet.addModule(new URL('./audio/reed-worklet.js', import.meta.url));
  const node = new AudioWorkletNode(audioCtx, 'reed-beat-processor');
  node.port.onmessage = (e: MessageEvent) => handleWorkletMessage(e.data);
  node.connect(audioCtx.destination);
  node.port.postMessage({ type: 'init', freqA: fa, freqB: fb });

  ctx = audioCtx;
  workletNode = node;
  currentFreqA = fa;
  currentFreqB = fb;
  eventSeq = 0;
  newFreqBInput.value = String(fb);
  freqSlider.value = String(Math.min(460, Math.max(420, fb)));
  auditionActive = true;
  refreshButtons();
  setStatus(
    `试听中：A=${fa.toFixed(1)} Hz，B=${fb.toFixed(1)} Hz，拍频≈${Math.abs(fa - fb).toFixed(2)} Hz。可随时调整 B 并留样。`,
  );
}

function stopAudition(): void {
  // 录音未满就停止 → 通知工作线程作废本次录音
  if (activeRecord && !activeRecord.cancelled) {
    activeRecord.cancelled = true;
    workletNode?.port.postMessage({ type: 'cancelRecord', id: activeRecord.id });
    setStatus('试听已停止：未满 2 秒，本次留样作废；此前的留样与换频记录保留。');
  } else {
    setStatus('试听已停止。');
  }

  try {
    workletNode?.disconnect();
  } catch {
    /* 节点可能已关闭 */
  }
  void ctx?.close();
  ctx = null;
  workletNode = null;
  auditionActive = false;
  activeRecord = null;
  refreshButtons();
}

function applyFrequency(): void {
  if (!auditionActive || !workletNode) return;
  const next = parseFreq(newFreqBInput);
  if (next === null) {
    setStatus('新频率无效：请输入 20–5000 Hz 之间的数值。');
    return;
  }
  if (Math.abs(next - currentFreqB) < 1e-9) {
    setStatus(`频率未变化（B 仍为 ${currentFreqB.toFixed(1)} Hz），不产生换频记录。`);
    return;
  }
  // 工作线程在下一个音频块开头按原相位接续，并回传带精确帧号的生效事件
  workletNode.port.postMessage({ type: 'setFreqB', freq: next });
  setStatus(`换频请求已发出：B → ${next.toFixed(1)} Hz，等待音频线程在下一块边界生效…`);
}

function startRecording(): void {
  if (!auditionActive || !workletNode || !ctx || activeRecord) return;
  recordSeq += 1;
  const lengthFrames = Math.round(ctx.sampleRate * RECORD_SECONDS);
  activeRecord = {
    id: recordSeq,
    startFrame: 0,
    lengthFrames,
    chunks: [],
    events: [],
    cancelled: false,
  };
  workletNode.port.postMessage({
    type: 'startRecord',
    id: recordSeq,
    lengthFrames,
  });
  refreshButtons();
  setStatus(`留样 #${recordSeq} 开始：录制接下来 ${RECORD_SECONDS} 秒实际合成声，期间可继续调频。`);
}

function handleWorkletMessage(msg: Record<string, unknown>): void {
  switch (msg.type) {
    case 'freqchange': {
      eventSeq += 1;
      const evt: FreqChangeEvent = {
        seq: eventSeq,
        freq: msg.freq as number,
        frame: msg.frame as number,
        contextTimeSec: ctx ? (msg.frame as number) / ctx.sampleRate : 0,
      };
      currentFreqB = evt.freq;
      sessionLog.push(evt);
      appendLiveLogRow(evt);
      if (activeRecord && evt.frame >= activeRecord.startFrame) {
        activeRecord.events.push({ ...evt, sampleIndex: evt.frame - activeRecord.startFrame });
      }
      setStatus(
        `换频生效：B=${evt.freq.toFixed(1)} Hz @帧 ${evt.frame}（相位连续）。录音中的换频会记入留样清单。`,
      );
      break;
    }
    case 'recording':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        activeRecord.startFrame = msg.startFrame as number;
      }
      break;
    case 'recchunk':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        activeRecord.chunks.push(msg.samples as Float32Array);
      }
      break;
    case 'recdone':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        finalizeRecording(activeRecord, msg.sampleRate as number, msg.lengthFrames as number);
        activeRecord = null;
        refreshButtons();
      }
      break;
    case 'reccancelled':
      if (activeRecord && activeRecord.id === (msg.id as number)) {
        const expectedLength = activeRecord.lengthFrames;
        const captured = msg.capturedFrames as number;
        activeRecord = null;
        refreshButtons();
        setStatus(
          `留样 #${msg.id as number} 作废（仅录到 ${captured}/${expectedLength} 帧，` +
            `未满 ${RECORD_SECONDS} 秒）。上一份录音与换频记录保留。`,
        );
      }
      break;
  }
}

function finalizeRecording(rec: ActiveRecord, sampleRate: number, lengthFrames: number): void {
  const total = rec.chunks.reduce((n, c) => n + c.length, 0);
  const merged = new Float32Array(total);
  let offset = 0;
  for (const chunk of rec.chunks) {
    merged.set(chunk, offset);
    offset += chunk.length;
  }
  const blob = encodeWav(merged.subarray(0, lengthFrames), sampleRate);
  const blobUrl = URL.createObjectURL(blob);
  const sample: ArchivedSample = {
    id: rec.id,
    createdAt: new Date().toLocaleTimeString('zh-CN', { hour12: false }),
    blobUrl,
    sizeBytes: blob.size,
    sampleRate,
    lengthFrames,
    startFrame: rec.startFrame,
    events: rec.events,
  };
  archive.push(sample);
  renderSample(sample);
  setStatus(
    `留样 #${sample.id} 完成：${lengthFrames} 帧 / ${(lengthFrames / sampleRate).toFixed(3)} 秒，` +
      `${sample.events.length} 次换频落在录音内。WAV 已可下载。`,
  );
}

function appendLiveLogRow(evt: FreqChangeEvent): void {
  const empty = liveLogBody.querySelector('.empty');
  empty?.remove();
  const tr = document.createElement('tr');
  tr.innerHTML =
    `<td>${evt.seq}</td>` +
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
  const rows = sample.events.length
    ? sample.events
        .map(
          (e) =>
            `<tr><td>${e.seq}</td><td>${e.freq.toFixed(1)}</td><td>${e.sampleIndex}</td>` +
            `<td>${(e.sampleIndex / sample.sampleRate).toFixed(4)}</td></tr>`,
        )
        .join('')
    : '<tr class="empty"><td colspan="4">录音 2 秒内没有换频</td></tr>';

  card.innerHTML =
    `<div class="sample-head">
       <strong>留样 #${sample.id}</strong>
       <span>${sample.createdAt} · ${sample.sampleRate} Hz · ${sample.lengthFrames} 帧 · ${sample.sizeBytes} 字节</span>
       <a class="download" href="${sample.blobUrl}" download="reed-beat-sample-${sample.id}.wav">下载 WAV</a>
     </div>
     <table>
       <thead><tr><th>#</th><th>生效频率 (Hz)</th><th>WAV 样点号</th><th>WAV 内时刻 (s)</th></tr></thead>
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

// ---- 测试钩子（供浏览器自动化核对，不影响正常使用）----
interface TestApi {
  getState: () => {
    auditionActive: boolean;
    currentFreqA: number;
    currentFreqB: number;
    sessionLog: FreqChangeEvent[];
    archive: ArchivedSample[];
  };
  getLatestWav: () => Promise<ArrayBuffer | null>;
}

(window as unknown as { __app: TestApi }).__app = {
  getState: () => ({
    auditionActive,
    currentFreqA,
    currentFreqB,
    sessionLog: [...sessionLog],
    archive: archive.map((s) => ({ ...s, events: [...s.events] })),
  }),
  getLatestWav: async () => {
    const last = archive[archive.length - 1];
    if (!last) return null;
    const res = await fetch(last.blobUrl);
    return res.arrayBuffer();
  },
};
