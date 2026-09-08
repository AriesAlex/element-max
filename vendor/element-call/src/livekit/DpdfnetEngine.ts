/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import FFT from "fft";
import { env, InferenceSession, Tensor } from "onnxruntime-web/wasm";
import wasmUrl from "onnxruntime-web/ort-wasm-simd-threaded.wasm?url";
import moduleUrl from "onnxruntime-web/ort-wasm-simd-threaded.mjs?url";

import modelUrl from "../../generated/audio/dpdfnet2-48khz-hr.onnx?url";
import { dpdfnetNormalization } from "./DpdfnetNorm";

// Inference already runs in our dedicated microphone worker. Keep its CPU use
// bounded to one thread, with both runtime files bundled alongside the app.
env.wasm.numThreads = 1;
env.wasm.proxy = false;
env.wasm.wasmPaths = {
  wasm: new URL(wasmUrl, import.meta.url).href,
  mjs: new URL(moduleUrl, import.meta.url).href,
};

interface DpdfnetEngine {
  readonly frameSize: number;
  process(input: Float32Array, output: Float32Array): Promise<void>;
  destroy(): Promise<void>;
}

/** The official 48 kHz HR model, with its causal Vorbis STFT and recurrent state. */
export async function createDpdfnetEngine(): Promise<DpdfnetEngine> {
  const response = await fetch(modelUrl);
  if (!response.ok) {
    throw new Error(`Failed to load microphone model: HTTP ${response.status}`);
  }
  const session = await InferenceSession.create(await response.arrayBuffer(), {
    executionProviders: ["wasm"],
  });
  const hop = 480;
  const size = 960;
  const forward = new FFT.complex(size, false);
  const inverse = new FFT.complex(size, true);
  const window = Float32Array.from({ length: size }, (_, i) =>
    Math.sin((Math.PI / 2) * Math.sin((Math.PI * (i + 0.5)) / size) ** 2),
  );
  const history = new Float32Array(size);
  const windowed = new Float32Array(size);
  const spectrum = new Float32Array(size * 2);
  const waveform = new Float32Array(size * 2);
  const overlap = new Float32Array(hop);
  const normalizedState = new Float32Array(56436);
  normalizedState.set(dpdfnetNormalization);
  let state: Tensor = new Tensor("float32", normalizedState, [56436]);
  const spec = new Tensor(
    "float32",
    spectrum.subarray(0, size + 2),
    [1, 1, 481, 2],
  );

  // ONNX Runtime initializes some kernels on first inference. Complete that
  // work before the live audio deadline, preserving the model's initial state.
  try {
    const result = await session.run({ spec, state_in: state });
    for (const tensor of Object.values(result)) tensor.dispose();
  } catch (error) {
    spec.dispose();
    state.dispose();
    await session.release();
    throw error;
  }

  return {
    frameSize: hop,
    async process(input, output): Promise<void> {
      history.copyWithin(0, hop);
      history.set(input, hop);
      for (let i = 0; i < size; i++) windowed[i] = history[i] * window[i];
      forward.simple(spectrum, windowed, "real");

      const result = await session.run({ spec, state_in: state });
      state.dispose();
      state = result.state_out;
      spectrum.set(result.spec_e.data as Float32Array);
      result.spec_e.dispose();

      // Reconstruct the conjugate half required by the complex inverse FFT.
      for (let i = 1; i < hop; i++) {
        spectrum[(size - i) * 2] = spectrum[i * 2];
        spectrum[(size - i) * 2 + 1] = -spectrum[i * 2 + 1];
      }
      inverse.simple(waveform, spectrum, "complex");
      for (let i = 0; i < hop; i++) {
        output[i] = overlap[i] + (waveform[i * 2] * window[i]) / size;
        overlap[i] = (waveform[(i + hop) * 2] * window[i + hop]) / size;
      }
    },
    async destroy(): Promise<void> {
      spec.dispose();
      state.dispose();
      await session.release();
    },
  };
}
