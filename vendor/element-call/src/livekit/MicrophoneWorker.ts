/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createDpdfnetEngine } from "./DpdfnetEngine";

self.onmessage = async () => {
  self.onmessage = null;
  try {
    const engine = await createDpdfnetEngine();
    self.onmessage = ({ data }: MessageEvent<{ port: MessagePort }>) => {
      self.onmessage = null;
      const port = data.port;
      let failed = false;
      let pending = Promise.resolve();
      port.onmessage = ({
        data,
      }: MessageEvent<{ index: number; frame: Float32Array }>) => {
        // The worklet's fixed buffer pool bounds this queue. Stateful inference
        // must complete in capture order, even though ONNX returns promises.
        pending = pending
          .then(async () => {
            if (failed) return;
            await engine.process(data.frame, data.frame);
            port.postMessage(data, [data.frame.buffer]);
          })
          .catch((error: unknown) => {
            failed = true;
            port.close();
            self.postMessage({ type: "error", error: String(error) });
            self.close();
          });
      };
    };
    self.postMessage({ type: "ready", frameSize: engine.frameSize });
  } catch (error) {
    self.postMessage({ type: "error", error: String(error) });
    self.close();
  }
};
