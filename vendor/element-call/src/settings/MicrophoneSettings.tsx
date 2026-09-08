/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { useEffect, useState, type FC } from "react";
import {
  LocalAudioTrack,
  ParticipantEvent,
  Track,
  type LocalParticipant,
} from "livekit-client";
import { useTranslation } from "react-i18next";

import { useMediaDevices } from "../MediaDevicesContext";
import { useBehavior } from "../useBehavior";
import { ErrorMessage } from "../input/Input";
import { Slider } from "../Slider";
import {
  microphoneConfiguration,
  type MicrophoneState,
  type NoiseSuppressionMode,
} from "../state/MicrophoneSettings";
import { useSetting } from "./settings";
import { MicrophoneCheck } from "./MicrophoneCheck";
import styles from "./MicrophoneSettings.module.css";

interface Props {
  participant?: LocalParticipant | null;
  state?: MicrophoneState;
}

export const MicrophoneSettings: FC<Props> = ({ participant, state }) => {
  const { t } = useTranslation();
  const [configuration, setConfiguration] = useSetting(microphoneConfiguration);
  const devices = useMediaDevices();
  const input = useBehavior(devices.audioInput.selected$);
  const output = useBehavior(devices.audioOutput.selected$);
  const [microphone, setMicrophone] = useState<{
    track: LocalAudioTrack;
    muted: boolean;
  } | null>(null);

  useEffect(() => {
    const update = (): void => {
      const track = participant?.getTrackPublication(
        Track.Source.Microphone,
      )?.track;
      setMicrophone(
        track instanceof LocalAudioTrack
          ? { track, muted: track.isMuted }
          : null,
      );
    };
    const events = [
      ParticipantEvent.LocalTrackPublished,
      ParticipantEvent.LocalTrackUnpublished,
      ParticipantEvent.TrackMuted,
      ParticipantEvent.TrackUnmuted,
    ] as const;
    update();
    for (const event of events) participant?.on(event, update);
    return (): void => {
      for (const event of events) participant?.off(event, update);
    };
  }, [participant]);

  return (
    <>
      <div className={styles.noiseSuppression}>
        <label htmlFor="microphone-noise-suppression">
          {t("settings.microphone.noise_suppression")}
        </label>
        <select
          id="microphone-noise-suppression"
          aria-describedby="microphone-noise-suppression-description"
          value={configuration.noiseSuppression}
          onChange={(event) =>
            setConfiguration({
              ...configuration,
              noiseSuppression: event.target.value as NoiseSuppressionMode,
            })
          }
        >
          <option value="dpdfnet">
            DPDFNet 48k HR — {t("settings.microphone.recommended")}
          </option>
          <option value="rnnoise">RNNoise</option>
          <option value="off">{t("settings.microphone.off")}</option>
        </select>
        <p id="microphone-noise-suppression-description">
          {t(
            `settings.microphone.${configuration.noiseSuppression}_description`,
          )}
        </p>
      </div>
      <div className={styles.volume}>
        <div className={styles.volumeLabel}>
          <span>{t("settings.microphone.volume")}</span>
          <span>{Math.round(configuration.gain * 100)}%</span>
        </div>
        <Slider
          label={t("settings.microphone.volume")}
          value={configuration.gain}
          onValueChange={(gain) => setConfiguration({ ...configuration, gain })}
          min={0}
          max={4}
          step={0.05}
        />
      </div>
      {state?.applying && (
        <p role="status">{t("settings.microphone.applying")}</p>
      )}
      {state?.error && (
        <div role="alert">
          <p>{t("settings.microphone.failed")}</p>
          <ErrorMessage error={state.error} />
        </div>
      )}
      <MicrophoneCheck
        track={microphone?.track}
        inputDeviceId={input?.id}
        outputDeviceId={output?.id}
        disabled={
          state?.applying ||
          (!!participant && (!microphone || microphone.muted))
        }
      />
      {participant && !microphone && (
        <p>{t("settings.microphone.check_muted")}</p>
      )}
    </>
  );
};
