/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import {
  type AudioCaptureOptions,
  type TrackPublishOptions,
} from "livekit-client";

import { Setting } from "../settings/settings";
import { getUrlParams } from "../UrlParams";

export type NoiseSuppressionMode = "dpdfnet" | "rnnoise" | "off";

export interface MicrophoneConfiguration {
  noiseSuppression: NoiseSuppressionMode;
  gain: number;
  echoCancellation: boolean;
  autoGainControl: boolean;
}

export interface MicrophoneState {
  applying: boolean;
  error: Error | null;
}

const defaultMicrophoneConfiguration: MicrophoneConfiguration = {
  noiseSuppression: "dpdfnet",
  gain: 1,
  echoCancellation: false,
  autoGainControl: false,
};

export const microphoneConfiguration = new Setting<MicrophoneConfiguration>(
  "microphone-configuration",
  {
    ...defaultMicrophoneConfiguration,
    // An embedding client's explicit preferences seed the first use. Subsequent
    // changes belong to the saved call settings and apply to the active track.
    noiseSuppression:
      getUrlParams().noiseSuppression === false
        ? "off"
        : defaultMicrophoneConfiguration.noiseSuppression,
    echoCancellation:
      getUrlParams().echoCancellation ??
      defaultMicrophoneConfiguration.echoCancellation,
  },
  { syncAcrossDocuments: true },
);

export function getMicrophoneCaptureOptions(
  configuration = microphoneConfiguration.getValue(),
): AudioCaptureOptions {
  return {
    channelCount: 1,
    sampleRate: 48_000,
    echoCancellation: configuration.echoCancellation,
    autoGainControl: configuration.autoGainControl,
    // The microphone processor owns noise removal. Browser processing must not
    // filter its input a second time, including LiveKit's voice isolation default.
    noiseSuppression: false,
    voiceIsolation: false,
  };
}

export const microphonePublishOptions: TrackPublishOptions = {
  audioPreset: { maxBitrate: 192_000 },
  dtx: false,
  forceStereo: false,
  // Keep the E2EE-compatible policy: the SFU cannot strip encrypted RED packets
  // for receivers that do not support RED.
  red: false,
};

/** Calibrate the control to voice-call loudness rather than raw PCM amplitude. */
export function getMicrophoneGain(level: number): number {
  return level * 4;
}
