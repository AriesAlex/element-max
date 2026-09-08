/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";

// Only the build machine downloads these files. Vite bundles the verified
// models with the app, so microphone processing has no external network access.
const assets = [
  {
    name: "dpdfnet2-48khz-hr.onnx",
    url: "https://huggingface.co/Ceva-IP/DPDFNet/resolve/dd6818d00f50c836fed43a6243ebe49116de5964/onnx/dpdfnet2_48khz_hr.onnx",
    sha256: "7f0575a5cec0ba4ffd8f8bd657e06d007e4ccdd955d76faab922b9d3291dc14b",
  },
  {
    name: "dpdfnet.LICENSE",
    url: "https://raw.githubusercontent.com/ceva-ip/DPDFNet/1333776d470f01ecf4a533f098f4e8aeb3d00b89/LICENSE",
    sha256: "c71d239df91726fc519c6eb72d318ec65820627232b2f796219e87dcf35d0ab4",
  },
  // onnxruntime-web's npm archive omits its license files. Obtain the notices
  // from the matching 1.24.3 source commit and pin their contents as well.
  {
    name: "onnxruntime.LICENSE",
    url: "https://raw.githubusercontent.com/microsoft/onnxruntime/3a728b75062256951b6e19ce718907cf1a1d4cf0/LICENSE",
    sha256: "2f07c72751aed99790b8a4869cf2311df85a860b22ded05fa22803587a48922c",
  },
  {
    name: "onnxruntime.ThirdPartyNotices.txt",
    url: "https://raw.githubusercontent.com/microsoft/onnxruntime/3a728b75062256951b6e19ce718907cf1a1d4cf0/ThirdPartyNotices.txt",
    sha256: "0e07b95f3a8d6230037707c5c4a2b554d12c4cb67369669ac255635528ffcee2",
  },
];

export async function prepareAudioModels(root: string): Promise<void> {
  const directory = path.join(root, "generated/audio");
  await mkdir(directory, { recursive: true });
  await Promise.all(
    assets.map(async ({ name, url, sha256 }) => {
      const destination = path.join(directory, name);
      if (
        existsSync(destination) &&
        createHash("sha256")
          .update(await readFile(destination))
          .digest("hex") === sha256
      ) {
        return;
      }

      console.info(`Preparing audio asset: ${name}`);
      const response = await fetch(url, { signal: AbortSignal.timeout(60000) });
      if (!response.ok) {
        throw new Error(`Cannot download ${name}: HTTP ${response.status}`);
      }
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (createHash("sha256").update(bytes).digest("hex") !== sha256) {
        throw new Error(`Audio asset SHA-256 mismatch: ${name}`);
      }
      await writeFile(destination, bytes);
    }),
  );
}

export async function readAudioProcessingLicenses(
  root: string,
): Promise<string> {
  const notices = [
    ["RNNoise", "src/livekit/rnnoise.LICENSE.txt"],
    ["DPDFNet2 48 kHz HR", "generated/audio/dpdfnet.LICENSE"],
    ["ONNX Runtime Web 1.24.3", "generated/audio/onnxruntime.LICENSE"],
    [
      "ONNX Runtime third-party notices",
      "generated/audio/onnxruntime.ThirdPartyNotices.txt",
    ],
    ["fft 0.2.1", "node_modules/fft/LICENSE"],
  ];
  const sections = await Promise.all(
    notices.map(
      async ([name, file]) =>
        `${name}\n\n${await readFile(path.join(root, file), "utf8")}`,
    ),
  );
  return sections.join("\n\n----------------------------------------\n\n");
}
