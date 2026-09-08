/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

declare abstract class AudioWorkletProcessor {
  public readonly port: MessagePort;
}
declare function registerProcessor(
  name: string,
  processor: new (options: AudioWorkletNodeOptions) => AudioWorkletProcessor,
): void;

// One hop collects input; the next two give worker inference and scheduling
// a bounded deadline. This adds 30 ms for DPDFNet's 480-sample hop.
const bufferedFrames = 3;

class AsyncMicrophoneWorklet extends AudioWorkletProcessor {
  private readonly frames = new Map<number, Float32Array>();
  private readonly free: Float32Array[];
  private input: Float32Array;
  private output?: Float32Array;
  private worker?: MessagePort;
  private position = 0;
  private index = 0;
  private missingOutput = false;
  private droppedFrames = 0;
  private stopped = false;

  public constructor(options: AudioWorkletNodeOptions) {
    super();
    const { frameSize } = options.processorOptions as { frameSize: number };
    // Windows can briefly deschedule inference during unrelated CPU work.
    // Allow half a second to catch up while discarding late output; this bound
    // consumes about 100 KB and does not extend the three-hop playback delay.
    const maxPendingFrames = Math.ceil(24000 / frameSize);
    this.free = Array.from(
      { length: maxPendingFrames + bufferedFrames },
      () => new Float32Array(frameSize),
    );
    this.input = new Float32Array(frameSize);
    this.port.onmessage = ({ data }: MessageEvent<MessagePort | "destroy">) => {
      if (data === "destroy") {
        this.destroy();
        return;
      }
      this.worker = data;
      data.onmessage = ({
        data,
      }: MessageEvent<{ index: number; frame: Float32Array }>) => {
        const current = this.index - bufferedFrames;
        // Keep the audio clock fixed: late speech must never play out of order.
        if (
          data.index < current ||
          (data.index === current && this.position > 0)
        ) {
          this.free.push(data.frame);
        } else this.frames.set(data.index, data.frame);
      };
      this.port.postMessage({ type: "ready" });
    };
  }

  public process(inputs: Float32Array[][], outputs: Float32Array[][]): boolean {
    if (this.stopped) return false;
    const input = inputs[0]?.[0];
    const output = outputs[0]?.[0];
    if (!output || !this.worker) return true;

    for (let i = 0; i < output.length; i++) {
      if (this.position === 0) {
        const wanted = this.index - bufferedFrames;
        this.output = this.frames.get(wanted);
        this.frames.delete(wanted);
        if (wanted >= 0 && !this.output) {
          this.droppedFrames++;
          if (!this.missingOutput)
            this.port.postMessage({
              type: "underrun",
              droppedFrames: this.droppedFrames,
            });
          this.missingOutput = true;
        } else this.missingOutput = false;
      }
      output[i] = this.output?.[this.position] ?? 0;
      // A temporarily absent input is silence, not a paused audio timeline.
      this.input[this.position] = input?.[i] ?? 0;
      if (++this.position === this.input.length) {
        if (this.output) this.free.push(this.output);
        this.output = undefined;
        const frame = this.input;
        const next = this.free.pop();
        if (!next) {
          this.fail("Microphone inference exhausted its audio buffer");
          return false;
        }
        this.input = next;
        this.worker.postMessage({ index: this.index++, frame }, [frame.buffer]);
        this.position = 0;
      }
    }
    return true;
  }

  private fail(error: string): void {
    this.port.postMessage({ type: "error", error });
    this.destroy();
  }

  private destroy(): void {
    this.stopped = true;
    this.worker?.close();
    this.port.close();
  }
}

registerProcessor("element-max-microphone", AsyncMicrophoneWorklet);
