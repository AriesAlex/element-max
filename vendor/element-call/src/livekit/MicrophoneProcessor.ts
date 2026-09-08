/*
Copyright 2026 Element Max contributors.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/

import {
  type AudioProcessorOptions,
  type ProcessorOptions,
  type Track,
  type TrackProcessor,
} from "livekit-client";
import { logger } from "matrix-js-sdk/lib/logger";

import { type NoiseSuppressionMode } from "../state/MicrophoneSettings";
import rnnoiseWorkletUrl from "./RnnoiseWorklet.ts?worker&url";
import asyncWorkletUrl from "./AsyncMicrophoneWorklet.ts?worker&url";
import microphoneWorkerUrl from "./MicrophoneWorker.ts?worker&url";

/** A dedicated 48 kHz microphone graph leaves room playback and screen audio alone. */
export class MicrophoneProcessor implements TrackProcessor<
  Track.Kind.Audio,
  AudioProcessorOptions
> {
  public readonly name = "microphone-noise-suppression";
  public processedTrack?: MediaStreamTrack;
  private audioContext?: AudioContext;
  private source?: MediaStreamAudioSourceNode;
  private worklet?: AudioWorkletNode;
  private destination?: MediaStreamAudioDestinationNode;
  private lifetime?: AbortController;
  private worker?: Worker;
  private gain?: GainNode;
  private gainValue = 1;

  public constructor(
    public readonly mode: NoiseSuppressionMode,
    private readonly onError?: (error: Error) => void,
    private readonly signal?: AbortSignal,
  ) {}

  public setGain(value: number): void {
    this.gainValue = value;
    if (this.gain && this.audioContext) {
      const now = this.audioContext.currentTime;
      this.gain.gain.cancelAndHoldAtTime(now);
      this.gain.gain.linearRampToValueAtTime(value, now + 0.01);
    }
  }

  public async init({
    track,
  }: ProcessorOptions<Track.Kind.Audio>): Promise<void> {
    this.signal?.throwIfAborted();
    const lifetime = new AbortController();
    this.lifetime = lifetime;
    this.signal?.addEventListener(
      "abort",
      () => lifetime.abort(this.signal?.reason),
      {
        once: true,
        signal: lifetime.signal,
      },
    );
    const aborted = new Promise<never>((_, reject) => {
      lifetime.signal.addEventListener(
        "abort",
        () => reject(lifetime.signal.reason),
        {
          once: true,
        },
      );
    });
    try {
      // addModule has no AbortSignal support. Observe it while cancellation can
      // release a caller immediately, even if fetching a worklet never settles.
      await Promise.race([this.initialize(track, lifetime), aborted]);
    } catch (error) {
      if (this.lifetime === lifetime) await this.destroy();
      throw error;
    }
  }

  private async initialize(
    track: MediaStreamTrack,
    lifetime: AbortController,
  ): Promise<void> {
    const audioContext = new AudioContext({
      sampleRate: 48000,
      latencyHint: "interactive",
    });
    this.audioContext = audioContext;
    const fail = (error: Error): void => {
      if (lifetime.signal.aborted) return;
      logger.error("Microphone noise suppression failed", this.mode, error);
      lifetime.abort(error);
      if (this.processedTrack) {
        this.processedTrack.stop();
        this.onError?.(error);
      }
    };
    if (this.mode !== "off") {
      let engineReady: Promise<{ frameSize: number }> | undefined;
      if (this.mode === "dpdfnet") {
        const worker = new Worker(microphoneWorkerUrl, { type: "module" });
        this.worker = worker;
        worker.addEventListener(
          "error",
          (event) => fail(new Error(event.message)),
          {
            signal: lifetime.signal,
          },
        );
        worker.addEventListener(
          "messageerror",
          () => fail(new Error("Microphone worker message failed")),
          {
            signal: lifetime.signal,
          },
        );
        engineReady = new Promise<{ frameSize: number }>((resolve) => {
          worker.onmessage = ({
            data,
          }: MessageEvent<{
            type: string;
            frameSize: number;
            error?: string;
          }>) => {
            if (data.type === "ready") resolve({ frameSize: data.frameSize });
            else if (data.type === "error") fail(new Error(data.error));
          };
        });
        worker.postMessage("init");
      }
      const [, processorOptions] = await Promise.all([
        audioContext.audioWorklet.addModule(
          this.mode === "rnnoise" ? rnnoiseWorkletUrl : asyncWorkletUrl,
        ),
        engineReady,
      ]);
      lifetime.signal.throwIfAborted();

      const worklet = new AudioWorkletNode(
        audioContext,
        "element-max-microphone",
        {
          numberOfInputs: 1,
          numberOfOutputs: 1,
          outputChannelCount: [1],
          channelCount: 1,
          channelCountMode: "explicit",
          processorOptions,
        },
      );
      this.worklet = worklet;
      await new Promise<void>((resolve) => {
        worklet.addEventListener(
          "processorerror",
          () => fail(new Error(`${this.mode} audio worklet failed`)),
          { signal: lifetime.signal },
        );
        worklet.port.onmessage = ({
          data,
        }: MessageEvent<{
          type: string;
          error?: string;
          droppedFrames?: number;
        }>) => {
          if (data.type === "ready") {
            resolve();
          } else if (data.type === "error") fail(new Error(data.error));
          else if (data.type === "underrun")
            logger.warn(
              "Microphone inference missed its audio deadline",
              this.mode,
              data.droppedFrames,
            );
        };
        if (this.worker) {
          const channel = new MessageChannel();
          this.worker.postMessage({ type: "connect", port: channel.port1 }, [
            channel.port1,
          ]);
          worklet.port.postMessage(channel.port2, [channel.port2]);
        }
      });
      lifetime.signal.throwIfAborted();
    }

    this.source = audioContext.createMediaStreamSource(
      new MediaStream([track]),
    );
    this.destination = new MediaStreamAudioDestinationNode(audioContext, {
      channelCount: 1,
    });
    this.gain = new GainNode(audioContext, { gain: this.gainValue });
    if (this.worklet) this.source.connect(this.worklet).connect(this.gain);
    else this.source.connect(this.gain);
    this.gain.connect(this.destination);
    await audioContext.resume();
    lifetime.signal.throwIfAborted();
    this.processedTrack = this.destination.stream.getAudioTracks()[0];
  }

  public async restart(
    options: ProcessorOptions<Track.Kind.Audio>,
  ): Promise<void> {
    await this.destroy();
    await this.init(options);
  }

  public async destroy(): Promise<void> {
    this.lifetime?.abort();
    this.lifetime = undefined;
    this.source?.disconnect();
    this.source = undefined;
    this.gain?.disconnect();
    this.gain = undefined;
    this.worker?.terminate();
    this.worker = undefined;
    if (this.worklet) {
      this.worklet.port.postMessage("destroy");
      this.worklet.port.onmessage = null;
      this.worklet.port.close();
      this.worklet.disconnect();
      this.worklet = undefined;
    }
    this.destination?.stream.getAudioTracks()[0].stop();
    this.processedTrack = undefined;
    this.destination?.disconnect();
    this.destination = undefined;
    const audioContext = this.audioContext;
    this.audioContext = undefined;
    if (audioContext) await audioContext.close();
  }
}
