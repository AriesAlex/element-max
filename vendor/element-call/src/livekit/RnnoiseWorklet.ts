/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import createRnnoise from "@jitsi/rnnoise-wasm/dist/rnnoise-sync.js";

declare abstract class AudioWorkletProcessor {
  public readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new () => AudioWorkletProcessor,
): void;

const frameSize = 480;

class RnnoiseWorklet extends AudioWorkletProcessor {
  private processor?: {
    module: ReturnType<typeof createRnnoise>;
    state: number;
    framePointer: number;
    position: number;
  };

  public constructor() {
    super();
    this.port.onmessage = ({ data }) => {
      if (data === "destroy") this.destroy();
    };
    try {
      const module = createRnnoise();
      const state = module._rnnoise_create(0);
      const framePointer = module._malloc(
        frameSize * Float32Array.BYTES_PER_ELEMENT,
      );
      if (!state || !framePointer) {
        if (state) module._rnnoise_destroy(state);
        if (framePointer) module._free(framePointer);
        throw new Error("RNNoise allocation failed");
      }
      const offset = framePointer / Float32Array.BYTES_PER_ELEMENT;
      module.HEAPF32.fill(0, offset, offset + frameSize);
      this.processor = { module, state, framePointer, position: 0 };
      this.port.postMessage({ type: "ready" });
    } catch (error) {
      this.fail(error);
    }
  }

  public process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    const processor = this.processor;
    if (!processor) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output) return true;
    const { module, state, framePointer } = processor;
    const offset = framePointer / Float32Array.BYTES_PER_ELEMENT;
    try {
      for (let i = 0; i < output.length; i++) {
        // Read the previous output before replacing it with new input. This
        // bridges arbitrary render quanta with exactly one hop of buffering.
        // RNNoise uses floats in 16-bit PCM units; Web Audio uses [-1, 1].
        output[i] = module.HEAPF32[offset + processor.position] / 32768;
        module.HEAPF32[offset + processor.position] = (input?.[i] ?? 0) * 32768;
        if (++processor.position === frameSize) {
          module._rnnoise_process_frame(state, framePointer, framePointer);
          processor.position = 0;
        }
      }
      return true;
    } catch (error) {
      this.fail(error);
      return false;
    }
  }

  private fail(error: unknown): void {
    this.port.postMessage({ type: "error", error: String(error) });
    this.destroy();
  }

  private destroy(): void {
    if (this.processor) {
      const { module, state, framePointer } = this.processor;
      module._rnnoise_destroy(state);
      module._free(framePointer);
      this.processor = undefined;
    }
    this.port.close();
  }
}

registerProcessor("element-max-microphone", RnnoiseWorklet);
