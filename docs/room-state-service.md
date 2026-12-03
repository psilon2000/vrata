# Room State Service

## Current baseline

- `apps/room-state` now exposes a lightweight authoritative room-state service over WebSocket.
- Clients connect with `roomId` and `participantId` query params.
- The server keeps room state in memory and broadcasts `room_state` snapshots after joins, updates, and disconnects.

## Purpose

- This is the first step away from purely API-polled presence.
- It creates a dedicated state authority for realtime room membership and participant transforms.

## Current shape

- Health endpoint: `/health`
- WebSocket message in:
  - `participant_update`
- WebSocket message out:
  - `room_state`

Media surfaces are included in each full snapshot, together with `serverTimeMs`. The built-in `pdf-presentation`, `image-viewer`, and `video-player` objects store authoritative presentation state. Video state stores a playback position plus a server-time anchor rather than trusting client timestamps. Mutations use the existing revisioned `surface_patch_object_state` command and require `document.present`; viewers receive the same state without control permission.

Document deletion calls `DELETE /api/internal/rooms/:roomId/documents/:documentId/media-objects` with the internal service token. The room-state service removes matching PDF/image/video objects, frees their surfaces, and broadcasts the updated snapshot. The legacy `/presentation` cleanup alias remains accepted during the API/room-state rollout boundary.

Room state is currently process-memory state. Late join is supported while the service remains alive, but active presentation/page state is not restored after a room-state process restart.

### Identity v2 authority

Room-state tracks the administrator revision separately from the base role revision. A delegated surface command keeps the assignment generation it entered with. For an assignment-only session (`roomAdministratorAdmission`), relevant base-role commands also depend on that generation. Reassignment never upgrades a queued command.

The API records delegated mutations through `mark` with `delegatedEffect`. For changes such as a scene effect switch with no document binding, it records a room-level receipt over the same generation and ordinal. Room-state publishes after acceptance. `authorize-administrator` checks current access for a probe or delayed remote-browser start; it is also used in memory mode, where there is no persisted handler.

## Next step

- Wire runtime to consume this room-state service as the primary realtime channel.
- Keep API presence endpoints as fallback/diagnostic path until the migration is complete.
