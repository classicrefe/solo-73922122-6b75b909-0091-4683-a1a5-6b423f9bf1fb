/**
 * ReedBeatProcessor（AudioWorklet，纯 JavaScript：worklet 模块不经 Vite 转译，
 * 构建时作为静态资源输出，浏览器需能直接解析）。
 *
 * 在音频渲染线程合成两支等幅正弦簧音的叠加：
 *   out = 0.5 * sin(phaseA) + 0.5 * sin(phaseB)
 *
 * 关键设计：
 *  - 频率切换只改变相位增量，相位变量本身保留，因此换频是“接着原相位发声”，无断点。
 *  - 所有频率切换在 process 块边界生效，并以工作线程帧计数器（采样帧号）打时间戳，
 *    录音也在同一帧号体系内，所以事件在 WAV 中的样点号可精确换算。
 *  - 录音直接抓取实际送往输出的同一批采样，保证“录下的就是听到的合成声”。
 */

const TWO_PI = 2 * Math.PI;
const CHUNK_FRAMES = 4096;

class ReedBeatProcessor extends AudioWorkletProcessor {
  constructor() {
    super();
    this.phaseA = 0;
    this.phaseB = 0;
    this.freqA = 440;
    this.freqB = 440;
    this.pendingFreqB = null;

    /** 自处理器启动以来累计的采样帧号（每帧 = 一个采样点） */
    this.frame = 0;

    this.recording = false;
    this.recordId = 0;
    this.recordLength = 0;
    this.recordStartFrame = 0;
    this.recordedFrames = 0;
    this.chunk = new Float32Array(CHUNK_FRAMES);
    this.chunkUsed = 0;

    this.port.onmessage = (event) => {
      const msg = event.data;
      switch (msg.type) {
        case 'init':
          this.freqA = msg.freqA;
          this.freqB = msg.freqB;
          this.pendingFreqB = null;
          break;
        case 'setFreqB':
          // 不在音频块中间突变；下一个 process 块开头统一生效并打帧号
          this.pendingFreqB = msg.freq;
          break;
        case 'startRecord':
          // 录音从下一个 process 块的第一帧开始
          this.recording = true;
          this.recordId = msg.id;
          this.recordLength = msg.lengthFrames;
          this.recordedFrames = 0;
          this.chunkUsed = 0;
          this.recordStartFrame = this.frame;
          this.port.postMessage({
            type: 'recording',
            id: this.recordId,
            startFrame: this.recordStartFrame,
          });
          break;
        case 'cancelRecord':
          if (this.recording && this.recordId === msg.id) {
            this.finishRecording(false);
          }
          break;
      }
    };
  }

  process(_inputs, outputs) {
    const output = outputs[0];
    const mono = output[0];
    const blockSize = mono.length;

    // 块边界统一应用待生效的频率，事件帧号 = 新频率第一帧的全局帧号
    if (this.pendingFreqB !== null) {
      this.freqB = this.pendingFreqB;
      this.pendingFreqB = null;
      this.port.postMessage({
        type: 'freqchange',
        freq: this.freqB,
        frame: this.frame,
      });
    }

    const sr = sampleRate;
    const incA = (TWO_PI * this.freqA) / sr;
    const incB = (TWO_PI * this.freqB) / sr;

    for (let i = 0; i < blockSize; i++) {
      // 两支簧等幅（各 0.5），叠加后峰值不超过 1，不会削波
      const sample = 0.5 * Math.sin(this.phaseA) + 0.5 * Math.sin(this.phaseB);
      for (let ch = 0; ch < output.length; ch++) {
        output[ch][i] = sample;
      }

      // 相位连续：只改增量、不清零相位
      this.phaseA = (this.phaseA + incA) % TWO_PI;
      this.phaseB = (this.phaseB + incB) % TWO_PI;

      if (this.recording) {
        this.chunk[this.chunkUsed++] = sample;
        this.recordedFrames++;
        if (this.chunkUsed === CHUNK_FRAMES) {
          this.flushChunk();
        }
        if (this.recordedFrames === this.recordLength) {
          this.finishRecording(true);
        }
      }
    }

    this.frame += blockSize;
    return true;
  }

  flushChunk() {
    if (this.chunkUsed === 0) return;
    const payload = this.chunk.slice(0, this.chunkUsed);
    this.port.postMessage(
      { type: 'recchunk', id: this.recordId, samples: payload },
      [payload.buffer],
    );
    this.chunk = new Float32Array(CHUNK_FRAMES);
    this.chunkUsed = 0;
  }

  finishRecording(completed) {
    if (completed) {
      this.flushChunk();
      this.port.postMessage({
        type: 'recdone',
        id: this.recordId,
        startFrame: this.recordStartFrame,
        lengthFrames: this.recordedFrames,
        sampleRate,
      });
    } else {
      this.chunkUsed = 0;
      this.port.postMessage({
        type: 'reccancelled',
        id: this.recordId,
        startFrame: this.recordStartFrame,
        capturedFrames: this.recordedFrames,
      });
    }
    this.recording = false;
    this.recordId = 0;
    this.recordedFrames = 0;
  }
}

registerProcessor('reed-beat-processor', ReedBeatProcessor);
