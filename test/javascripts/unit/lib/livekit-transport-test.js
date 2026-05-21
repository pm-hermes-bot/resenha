import { module, test } from "qunit";
import pretender, { response } from "discourse/tests/helpers/create-pretender";
import LiveKitTransport from "discourse/plugins/resenha/discourse/lib/resenha/livekit-transport";

class FakeRoom {
  static instances = [];

  constructor(options) {
    this.options = options;
    this.handlers = new Map();
    this.connected = false;
    this.disconnected = false;
    this.connectCalls = [];
    this.localParticipant = {
      publications: [],
      unpublished: [],
      publishTrack: async (track, publishOptions) => {
        const publication = {
          track: { mediaStreamTrack: track },
          options: publishOptions,
        };
        this.localParticipant.publications.push(publication);
        return publication;
      },
      unpublishTrack: (track, stopOnUnpublish) => {
        this.localParticipant.unpublished.push({ track, stopOnUnpublish });
      },
    };

    FakeRoom.instances.push(this);
  }

  on(eventName, callback) {
    this.handlers.set(eventName, callback);
    return this;
  }

  async connect(url, token) {
    this.connected = true;
    this.connectCalls.push({ url, token });
  }

  disconnect() {
    this.disconnected = true;
  }

  emit(eventName, ...args) {
    this.handlers.get(eventName)?.(...args);
  }
}

function createFakeStream(track) {
  return {
    getAudioTracks() {
      return [track];
    },
  };
}

module("Resenha | Unit | Lib | livekit-transport", function (hooks) {
  hooks.beforeEach(function () {
    this.originalLiveKitClient = window.LivekitClient;
    this.originalMediaStream = window.MediaStream;
    this.events = {
      TrackSubscribed: "trackSubscribed",
      TrackUnsubscribed: "trackUnsubscribed",
      Reconnecting: "reconnecting",
      Reconnected: "reconnected",
      Disconnected: "disconnected",
    };
    this.Track = {
      Kind: { Audio: "audio", Video: "video" },
      Source: { Microphone: "microphone" },
    };
    window.LivekitClient = {
      Room: FakeRoom,
      RoomEvent: this.events,
      Track: this.Track,
    };
    window.MediaStream = class {
      constructor(tracks) {
        this.tracks = tracks;
      }
    };
    FakeRoom.instances = [];
    pretender.post("/resenha/rooms/1/livekit_token", () =>
      response({
        url: "wss://livekit.example.com",
        token: "livekit-token",
        room_name: "resenha-1",
        identity: "5",
      })
    );
  });

  hooks.afterEach(function () {
    window.LivekitClient = this.originalLiveKitClient;
    window.MediaStream = this.originalMediaStream;
  });

  test("joins with a server token and publishes microphone audio when allowed", async function (assert) {
    const localTrack = { id: "local-audio" };
    const transport = new LiveKitTransport();

    await transport.join(
      { id: 1 },
      { localStream: createFakeStream(localTrack), canPublish: true }
    );

    const room = FakeRoom.instances[0];
    assert.deepEqual(
      room.connectCalls,
      [{ url: "wss://livekit.example.com", token: "livekit-token" }],
      "connects to LiveKit using the server-issued payload"
    );
    assert.strictEqual(
      room.localParticipant.publications.length,
      1,
      "publishes exactly one local audio track"
    );
    assert.strictEqual(
      room.localParticipant.publications[0].track.mediaStreamTrack,
      localTrack,
      "publishes the microphone track from the supplied stream"
    );
    assert.deepEqual(
      room.localParticipant.publications[0].options,
      { source: "microphone" },
      "marks the publication as microphone audio"
    );
  });

  test("does not publish until stage permission allows publishing", async function (assert) {
    const localTrack = { id: "local-audio" };
    const transport = new LiveKitTransport();

    await transport.join(
      { id: 1 },
      { localStream: createFakeStream(localTrack), canPublish: false }
    );

    const room = FakeRoom.instances[0];
    assert.strictEqual(
      room.localParticipant.publications.length,
      0,
      "listeners do not publish on join"
    );

    await transport.setCanPublish(true, createFakeStream(localTrack));
    assert.strictEqual(
      room.localParticipant.publications.length,
      1,
      "promotion publishes the local track"
    );

    await transport.setCanPublish(false);
    assert.deepEqual(
      room.localParticipant.unpublished,
      [
        {
          track: room.localParticipant.publications[0].track,
          stopOnUnpublish: false,
        },
      ],
      "demotion unpublishes without stopping the browser microphone track"
    );
  });

  test("maps subscribed audio tracks to Discourse user ids and removes them on unsubscribe", async function (assert) {
    const added = [];
    const removed = [];
    const transport = new LiveKitTransport({
      onRemoteStream: (roomId, userId, stream) =>
        added.push({ roomId, userId, stream }),
      onRemoteStreamRemoved: (roomId, userId) =>
        removed.push({ roomId, userId }),
    });

    await transport.join({ id: 1 }, { canPublish: false });

    const room = FakeRoom.instances[0];
    const mediaStreamTrack = { id: "remote-audio" };
    room.emit(
      this.events.TrackSubscribed,
      { kind: "audio", mediaStreamTrack },
      {},
      { identity: "42" }
    );

    assert.strictEqual(added.length, 1, "registers one remote stream");
    assert.deepEqual(
      { roomId: added[0].roomId, userId: added[0].userId },
      { roomId: 1, userId: 42 },
      "normalizes LiveKit string identities to numeric Discourse user ids"
    );
    assert.deepEqual(
      added[0].stream.tracks,
      [mediaStreamTrack],
      "wraps the subscribed audio track in a MediaStream"
    );

    room.emit(
      this.events.TrackUnsubscribed,
      { kind: "audio" },
      {},
      { identity: "42" }
    );

    assert.deepEqual(
      removed,
      [{ roomId: 1, userId: 42 }],
      "removes the matching remote stream when the audio track unsubscribes"
    );
  });

  test("reports reconnect state and disconnects cleanly on leave", async function (assert) {
    const states = [];
    const removed = [];
    const transport = new LiveKitTransport({
      onStateChange: (roomId, state) => states.push({ roomId, state }),
      onRemoteStreamRemoved: (roomId, userId) =>
        removed.push({ roomId, userId }),
    });

    await transport.join({ id: 1 }, { canPublish: false });

    const room = FakeRoom.instances[0];
    room.emit(
      this.events.TrackSubscribed,
      { kind: "audio", mediaStreamTrack: { id: "remote-audio" } },
      {},
      { identity: "42" }
    );
    room.emit(this.events.Reconnecting);
    room.emit(this.events.Reconnected);

    await transport.leave();

    assert.deepEqual(
      states,
      [
        { roomId: 1, state: "reconnecting" },
        { roomId: 1, state: "connected" },
      ],
      "forwards LiveKit reconnect states to the service"
    );
    assert.deepEqual(
      removed,
      [{ roomId: 1, userId: 42 }],
      "removes active remote streams during leave"
    );
    assert.true(room.disconnected, "disconnects the LiveKit room");
  });
});
