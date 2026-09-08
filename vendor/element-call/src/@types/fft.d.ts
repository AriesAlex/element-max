/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

declare module "fft" {
  class Complex {
    constructor(size: number, inverse: boolean);
    simple(
      output: Float32Array,
      input: Float32Array,
      type: "real" | "complex",
    ): void;
  }

  const FFT: { complex: typeof Complex };
  export default FFT;
}
