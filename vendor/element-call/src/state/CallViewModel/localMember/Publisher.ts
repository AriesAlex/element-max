/*
Copyright 2025 Element Creations Ltd.
Copyright 2025 New Vector Ltd.

SPDX-License-Identifier: AGPL-3.0-only OR LicenseRef-Element-Commercial
Please see LICENSE in the repository root for full details.
*/
import {
  ConnectionState as LivekitConnectionState,
  LocalAudioTrack,
  type LocalTrack,
  type LocalTrackPublication,
  LocalVideoTrack,
  ParticipantEvent,
  type Room as LivekitRoom,
  Track,
} from "livekit-client";
import {
  BehaviorSubject,
  combineLatest,
  map,
  NEVER,
  type Observable,
  type Subscription,
  switchMap,
} from "rxjs";
import { type Logger } from "matrix-js-sdk/lib/logger";

import type { Behavior } from "../../Behavior.ts";
import type { MediaDevices, SelectedDevice } from "../../MediaDevices.ts";
import type { MuteStates } from "../../MuteStates.ts";
import {
  type ProcessorState,
  trackProcessorSync,
} from "../../../livekit/TrackProcessorContext.tsx";
import { getUrlParams } from "../../../UrlParams.ts";
import { observeTrackReference$ } from "../../observeTrackReference";
import { type Connection } from "../remoteMembers/Connection.ts";
import { ObservableScope } from "../../ObservableScope.ts";
import {
  getMicrophoneCaptureOptions,
  getMicrophoneGain,
  microphoneConfiguration,
  microphonePublishOptions,
  type MicrophoneConfiguration,
  type MicrophoneState,
} from "../../MicrophoneSettings.ts";
import { MicrophoneProcessor } from "../../../livekit/MicrophoneProcessor.ts";

/**
 * A wrapper for a Connection object.
 * This wrapper will manage the connection used to publish to the LiveKit room.
 * The Publisher is also responsible for creating the media tracks.
 */
export class Publisher {
  /**
   * By default, livekit will start publishing tracks as soon as they are created.
   * In the matrix RTC world, we want to control when tracks are published based
   * on whether the user is part of the RTC session or not.
   */
  public shouldPublish = false;

  private readonly scope = new ObservableScope();
  private readonly microphoneState = new BehaviorSubject<MicrophoneState>({
    applying: false,
    error: null,
  });
  public readonly microphoneState$: Behavior<MicrophoneState> =
    this.microphoneState;

  private readonly mediaOperations = {
    microphone: Promise.resolve(),
    camera: Promise.resolve(),
  };
  private readonly lifetime = new AbortController();

  /**
   * Creates a new Publisher.
   * @param connection - The connection to use for publishing.
   * @param devices - The media devices to use for audio and video input.
   * @param muteStates - The mute states for audio and video.
   * @param trackerProcessorState$ - The processor state for the video track processor (e.g. background blur).
   * @param logger - The logger to use for logging :D.
   */
  public constructor(
    private connection: Pick<Connection, "livekitRoom" | "state$">, //setE2EEEnabled,
    devices: MediaDevices,
    private readonly muteStates: MuteStates,
    trackerProcessorState$: Behavior<ProcessorState>,
    private logger: Logger,
  ) {
    const { controlledAudioDevices } = getUrlParams();
    const room = connection.livekitRoom;

    room.setE2EEEnabled(room.options.e2ee !== undefined)?.catch((e: Error) => {
      this.logger.error("Failed to set E2EE enabled on room", e);
    });

    // Setup track processor syncing (blur)
    this.observeTrackProcessors(this.scope, room, trackerProcessorState$);
    this.observeMicrophoneConfiguration(this.scope, room);
    // Observe media device changes and update LiveKit active devices accordingly
    this.observeMediaDevices(this.scope, devices, controlledAudioDevices);

    this.workaroundRestartAudioInputTrackChrome(devices, this.scope);

    const onLocalTrackPublished = this.onLocalTrackPublished.bind(this);
    room.localParticipant.on(
      ParticipantEvent.LocalTrackPublished,
      onLocalTrackPublished,
    );
    this.scope.onEnd(() => {
      room.localParticipant.off(
        ParticipantEvent.LocalTrackPublished,
        onLocalTrackPublished,
      );
    });
  }

  public async destroy(): Promise<void> {
    this.lifetime.abort();
    this.scope.end();
    this.logger.info("Scope ended -> unset handler");
    this.muteStates.audio.unsetHandler();
    this.muteStates.video.unsetHandler();

    this.logger.info(`Start to stop tracks`);
    try {
      await this.stopTracks();
      this.logger.info(`Done to stop tracks`);
    } catch (e) {
      this.logger.error(`Failed to stop tracks: ${e}`);
    }
  }

  // LiveKit will publish the tracks as soon as they are created
  // but we want to control when tracks are published.
  // We cannot just mute the tracks, even if this will effectively stop the publishing,
  // it would also prevent the user from seeing their own video/audio preview.
  // So for that we use pauseUpStream():  Stops sending media to the server by replacing
  // the sender track with null, but keeps the local MediaStreamTrack active.
  // The user can still see/hear themselves locally, but remote participants see nothing.
  private onLocalTrackPublished(
    localTrackPublication: LocalTrackPublication,
  ): void {
    this.logger.info("Local track published", localTrackPublication);
    const lkRoom = this.connection.livekitRoom;
    if (!this.shouldPublish) {
      this.logger.debug("Not publishing, pausing upstream");
      this.pauseUpstreams(lkRoom, [localTrackPublication.source]).catch((e) => {
        this.logger.error(`Failed to pause upstreams`, e);
      });
    }
    if (localTrackPublication.source === Track.Source.Microphone) {
      const muteState = this.muteStates.audio;
      // skip this if a sync is in progress: enabled$ still reflects the old
      // state while the handler is mid-flight, so the handler itself will apply
      // the correct mute state once it completes.
      if (!muteState.syncing$.value) {
        const enabled = muteState.enabled$.value;
        if (!enabled) {
          this.logger.info(
            "Local audio track just published but muted meanwhile, setting enabled to false",
          );
          lkRoom.localParticipant.setMicrophoneEnabled(false).catch((e) => {
            this.logger.error(
              `Failed to enable microphone track, enabled:${enabled}`,
              e,
            );
          });
        }
      }
    } else if (localTrackPublication.source === Track.Source.Camera) {
      const muteState = this.muteStates.video;
      // skip this if a sync is in progress: enabled$ still reflects the old
      // state while the handler is mid-flight, so the handler itself will apply
      // the correct mute state once it completes.
      if (!muteState.syncing$.value) {
        const enabled = muteState.enabled$.value;
        if (!enabled) {
          this.logger.info(
            "Local video track just published but muted meanwhile, setting enabled to false",
          );
          lkRoom.localParticipant.setCameraEnabled(false).catch((e) => {
            this.logger.error(
              `Failed to enable camera track, enabled:${enabled}`,
              e,
            );
          });
        }
      }
    }
  }
  /**
   * Create and setup local audio and video tracks based on the current mute states.
   * It creates the tracks only if audio and/or video is enabled, to avoid unnecessary
   * permission prompts.
   *
   * It also observes mute state changes to update LiveKit microphone/camera states accordingly.
   * If a track is not created initially because disabled, it will be created when unmuting.
   *
   * Setup failures are exposed through microphoneState$ and the room's media errors.
   */
  public async createAndSetupTracks(): Promise<void> {
    this.logger.debug("createAndSetupTracks called");
    // Observe mute state changes and update LiveKit microphone/camera states accordingly
    this.observeMuteStates();

    // Check if audio and/or video is enabled. We only create tracks if enabled,
    // because it could prompt for permission, and we don't want to do that unnecessarily.
    const audio = this.muteStates.audio.enabled$.value;
    const video = this.muteStates.video.enabled$.value;

    await Promise.all(
      [
        ...(audio ? [Track.Source.Microphone as const] : []),
        ...(video ? [Track.Source.Camera as const] : []),
      ].map(async (source) =>
        this.runMediaOperation(
          async () => this.createAndPublishTrack(source),
          source,
        ).catch((error) => {
          this.logger.error(`Failed to create ${source} track`, error);
        }),
      ),
    );
  }

  /** Camera permission requests must never hold up microphone mute or settings. */
  private async runMediaOperation(
    operation: () => Promise<void>,
    source: Track.Source.Microphone | Track.Source.Camera = Track.Source
      .Microphone,
  ): Promise<void> {
    const next = this.mediaOperations[source].then(async () => {
      if (this.lifetime.signal.aborted) return;
      const track =
        this.connection.livekitRoom.localParticipant.getTrackPublication(
          source,
        )?.track;
      try {
        await operation();
      } finally {
        // getUserMedia cannot be cancelled. Release a late replacement capture
        // even when teardown has already removed its publication.
        if (this.lifetime.signal.aborted && track) this.stopLocalTrack(track);
      }
    });
    // The requesting operation handles its error. Keep later updates runnable.
    this.mediaOperations[source] = next.catch(() => {});
    return next;
  }

  private async createAndPublishTrack(
    source: Track.Source.Microphone | Track.Source.Camera,
  ): Promise<void> {
    const audio = source === Track.Source.Microphone;
    const participant = this.connection.livekitRoom.localParticipant;
    if (audio) this.microphoneState.next({ applying: true, error: null });
    let tracks;
    try {
      tracks = await participant.createTracks({ audio, video: !audio });
    } catch (error) {
      if (audio) await this.failMicrophone(error);
      else if (!this.lifetime.signal.aborted && error instanceof Error)
        participant.emit(
          ParticipantEvent.MediaDevicesError,
          error,
          "videoinput",
        );
      throw error;
    }
    for (const track of tracks) {
      const stopTrack = (): void => this.stopLocalTrack(track);
      this.lifetime.signal.addEventListener("abort", stopTrack, { once: true });
      try {
        if (this.lifetime.signal.aborted) return;
        if (track instanceof LocalAudioTrack) {
          await this.applyMicrophoneConfiguration(
            track,
            microphoneConfiguration.getValue(),
          );
        }
        if (this.lifetime.signal.aborted) return;
        await participant.publishTrack(
          track,
          track instanceof LocalAudioTrack
            ? microphonePublishOptions
            : undefined,
        );
      } catch (error) {
        if (track instanceof LocalAudioTrack)
          await this.failMicrophone(error, track);
        else this.stopLocalTrack(track);
        throw error;
      } finally {
        this.lifetime.signal.removeEventListener("abort", stopTrack);
        if (this.lifetime.signal.aborted) {
          this.stopLocalTrack(track);
          if (participant.getTrackPublication(track.source)?.track === track)
            await participant.unpublishTrack(track, true);
        }
      }
    }
  }

  private observeMicrophoneConfiguration(
    scope: ObservableScope,
    room: LivekitRoom,
  ): void {
    const track$ = scope.behavior(
      observeTrackReference$(
        room.localParticipant,
        Track.Source.Microphone,
      ).pipe(
        map((reference) => {
          const track = reference?.publication.track;
          return track instanceof LocalAudioTrack ? track : null;
        }),
      ),
      null,
    );
    scope.reconcile(
      scope.behavior(combineLatest([microphoneConfiguration.value$, track$])),
      async ([configuration, track]) => {
        await this.runMediaOperation(async () => {
          room.options.audioCaptureDefaults = {
            ...room.options.audioCaptureDefaults,
            ...getMicrophoneCaptureOptions(configuration),
          };
          if (
            !track ||
            room.localParticipant.getTrackPublication(Track.Source.Microphone)
              ?.track !== track
          )
            return;
          try {
            await this.applyMicrophoneConfiguration(track, configuration);
          } catch (error) {
            await this.failMicrophone(error, track);
          }
        });
      },
    );
  }

  private async applyMicrophoneConfiguration(
    track: LocalAudioTrack,
    configuration: MicrophoneConfiguration,
  ): Promise<void> {
    const capture = getMicrophoneCaptureOptions(configuration);
    const needsRestart = Object.entries(capture).some(
      ([key, value]) =>
        track.constraints[key as keyof MediaTrackConstraints] !== value,
    );
    const processor = track.getProcessor();
    const mode = configuration.noiseSuppression;
    const needsProcessor =
      !(processor instanceof MicrophoneProcessor) || processor.mode !== mode;
    if (!needsProcessor)
      processor.setGain(getMicrophoneGain(configuration.gain));
    if (needsRestart || needsProcessor) {
      this.microphoneState.next({ applying: true, error: null });
      await this.changeMicrophoneTrack(track, async () => {
        if (needsRestart) {
          await track.restartTrack({
            ...capture,
            deviceId:
              this.connection.livekitRoom.options.audioCaptureDefaults
                ?.deviceId,
          });
        }
        if (this.lifetime.signal.aborted) return;
        if (needsProcessor) {
          const nextProcessor = new MicrophoneProcessor(
            mode,
            (error) => {
              void this.runMediaOperation(async () => {
                if (
                  track.getProcessor() === nextProcessor &&
                  this.connection.livekitRoom.localParticipant.getTrackPublication(
                    Track.Source.Microphone,
                  )?.track === track
                ) {
                  await this.failMicrophone(error, track);
                }
              });
            },
            this.lifetime.signal,
          );
          nextProcessor.setGain(getMicrophoneGain(configuration.gain));
          await track.setProcessor(nextProcessor);
        }
      });
    }
    if (!this.lifetime.signal.aborted)
      this.microphoneState.next({ applying: false, error: null });
  }

  /** Keep live track replacement from overriding the user's mute or lobby pause. */
  private async changeMicrophoneTrack(
    track: LocalAudioTrack,
    change: () => Promise<void>,
  ): Promise<void> {
    const published = track.sender !== undefined;
    const wasMuted = track.isMuted;
    if (published) await track.mute();
    await change();
    if (!published || this.lifetime.signal.aborted) return;
    // setProcessor replaces the sender even when LiveKit's paused flag is set.
    // Reset that flag while muted before restoring the intended upstream state.
    await track.resumeUpstream();
    if (!this.shouldPublish) await track.pauseUpstream();
    if (!wasMuted) await track.unmute();
    // Unmuting can itself restart a track after a deferred device change.
    if (!this.shouldPublish) await track.pauseUpstream();
  }

  private async failMicrophone(
    error: unknown,
    track?: LocalAudioTrack,
  ): Promise<void> {
    const failure = error instanceof Error ? error : new Error(String(error));
    const participant = this.connection.livekitRoom.localParticipant;
    // Never continue sending an unprocessed microphone after processing fails.
    if (track) {
      this.stopLocalTrack(track);
      await participant.unpublishTrack(track, true).catch((unpublishError) => {
        this.logger.error(
          "Failed to unpublish the stopped microphone",
          unpublishError,
        );
      });
    }
    if (this.lifetime.signal.aborted) return;
    this.microphoneState.next({ applying: false, error: failure });
    this.muteStates.audio.setEnabled$.value?.(false);
    participant.emit(ParticipantEvent.MediaDevicesError, failure, "audioinput");
  }

  private stopLocalTrack(track: LocalTrack): void {
    // A failed SDK restart can leave its new source in mediaStream before
    // updating the source that stop() releases. The stream may also contain
    // another camera/microphone, whose lifetime remains independent.
    for (const source of track.mediaStream?.getTracks() ?? []) {
      if (source.kind === track.kind) source.stop();
    }
    track.stop();
  }

  private async pauseUpstreams(
    lkRoom: LivekitRoom,
    sources: Track.Source[],
  ): Promise<void> {
    for (const source of sources) {
      const track = lkRoom.localParticipant.getTrackPublication(source)?.track;
      if (track) {
        await track.pauseUpstream();
      } else {
        this.logger.warn(
          `No track found for source ${source} to pause upstream`,
        );
      }
    }
  }

  private async resumeUpstreams(
    lkRoom: LivekitRoom,
    sources: Track.Source[],
  ): Promise<void> {
    for (const source of sources) {
      const track = lkRoom.localParticipant.getTrackPublication(source)?.track;
      if (track) {
        await track.resumeUpstream();
      } else {
        this.logger.warn(
          `No track found for source ${source} to resume upstream`,
        );
      }
    }
  }

  /**
   *
   * Request to publish local tracks to the LiveKit room.
   * This will wait for the connection to be ready before publishing.
   * Livekit also have some local retry logic for publishing tracks.
   * Can be called multiple times, localparticipant manages the state of published tracks (or pending publications).
   *
   * @returns
   */
  public async startPublishing(): Promise<void> {
    if (this.shouldPublish) {
      this.logger.debug(`Already publishing, ignoring startPublishing call`);
      return;
    }
    this.shouldPublish = true;
    this.logger.debug("startPublishing called");

    const lkRoom = this.connection.livekitRoom;

    // Resume upstream for both audio and video tracks
    // We need to call it explicitly because call setTrackEnabled does not always
    // resume upstream. It will only if you switch the track from disabled to enabled,
    // but if the track is already enabled but upstream is paused, it won't resume it.
    // TODO what about screen share?
    try {
      await this.runMediaOperation(async () =>
        this.resumeUpstreams(lkRoom, [
          Track.Source.Microphone,
          Track.Source.Camera,
        ]),
      );
    } catch (e) {
      this.logger.error(`Failed to resume upstreams`, e);
    }
  }

  public async stopPublishing(): Promise<void> {
    this.logger.debug("stopPublishing called");
    this.shouldPublish = false;
    // Pause upstream will stop sending media to the server, while keeping
    // the local MediaStreamTrack active, so the user can still see themselves.
    await this.runMediaOperation(async () =>
      this.pauseUpstreams(this.connection.livekitRoom, [
        Track.Source.Microphone,
        Track.Source.Camera,
        Track.Source.ScreenShare,
      ]),
    );
  }

  public async stopTracks(): Promise<void> {
    const lkRoom = this.connection.livekitRoom;
    for (const source of [
      Track.Source.Microphone,
      Track.Source.Camera,
      Track.Source.ScreenShare,
    ]) {
      const localPub = lkRoom.localParticipant.getTrackPublication(source);
      if (localPub?.track) {
        // stops and unpublishes the track
        await lkRoom.localParticipant.unpublishTrack(localPub!.track, true);
      }
    }
  }

  /// Private methods

  // Restart the audio input track whenever we detect that the active media
  // device has changed to refer to a different hardware device. We do this
  // for the sake of Chrome, which provides a "default" device that is meant
  // to match the system's default audio input, whatever that may be.
  // This is special-cased for only audio inputs because we need to dig around
  // in the LocalParticipant object for the track object and there's not a nice
  // way to do that generically. There is usually no OS-level default video capture
  // device anyway, and audio outputs work differently.
  private workaroundRestartAudioInputTrackChrome(
    devices: MediaDevices,
    scope: ObservableScope,
  ): void {
    const lkRoom = this.connection.livekitRoom;
    devices.audioInput.selected$
      .pipe(
        switchMap((device) => device?.hardwareDeviceChange$ ?? NEVER),
        scope.bind(),
      )
      .subscribe(() => {
        void this.runMediaOperation(async () => {
          if (lkRoom.state !== LivekitConnectionState.Connected) return;
          const track = lkRoom.localParticipant.getTrackPublication(
            Track.Source.Microphone,
          )?.audioTrack;
          if (!track || track.mediaStreamTrack.readyState === "ended") return;
          try {
            // switchActiveDevice ignores a still-selected "default" device.
            await this.changeMicrophoneTrack(track, async () =>
              track.restartTrack(),
            );
          } catch (error) {
            await this.failMicrophone(error, track);
          }
        });
      });
  }

  // Observe changes in the selected media devices and update the LiveKit room accordingly.
  private observeMediaDevices(
    scope: ObservableScope,
    devices: MediaDevices,
    controlledAudioDevices: boolean,
  ): void {
    const lkRoom = this.connection.livekitRoom;
    const syncDevice = (
      kind: MediaDeviceKind,
      selected$: Observable<SelectedDevice | undefined>,
    ): Subscription =>
      selected$.pipe(scope.bind()).subscribe((device) => {
        if (!device) return;
        void this.runMediaOperation(
          async () => {
            if (
              kind !== "audioinput" &&
              lkRoom.state !== LivekitConnectionState.Connected
            )
              return;
            if (lkRoom.getActiveDevice(kind) === device.id) return;
            const microphone =
              kind === "audioinput"
                ? lkRoom.localParticipant.getTrackPublication(
                    Track.Source.Microphone,
                  )?.audioTrack
                : undefined;
            try {
              if (microphone) {
                await this.changeMicrophoneTrack(microphone, async () => {
                  await lkRoom.switchActiveDevice(kind, device.id);
                });
              } else {
                await lkRoom.switchActiveDevice(kind, device.id);
              }
            } catch (error) {
              this.logger.error(
                `Failed to sync ${kind} device with LiveKit`,
                error,
              );
              if (kind === "audioinput")
                await this.failMicrophone(error, microphone);
            }
          },
          kind === "videoinput" ? Track.Source.Camera : Track.Source.Microphone,
        );
      });

    syncDevice("audioinput", devices.audioInput.selected$);
    if (!controlledAudioDevices)
      syncDevice("audiooutput", devices.audioOutput.selected$);
    syncDevice("videoinput", devices.videoInput.selected$);
  }

  /**
   * Observe changes in the mute states and update the LiveKit room accordingly.
   * @private
   */
  private observeMuteStates(): void {
    const lkRoom = this.connection.livekitRoom;
    this.muteStates.audio.setHandler(async (enable) => {
      try {
        this.logger.debug(
          `handler: Setting LiveKit microphone enabled: ${enable}`,
        );
        await this.runMediaOperation(async () => {
          const publication = lkRoom.localParticipant.getTrackPublication(
            Track.Source.Microphone,
          );
          if (enable && !publication) {
            await this.createAndPublishTrack(Track.Source.Microphone);
          } else {
            try {
              await lkRoom.localParticipant.setMicrophoneEnabled(enable);
            } catch (error) {
              await this.failMicrophone(error, publication?.audioTrack);
              throw error;
            }
          }
          // Unmuting may reacquire capture and resume the SDK sender.
          if (!this.shouldPublish && enable) {
            await this.pauseUpstreams(lkRoom, [Track.Source.Microphone]);
          }
        });
        return !this.lifetime.signal.aborted && enable;
      } catch (e) {
        this.logger.error("Failed to update LiveKit audio input mute state", e);
        return lkRoom.localParticipant.isMicrophoneEnabled;
      }
    });
    this.muteStates.video.setHandler(async (enable) => {
      try {
        this.logger.debug(`handler: Setting LiveKit camera enabled: ${enable}`);
        await this.runMediaOperation(async () => {
          const publication = lkRoom.localParticipant.getTrackPublication(
            Track.Source.Camera,
          );
          if (enable && !publication)
            await this.createAndPublishTrack(Track.Source.Camera);
          else await lkRoom.localParticipant.setCameraEnabled(enable);
          // Unmute will restart the track if it was paused upstream,
          // but until explicitly requested, we want to keep it paused.
          if (!this.shouldPublish && enable) {
            await this.pauseUpstreams(lkRoom, [Track.Source.Camera]);
          }
        }, Track.Source.Camera);
        return !this.lifetime.signal.aborted && enable;
      } catch (e) {
        this.logger.error("Failed to update LiveKit video input mute state", e);
        return lkRoom.localParticipant.isCameraEnabled;
      }
    });
  }

  private observeTrackProcessors(
    scope: ObservableScope,
    room: LivekitRoom,
    trackerProcessorState$: Behavior<ProcessorState>,
  ): void {
    const track$ = scope.behavior(
      observeTrackReference$(room.localParticipant, Track.Source.Camera).pipe(
        map((trackRef) => {
          const track = trackRef?.publication.track;
          return track instanceof LocalVideoTrack ? track : null;
        }),
      ),
      null,
    );
    trackProcessorSync(scope, track$, trackerProcessorState$);
  }
}
