# Resenha Stability, UX, and LiveKit Support Implementation Plan

> **For Hermes:** Use subagent-driven-development skill to implement this plan task-by-task.

**Goal:** Make Resenha reliable enough for wider Discourse community testing by hardening the call lifecycle/UX and adding optional LiveKit SFU support while preserving the current peer-to-peer WebRTC backend as the default.

**Architecture:** Introduce a small media transport boundary in the frontend: `p2p` wraps the existing `PeerManager`/`SignalingManager` path, while `livekit` wraps `livekit-client` room connection and track publishing/subscription. Backend additions are limited to configuration, authorization, and token issuance; LiveKit handles media/signaling when enabled. UX stability work should land first so both transports share consistent connection state, errors, cleanup, and participant rendering.

**Tech Stack:** Discourse plugin Ruby/Rails, Ember/Glimmer components and services, QUnit frontend tests, RSpec request/service/system specs, existing MessageBus presence, existing browser WebRTC, `livekit-client` 2.19.x, `livekit-server-sdk` Ruby gem 0.9.x.

---

## Current repo notes

- Local checkout: `/Users/pmusaraj/Projects/forks/resenha`
- Upstream cloned as `upstream`: `https://github.com/xfalcox/resenha.git`
- GitHub fork attempt failed with the current `gh` token: `HTTP 403: Resource not accessible by personal access token`. Implementation can continue locally; before pushing, switch to a GitHub credential with fork/create permission or create `pmusaraj/resenha` manually and add it as `origin`.
- Current default branch already includes a large WebRTC reliability pass, including:
  - `assets/javascripts/discourse/app/services/resenha-webrtc.js`
  - `assets/javascripts/discourse/lib/resenha/peer-manager.js`
  - `assets/javascripts/discourse/lib/resenha/signaling.js`
  - `assets/javascripts/discourse/lib/resenha/room-message-queue.js`
  - QUnit coverage in `test/javascripts/unit/services/resenha-webrtc-test.js`, `test/javascripts/unit/lib/*`
- Existing backend routes are under `config/routes.rb` and `app/controllers/resenha/rooms_controller.rb`.

---

## Milestone 0: Repository and baseline verification

### Task 0.1: Create working branch

**Objective:** Start all plan work on a dedicated branch.

**Files:** none

**Commands:**

```bash
cd /Users/pmusaraj/Projects/forks/resenha
git checkout main
git pull --ff-only upstream main
git checkout -b improve-stability-ux-livekit
```

**Verification:**

```bash
git branch --show-current
# Expected: improve-stability-ux-livekit
```

**Commit:** none.

### Task 0.2: Run existing test/lint baseline inside Discourse

**Objective:** Know which failures are pre-existing before changing code.

**Files:** none

**Commands:** run from the host Discourse checkout, with this plugin mounted or copied under `plugins/resenha`:

```bash
cd /Users/pmusaraj/Projects/discourse
bin/rspec plugins/resenha/spec
bin/lint plugins/resenha
```

If the plugin is only in `/Users/pmusaraj/Projects/forks/resenha`, symlink it for local testing:

```bash
cd /Users/pmusaraj/Projects/discourse/plugins
ln -sfn /Users/pmusaraj/Projects/forks/resenha resenha
cd /Users/pmusaraj/Projects/discourse
bin/rspec plugins/resenha/spec
bin/lint plugins/resenha
```

**Verification:** save any failures in the implementation notes before making code changes.

**Commit:** none.

---

## Milestone 1: Shared connection state and UX stability

### Task 1.1: Add explicit call state model

**Objective:** Replace scattered `connecting`/`active` checks with a single per-room state object that can drive UI, tests, and both transports.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/call-state.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Test: `test/javascripts/unit/lib/call-state-test.js`

**Implementation sketch:**

```js
export const CALL_STATES = Object.freeze({
  IDLE: "idle",
  JOINING: "joining",
  ACQUIRING_MEDIA: "acquiring_media",
  CONNECTING: "connecting",
  CONNECTED: "connected",
  RECONNECTING: "reconnecting",
  LEAVING: "leaving",
  ERROR: "error",
});

export default class CallStateStore {
  #states = new Map();

  get(roomId) {
    return this.#states.get(roomId) || { state: CALL_STATES.IDLE, error: null };
  }

  set(roomId, state, attrs = {}) {
    this.#states.set(roomId, { ...this.get(roomId), ...attrs, state });
    return this.get(roomId);
  }

  clear(roomId) {
    this.#states.delete(roomId);
  }

  clearAll() {
    this.#states.clear();
  }
}
```

**Service integration:**

- Add `#callStates = new CallStateStore();`
- Update `connectionStateFor(roomId)` to return `this.#callStates.get(roomId).state`.
- In `join(room)`: set `JOINING`, then `ACQUIRING_MEDIA`, then `CONNECTING`, then `CONNECTED`.
- In `leave(room)`: set `LEAVING`; after teardown call `clear(room.id)`.
- In join failures: set `ERROR` with a normalized error object.

**Tests:**

- `CallStateStore` defaults to idle.
- `set` preserves/overwrites expected attributes.
- `clear` returns to idle.
- Existing `resenha-webrtc` join tests should assert state transitions where practical.

**Commands:**

```bash
cd /Users/pmusaraj/Projects/discourse
bin/ember test --filter 'call-state'
bin/ember test --filter 'resenha-webrtc'
```

**Commit:**

```bash
git add assets/javascripts/discourse/lib/resenha/call-state.js \
  assets/javascripts/discourse/app/services/resenha-webrtc.js \
  test/javascripts/unit/lib/call-state-test.js \
  test/javascripts/unit/services/resenha-webrtc-test.js
git commit -m "DEV: add explicit Resenha call state model"
```

### Task 1.2: Normalize user-facing error messages

**Objective:** Ensure microphone denial, network failures, stale joins, and server rejections produce stable UI feedback instead of console-only warnings.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/errors.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Modify: `config/locales/client.en.yml`
- Test: `test/javascripts/unit/lib/resenha-errors-test.js`

**Error mapping:**

- `NotAllowedError` → `resenha.errors.microphone_denied`
- `NotFoundError` → `resenha.errors.microphone_not_found`
- AJAX 403 → `resenha.errors.room_access_denied`
- AJAX 422/400 → server message or `resenha.errors.join_failed`
- transport disconnect/retry exhausted → `resenha.errors.connection_unstable`

**Implementation sketch:**

```js
import { i18n } from "discourse-i18n";

export function normalizeResenhaError(error, fallbackKey = "resenha.errors.generic") {
  const name = error?.name;
  if (name === "NotAllowedError") {
    return { key: "microphone_denied", message: i18n("resenha.errors.microphone_denied") };
  }
  if (name === "NotFoundError") {
    return { key: "microphone_not_found", message: i18n("resenha.errors.microphone_not_found") };
  }
  const status = error?.jqXHR?.status || error?.status;
  if (status === 403) {
    return { key: "room_access_denied", message: i18n("resenha.errors.room_access_denied") };
  }
  return { key: "generic", message: error?.message || i18n(fallbackKey) };
}
```

**Verification:** deny microphone in a browser and confirm the sidebar/control surface shows a helpful error and returns to idle/error without ghost participants.

**Commit:** `git commit -m "UX: show stable voice room error messages"`

### Task 1.3: Add reconnecting and degraded connection UI hooks

**Objective:** Surface transient peer/transport issues to users without requiring DevTools.

**Files:**
- Modify: `assets/javascripts/discourse/lib/resenha/peer-manager.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Modify: `assets/javascripts/discourse/components/resenha/voice-canvas.gjs` or the active controls component that renders mute/deafen controls
- Modify: `assets/stylesheets/common/resenha.scss`
- Test: `test/javascripts/unit/lib/peer-manager-test.js`

**Implementation:**

- Add optional callbacks to `PeerManager` constructor:
  - `onPeerReconnecting(roomId, userId, attempt)`
  - `onPeerConnected(roomId, userId)`
  - `onPeerFailed(roomId, userId)`
- Call `onPeerReconnecting` in `#schedulePeerRestart`.
- Call `onPeerConnected` when `connectionState === "connected"`.
- Call `onPeerFailed` when max restart attempts are reached.
- In `resenha-webrtc`, track per-peer status and expose `peerStatusFor(roomId, userId)`.
- Render a subtle “Reconnecting…” status near the room controls/participant entry.

**Verification:** QUnit fake peer connection can trigger `disconnected`, `failed`, `connected`, and max attempts callbacks.

**Commit:** `git commit -m "UX: expose voice reconnect state"`

### Task 1.4: Harden leave/join idempotency and pending request cleanup

**Objective:** Prevent double-clicks and route changes from leaving stale server presence, timers, or active tracks.

**Files:**
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Modify: `test/javascripts/unit/services/resenha-webrtc-test.js`

**Implementation:**

- Keep a per-room leave promise map so duplicate leaves coalesce.
- Make `leave()` awaitable internally while preserving the public call sites.
- Always call server leave for rooms that reached backend `join`, even if microphone acquisition fails later.
- Clear heartbeats before async teardown.
- Ensure `#stopLocalStream()` runs once when no active rooms remain.

**Tests:**

- Double `leave(room)` sends one DELETE.
- Join failure after server join sends DELETE and stops tracks.
- Switching rooms does not stop local stream until replacement join completes or fails.

**Commit:** `git commit -m "FIX: make voice join and leave cleanup idempotent"`

### Task 1.5: Improve participant list consistency

**Objective:** Avoid participant flicker/duplicates when MessageBus snapshots and optimistic local updates race.

**Files:**
- Modify: `assets/javascripts/discourse/app/services/resenha-rooms.js`
- Test: add/extend `test/javascripts/unit/services/resenha-rooms-test.js`

**Implementation:**

- Add `normalizeParticipantId` helper.
- Deduplicate by numeric id on every `#setRoomParticipants`, `addParticipant`, and role/mute/speaking update.
- Preserve local UI-only fields (`is_speaking`, `locally_muted`, volume) where possible across snapshots.
- Sort active participants consistently: moderators/speakers first for stage rooms, then username/name.

**Commit:** `git commit -m "FIX: normalize voice participant snapshots"`

---

## Milestone 2: Media transport boundary

### Task 2.1: Define a transport interface

**Objective:** Make the current P2P implementation replaceable without rewriting UX/control logic.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/transports/base.js`
- Create: `assets/javascripts/discourse/lib/resenha/transports/p2p.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Test: `test/javascripts/unit/lib/transports/p2p-test.js`

**Interface:**

```js
export default class BaseTransport {
  async join(_room, _context) { throw new Error("not implemented"); }
  async leave(_roomId) { throw new Error("not implemented"); }
  async handleParticipants(_roomId, _participants) {}
  async handleSignal(_roomId, _payload) {}
  async replaceLocalTrack(_track) {}
  setMuted(_muted) {}
  destroy() {}
}
```

**P2P transport responsibilities:**

- Own `PeerManager` and `SignalingManager`.
- Accept callbacks for remote stream registration/removal, peer status, and signal queueing.
- Preserve current glare handling and lower-user-id offer behavior in `resenha-webrtc` or move it fully into `P2PTransport`.

**Verification:** Existing `resenha-webrtc` tests still pass after moving P2P internals behind the interface.

**Commit:** `git commit -m "DEV: introduce Resenha media transport interface"`

### Task 2.2: Add transport selection setting

**Objective:** Allow admins to choose P2P or LiveKit without removing existing behavior.

**Files:**
- Modify: `config/settings.yml`
- Modify: `config/locales/server.en.yml`
- Modify: `config/locales/client.en.yml`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`

**Settings:**

```yaml
resenha_media_backend:
  default: "p2p"
  type: enum
  choices:
    - p2p
    - livekit
  client: true
resenha_livekit_url:
  default: ""
  client: true
resenha_livekit_api_key:
  default: ""
resenha_livekit_api_secret:
  default: ""
  secret: true
resenha_livekit_room_prefix:
  default: "resenha"
```

**Behavior:**

- If `resenha_media_backend === "livekit"` but URL/key/secret are incomplete, backend token endpoint returns a clear 422 and frontend shows `resenha.errors.livekit_not_configured`.
- Default remains `p2p`, so existing installs are unaffected.

**Tests:** settings serialization smoke test if available; otherwise controller specs in Milestone 3.

**Commit:** `git commit -m "DEV: add Resenha media backend settings"`

---

## Milestone 3: LiveKit backend support

### Task 3.1: Add LiveKit token service

**Objective:** Issue short-lived LiveKit access tokens for authorized room participants.

**Files:**
- Modify: `plugin.rb`
- Create: `app/services/resenha/livekit_token.rb`
- Test: `spec/services/resenha/livekit_token_spec.rb`

**Dependency:** add near the top of `plugin.rb`, before `after_initialize`:

```ruby
gem "livekit-server-sdk", "0.9.0"
```

**Service behavior:**

- Validate `SiteSetting.resenha_livekit_url`, `resenha_livekit_api_key`, and `resenha_livekit_api_secret`.
- Room name: `"#{SiteSetting.resenha_livekit_room_prefix}-#{room.id}"`.
- Identity: `current_user.id.to_s`.
- Name/metadata: include username, avatar template if useful, role, and Discourse room id.
- TTL: 10 minutes.
- Grant: room join, publish audio, subscribe. For stage listeners, publish should be false until promoted to speaker.

**Implementation shape:**

```ruby
module Resenha
  class LivekitToken
    class ConfigurationError < StandardError; end

    def self.generate(room:, user:, guardian:)
      raise ConfigurationError if SiteSetting.resenha_livekit_url.blank?
      # Use livekit-server-sdk AccessToken/VideoGrant API here.
      # Return { token:, url:, room_name:, identity: }
    end
  end
end
```

**Tests:**

- Raises config error when settings missing.
- Generates room name with prefix and room id.
- Uses user id as identity.
- Stage listener receives subscribe-only/no-publish grant.

**Commit:** `git commit -m "DEV: add LiveKit token service"`

### Task 3.2: Add token endpoint

**Objective:** Let the frontend request LiveKit connection details through Discourse authorization.

**Files:**
- Modify: `config/routes.rb`
- Modify: `app/controllers/resenha/rooms_controller.rb`
- Modify: `config/locales/server.en.yml`
- Test: `spec/requests/resenha/rooms_controller_spec.rb`

**Route:**

```ruby
post :livekit_token
```

inside the `member do` block for rooms.

**Controller action:**

- Add `:livekit_token` to `before_action :load_room` list.
- Call `guardian.ensure_can_join_resenha_room!(@room)`.
- Generate token with `Resenha::LivekitToken.generate(room: @room, user: current_user, guardian: guardian)`.
- Return JSON: `{ url:, token:, room_name:, identity: }`.
- On configuration error return 422 with `resenha.errors.livekit_not_configured`.

**Tests:**

- Anonymous denied.
- User without room access denied.
- Authorized user gets token payload.
- Missing LiveKit config returns 422.

**Commit:** `git commit -m "DEV: expose LiveKit room token endpoint"`

### Task 3.3: Keep Discourse presence as the source of sidebar truth

**Objective:** LiveKit should not replace existing room membership/presence APIs initially; it should only replace media transport.

**Files:**
- Modify: `app/controllers/resenha/rooms_controller.rb` only if needed
- Modify: `docs/ARCHITECTURE.md`

**Behavior:**

- Frontend still calls existing `/join`, `/heartbeat`, `/leave`.
- LiveKit connect happens after `/join` succeeds and before the call reaches `connected`.
- `/leave` still closes sessions, badges, user status, and MessageBus participants.
- No LiveKit webhooks in the first pass. Add them only later if server-side cleanup requires them.

**Commit:** `git commit -m "DOCS: document LiveKit presence model"`

---

## Milestone 4: LiveKit frontend transport

### Task 4.1: Add `livekit-client` dependency

**Objective:** Make LiveKit browser APIs available to the plugin build.

**Files:**
- Modify: `package.json`
- Modify: `pnpm-lock.yaml`

**Command:**

```bash
cd /Users/pmusaraj/Projects/forks/resenha
pnpm add livekit-client@^2.19.0
```

**Verification:**

```bash
pnpm install --frozen-lockfile
```

**Commit:** `git commit -m "DEV: add LiveKit JavaScript client"`

### Task 4.2: Implement LiveKit transport

**Objective:** Connect to LiveKit rooms, publish microphone audio, and expose subscribed remote audio streams to the existing voice canvas.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/transports/livekit.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Test: `test/javascripts/unit/lib/transports/livekit-test.js`

**Implementation outline:**

```js
import { Room, RoomEvent, Track } from "livekit-client";
import { ajax } from "discourse/lib/ajax";
import BaseTransport from "./base";

export default class LiveKitTransport extends BaseTransport {
  #room;
  #callbacks;

  constructor(callbacks) {
    super();
    this.#callbacks = callbacks;
  }

  async join(room, { localStream, canPublish }) {
    const payload = await ajax(`/resenha/rooms/${room.id}/livekit_token`, { type: "POST" });
    this.#room = new Room({ adaptiveStream: true, dynacast: true });
    this.#wireEvents(room.id);
    await this.#room.connect(payload.url, payload.token);

    if (canPublish && localStream) {
      for (const track of localStream.getAudioTracks()) {
        await this.#room.localParticipant.publishTrack(track, { source: Track.Source.Microphone });
      }
    }
  }

  async leave() {
    this.#room?.disconnect();
    this.#room = null;
  }
}
```

**Events to handle:**

- `RoomEvent.TrackSubscribed`: if audio, register remote stream with participant identity.
- `RoomEvent.TrackUnsubscribed`: remove remote stream.
- `RoomEvent.Reconnecting`: set call state/peer state to reconnecting.
- `RoomEvent.Reconnected`: set connected.
- `RoomEvent.Disconnected`: if unexpected, show error or reconnect state.
- `RoomEvent.ParticipantMetadataChanged`: update role/mute metadata if used later.

**Important constraints:**

- LiveKit participant identity is a string user id; normalize to number before using existing participant UI helpers.
- Existing mute/deafen should still toggle local `MediaStreamTrack.enabled` and call `/toggle_mute` for sidebar state.
- PTT should work by toggling the same local track; LiveKit publishes the track once and observes enabled state.

**Commit:** `git commit -m "DEV: add LiveKit media transport"`

### Task 4.3: Transport factory and fallback behavior

**Objective:** Select `P2PTransport` or `LiveKitTransport` based on settings with clear failures.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/transports/factory.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Test: `test/javascripts/unit/lib/transports/factory-test.js`

**Rules:**

- `p2p`: current behavior.
- `livekit`: require `resenha_livekit_url`; token endpoint validates server secrets.
- Do not silently fall back from LiveKit to P2P after a failed LiveKit connect; that can surprise admins and leak room scale assumptions. Show a configuration/connection error.

**Commit:** `git commit -m "DEV: select Resenha media transport from settings"`

---

## Milestone 5: UX polish for stable calls

### Task 5.1: Pre-join permission and device readiness flow

**Objective:** Make first join less fragile by explaining microphone permission before browser prompts.

**Files:**
- Modify: active join control component/initializer, likely `assets/javascripts/discourse/initializers/resenha-sidebar.js` and/or components under `assets/javascripts/discourse/components/resenha*`
- Modify: `config/locales/client.en.yml`
- Modify: `assets/stylesheets/common/resenha.scss`
- Test: integration test under `test/javascripts/integration/components/resenha/`

**Behavior:**

- On first join, show concise copy: “Allow microphone access to join voice.”
- If permission denied, leave backend presence and display retry action.
- Store only a local “seen preflight” flag in localStorage; do not persist device ids.

**Commit:** `git commit -m "UX: add microphone preflight for voice rooms"`

### Task 5.2: Room control surface cleanup

**Objective:** Make controls stable and obvious: Join/Leave, Mute, Deafen, PTT, Noise suppression, Connection status.

**Files:**
- Modify: `assets/javascripts/discourse/components/resenha/voice-canvas.gjs` or extract `assets/javascripts/discourse/components/resenha/voice-controls.gjs`
- Modify: `assets/stylesheets/common/resenha.scss`
- Test: component integration test

**UI states:**

- Idle: `Join voice`
- Joining/acquiring: disabled `Joining…`
- Connected: `Leave`, `Mute/Unmute`, `Deafen/Undeafen`
- Reconnecting: connected controls remain visible with subtle warning
- Error: retry button and error text

**Commit:** `git commit -m "UX: stabilize voice room controls"`

### Task 5.3: Add lightweight diagnostics for admins/users

**Objective:** Make bug reports actionable without exposing secrets.

**Files:**
- Create: `assets/javascripts/discourse/lib/resenha/diagnostics.js`
- Modify: `assets/javascripts/discourse/app/services/resenha-webrtc.js`
- Modify: admin dashboard if appropriate: `assets/javascripts/discourse/admin/**` or current admin components

**Diagnostics data:**

- media backend (`p2p`/`livekit`)
- room id
- call state
- remote participant count
- browser permissions result where available
- peer/livekit connection state
- never include LiveKit token, API key, API secret, TURN credential, or SDP bodies

**Commit:** `git commit -m "DEV: add safe voice diagnostics"`

---

## Milestone 6: Documentation and rollout

### Task 6.1: Update README configuration docs

**Objective:** Document stable P2P defaults and optional LiveKit setup.

**Files:**
- Modify: `README.md`
- Modify: `docs/ARCHITECTURE.md`
- Create: `docs/LIVEKIT.md`

**Docs must cover:**

- P2P remains default and needs STUN/TURN for NAT traversal.
- LiveKit is recommended for larger rooms/reliability.
- Required settings:
  - `resenha_media_backend=livekit`
  - `resenha_livekit_url`
  - `resenha_livekit_api_key`
  - `resenha_livekit_api_secret`
  - optional `resenha_livekit_room_prefix`
- Self-hosted LiveKit or LiveKit Cloud can be used.
- No media flows through Discourse in either mode.

**Commit:** `git commit -m "DOCS: document LiveKit support"`

### Task 6.2: Add rollout checklist

**Objective:** Give admins safe enablement steps.

**Files:**
- Create: `docs/ROLLOUT.md`

**Checklist:**

1. Enable plugin for staff-only group.
2. Test P2P two-person call.
3. Configure TURN for P2P or LiveKit for SFU.
4. Test microphone denial/retry.
5. Test tab sleep/background and reconnect.
6. Test stage listener/speaker behavior.
7. Expand allowed groups gradually.

**Commit:** `git commit -m "DOCS: add Resenha rollout checklist"`

---

## Milestone 7: Final verification

### Task 7.1: Full automated test pass

**Commands:**

```bash
cd /Users/pmusaraj/Projects/discourse
bin/rspec plugins/resenha/spec
bin/lint plugins/resenha
bin/ember test --filter 'resenha'
```

**Expected:** all plugin specs, lint, and Resenha-related frontend tests pass.

### Task 7.2: Manual browser QA

**P2P QA:**

- Two browsers/users join same room.
- User A mutes/unmutes; User B sees state.
- User A deafens; audio is muted locally.
- Kill/reload one tab; other participant list clears after leave/TTL.
- Deny microphone; no ghost participant remains.
- Switch rooms rapidly; only one room remains active.

**LiveKit QA:**

- Set LiveKit settings and `resenha_media_backend=livekit`.
- Two browsers/users join same room and hear each other.
- Three+ users join without N^2 peer explosion in browser DevTools.
- Reconnect network or reload LiveKit server if feasible; UI shows reconnecting/reconnected.
- Stage listener cannot publish until promoted.

### Task 7.3: Push fork / branch

**If fork permission is fixed:**

```bash
cd /Users/pmusaraj/Projects/forks/resenha
gh repo fork xfalcox/resenha --remote=true --remote-name=origin || true
git remote -v
git push -u origin improve-stability-ux-livekit
```

**If fork already exists manually:**

```bash
git remote add origin https://github.com/pmusaraj/resenha.git
git push -u origin improve-stability-ux-livekit
```

---

## Implementation order summary

1. Land state/error/idempotency UX stability first.
2. Extract P2P transport without behavior changes.
3. Add backend LiveKit config + token endpoint.
4. Add LiveKit JS transport and transport selection.
5. Polish controls, diagnostics, and docs.
6. Run full automated and manual QA.

## Non-goals for first pass

- Video and screenshare.
- LiveKit webhooks.
- Recording.
- Admin provisioning of LiveKit servers.
- Device picker UI beyond microphone permission readiness.
- Silent fallback from LiveKit to P2P.
