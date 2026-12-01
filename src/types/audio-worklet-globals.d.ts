/**
 * AudioWorklet 全局环境声明。
 * TypeScript 5.6 的内置 DOM/WebWorker lib 未包含 worklet 全局作用域
 * （AudioWorkletProcessor / registerProcessor / 全局 sampleRate），在此补齐。
 */

declare class AudioWorkletProcessor {
  readonly port: MessagePort;
  constructor(options?: AudioWorkletNodeOptions);
  process(inputs: Float32Array[][], outputs: Float32Array[][], parameters: Record<string, Float32Array>): boolean;
}

declare function registerProcessor(
  name: string,
  processorCtor: new (options?: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void;

declare const sampleRate: number;
