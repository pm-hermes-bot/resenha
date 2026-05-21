import { ajax } from "discourse/lib/ajax";
import loadScript from "discourse/lib/load-script";

async function loadLiveKitClient() {
  if (!window.LivekitClient) {
    await loadScript("/plugins/resenha/javascripts/livekit-client.umd.js");
  }
  return window.LivekitClient;
}

export default class LiveKitTransport {
  #room;
  #roomId;
  #localPublication;
  #remoteStreams = new Map();
  #onRemoteStream;
  #onRemoteStreamRemoved;
  #onStateChange;

  constructor({ onRemoteStream, onRemoteStreamRemoved, onStateChange } = {}) {
    this.#onRemoteStream = onRemoteStream;
    this.#onRemoteStreamRemoved = onRemoteStreamRemoved;
    this.#onStateChange = onStateChange;
  }

  async join(room, { localStream, canPublish } = {}) {
    if (!room?.id) {
      return;
    }

    this.#roomId = room.id;
    const payload = await ajax(`/resenha/rooms/${room.id}/livekit_token`, {
      type: "POST",
    });
    const { Room, RoomEvent, Track } = await loadLiveKitClient();

    this.#room = new Room({ adaptiveStream: true, dynacast: true });
    this.#wireRoomEvents({ RoomEvent, Track });
    await this.#room.connect(payload.url, payload.token);

    if (canPublish) {
      await this.publishLocalStream(localStream);
    }
  }

  async leave() {
    if (!this.#room) {
      return;
    }

    const room = this.#room;
    this.#remoteStreams.forEach((_stream, userId) => {
      this.#onRemoteStreamRemoved?.(this.#roomId, userId);
    });
    this.#remoteStreams.clear();
    this.#localPublication = null;
    this.#room = null;
    room.disconnect();
  }

  async publishLocalStream(localStream) {
    if (!this.#room || !localStream) {
      return;
    }

    const track = localStream.getAudioTracks?.()[0];
    if (!track) {
      return;
    }

    if (this.#localPublication?.track?.mediaStreamTrack === track) {
      return;
    }

    if (this.#localPublication) {
      this.#room.localParticipant.unpublishTrack(
        this.#localPublication.track,
        true
      );
      this.#localPublication = null;
    }

    const { Track } = await loadLiveKitClient();
    this.#localPublication = await this.#room.localParticipant.publishTrack(
      track,
      { source: Track.Source.Microphone }
    );
  }

  unpublishLocalStream() {
    if (!this.#room || !this.#localPublication) {
      return;
    }

    this.#room.localParticipant.unpublishTrack(
      this.#localPublication.track,
      false
    );
    this.#localPublication = null;
  }

  async setCanPublish(canPublish, localStream) {
    if (canPublish) {
      await this.publishLocalStream(localStream);
    } else {
      this.unpublishLocalStream();
    }
  }

  #wireRoomEvents({ RoomEvent, Track }) {
    this.#room.on(
      RoomEvent.TrackSubscribed,
      (track, _publication, participant) => {
        if (track.kind !== Track.Kind.Audio) {
          return;
        }

        const userId = Number(participant.identity);
        if (!Number.isFinite(userId) || userId <= 0) {
          return;
        }

        const stream = new MediaStream([track.mediaStreamTrack]);
        this.#remoteStreams.set(userId, stream);
        this.#onRemoteStream?.(this.#roomId, userId, stream);
      }
    );

    this.#room.on(
      RoomEvent.TrackUnsubscribed,
      (track, _publication, participant) => {
        if (track.kind !== Track.Kind.Audio) {
          return;
        }

        const userId = Number(participant.identity);
        if (!Number.isFinite(userId) || userId <= 0) {
          return;
        }

        this.#remoteStreams.delete(userId);
        this.#onRemoteStreamRemoved?.(this.#roomId, userId);
      }
    );

    this.#room.on(RoomEvent.Reconnecting, () => {
      this.#onStateChange?.(this.#roomId, "reconnecting");
    });

    this.#room.on(RoomEvent.Reconnected, () => {
      this.#onStateChange?.(this.#roomId, "connected");
    });

    this.#room.on(RoomEvent.Disconnected, () => {
      this.#onStateChange?.(this.#roomId, "disconnected");
    });
  }
}
