/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import { type FC, useEffect, useRef, useState } from "react";
import { Button, Text } from "@vector-im/compound-web";
import { type LocalAudioTrack, Track, TrackEvent } from "livekit-client";
import { logger } from "matrix-js-sdk/lib/logger";
import { useTranslation } from "react-i18next";

import { MicrophoneProcessor } from "../livekit/MicrophoneProcessor";
import {
  getMicrophoneGain,
  getMicrophoneCaptureOptions,
  microphoneConfiguration,
} from "../state/MicrophoneSettings";
import { useSetting } from "./settings";
import styles from "./MicrophoneCheck.module.css";

interface Props {
  track?: LocalAudioTrack | null;
  inputDeviceId?: string;
  outputDeviceId?: string;
  disabled?: boolean;
}

export const MicrophoneCheck: FC<Props> = ({
  track,
  inputDeviceId,
  outputDeviceId,
  disabled = false,
}) => {
  const { t } = useTranslation();
  const [configuration] = useSetting(microphoneConfiguration);
  const { noiseSuppression, echoCancellation, autoGainControl } = configuration;
  const [monitoring, setMonitoring] = useState(false);
  const [starting, setStarting] = useState(false);
  const [error, setError] = useState(false);
  const [trackVersion, setTrackVersion] = useState(0);
  const audioElement = useRef<HTMLAudioElement>(null);
  const teardown = useRef(Promise.resolve());
  const cancelSession = useRef<(() => void) | null>(null);
  const activeProcessor = useRef<MicrophoneProcessor | null>(null);
  const unavailable =
    disabled ||
    Boolean(
      track &&
      (track.isMuted ||
        track.mediaStream?.getAudioTracks()[0]?.readyState !== "live" ||
        track.mediaStreamTrack.readyState !== "live"),
    );

  useEffect(() => {
    activeProcessor.current?.setGain(getMicrophoneGain(configuration.gain));
  }, [configuration.gain]);

  useEffect(() => {
    const update = (): void => {
      cancelSession.current?.();
      setTrackVersion((version) => version + 1);
    };
    const events = [
      TrackEvent.Muted,
      TrackEvent.Unmuted,
      TrackEvent.Ended,
      TrackEvent.Restarted,
      TrackEvent.TrackProcessorUpdate,
    ] as const;
    for (const event of events) track?.on(event, update);
    return () => {
      for (const event of events) track?.off(event, update);
    };
  }, [track]);

  useEffect(() => {
    setStarting(false);
    if (!monitoring || unavailable) return;
    setStarting(true);

    let cancelled = false;
    let processor: MicrophoneProcessor | undefined;
    const ownedTracks: MediaStreamTrack[] = [];
    const audio = audioElement.current!;
    const previousTeardown = teardown.current;
    const fail = (cause: unknown): void => {
      if (cancelled) return;
      logger.warn("Microphone monitoring failed", cause);
      cancelSession.current?.();
      setError(true);
      setMonitoring(false);
      setStarting(false);
    };
    const onInputEnded = (): void => fail(new Error("Microphone input ended"));
    const stopOwnedTracks = (): void => {
      for (const ownedTrack of ownedTracks) {
        ownedTrack.removeEventListener("ended", onInputEnded);
        ownedTrack.stop();
      }
    };

    const setup = (async (): Promise<void> => {
      try {
        // A late getUserMedia result still belongs to the previous session.
        // Finish releasing it before opening the next device or processor.
        await previousTeardown;
        if (cancelled) return;

        let source: MediaStreamTrack;
        if (track) {
          // Never change or stop the call's track: the monitor owns only a clone.
          source = track.mediaStreamTrack.clone();
          ownedTracks.push(source);
        } else {
          const stream = await navigator.mediaDevices.getUserMedia({
            audio: {
              ...getMicrophoneCaptureOptions(),
              ...(inputDeviceId ? { deviceId: { exact: inputDeviceId } } : {}),
            },
          });
          ownedTracks.push(...stream.getTracks());
          if (cancelled) return;
          source = stream.getAudioTracks()[0];
          source.addEventListener("ended", onInputEnded);
          processor = new MicrophoneProcessor(noiseSuppression, fail);
          activeProcessor.current = processor;
          processor.setGain(
            getMicrophoneGain(microphoneConfiguration.getValue().gain),
          );
          await processor.init({ kind: Track.Kind.Audio, track: source });
          if (cancelled) return;
          if (!processor.processedTrack) {
            throw new Error(
              "Microphone processor did not produce an audio track",
            );
          }
          source = processor.processedTrack;
        }

        await audio.setSinkId(outputDeviceId ?? "");
        if (cancelled) return;
        audio.srcObject = new MediaStream([source]);
        await audio.play();
        if (!cancelled) setStarting(false);
      } catch (cause) {
        fail(cause);
      } finally {
        if (cancelled) stopOwnedTracks();
      }
    })();

    const cancel = (): void => {
      if (cancelled) return;
      cancelled = true;
      if (cancelSession.current === cancel) cancelSession.current = null;
      if (activeProcessor.current === processor) activeProcessor.current = null;
      audio.pause();
      audio.srcObject = null;
      stopOwnedTracks();
      const closing = processor?.destroy().catch((cause) => {
        logger.warn("Unable to release microphone monitor", cause);
      });
      teardown.current = (async (): Promise<void> => {
        await setup;
        await closing;
      })();
    };
    cancelSession.current = cancel;
    return cancel;
  }, [
    monitoring,
    unavailable,
    noiseSuppression,
    echoCancellation,
    autoGainControl,
    inputDeviceId,
    outputDeviceId,
    track,
    trackVersion,
  ]);

  return (
    <div className={styles.check}>
      <Button
        type="button"
        kind="secondary"
        disabled={!monitoring && unavailable}
        onClick={() => {
          if (monitoring) cancelSession.current?.();
          setError(false);
          setMonitoring((enabled) => !enabled);
        }}
      >
        {monitoring
          ? t("settings.microphone.check_stop")
          : t("settings.microphone.check_start")}
      </Button>
      {starting && (
        <Text role="status" size="sm">
          {t("settings.microphone.check_preparing")}
        </Text>
      )}
      {track?.isMuted && (
        <Text size="sm">{t("settings.microphone.check_muted")}</Text>
      )}
      {error && (
        <Text role="alert">{t("settings.microphone.check_error")}</Text>
      )}
      {/* Live microphone monitoring has no transcript. */}
      {/* oxlint-disable-next-line jsx-a11y/media-has-caption */}
      <audio ref={audioElement} hidden />
    </div>
  );
};
