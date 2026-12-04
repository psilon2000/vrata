# API Contracts

## Overview

The API layer starts as the boundary between runtime, room state, and media services. `M0` contracts are intentionally narrow and versioned through manifest schema.

## Endpoints

### `GET /health`

Returns service liveness for local and staging smoke checks.

Response:

```json
{
  "status": "ok",
  "service": "api",
  "port": 4000
}
```

Once identity floor 2 is active, `features.identityProtocolVersion` is `2`; the runtime uses it to choose how it reads
template defaults before entry and how it requests room access.

### `GET /api/rooms/:roomId/manifest`

Returns the room manifest used by runtime boot.

Response shape:

```json
{
  "schemaVersion": 1,
  "tenantId": "demo-tenant",
  "roomId": "demo-room",
  "template": "meeting-room-basic",
  "features": {
    "voice": true,
    "spatialAudio": true,
    "screenShare": false
  },
  "quality": {
    "default": "desktop-standard",
    "mobile": "mobile-lite",
    "xr": "xr"
  },
  "access": {
    "joinMode": "link",
    "guestAllowed": true
  }
}
```

### `GET /api/rooms/:roomId/prejoin-settings`

Anonymous pre-join read of a room's template settings. The identity boundary does not filter it by path: it answers
only rooms an anonymous guest enters by link (public or unlisted, guests allowed, not disabled, not portal-managed).
The settings are copied field by field and carry nothing else of the room.

```json
{
  "roomId": "demo-room",
  "settings": {
    "layout": "meeting",
    "notes": { "enabled": true, "defaultScope": "shared" },
    "audio": { "enabled": true, "spatial": true, "joinMutedByDefault": false, "participantLayout": "round-table" },
    "presentation": { "enabled": true, "surfaceId": "debug-main" }
  }
}
```

`settings` is `null` for such a room without template settings. Every other room, including a missing one, gets
the refusal of an anonymous manifest read: `409 identity_upgrade_required` at floor 2 or for a bound room,
otherwise `404 room_not_found`. At floor 2 the runtime reads this route before the guest screen; at floor 1 it
keeps reading the manifest.

### `POST /api/tokens/state`

Returns a short-lived signed room session token used by runtime, `apps/room-state`, and media token issuing.

Request:

```json
{
  "roomId": "demo-room",
  "participantId": "p1",
  "displayName": "Guest",
  "requestedRole": "guest"
}
```

Response:

```json
{
  "token": "base64url-payload.hmac-signature",
  "expiresInSeconds": 900,
  "sessionId": "session-id",
  "role": "guest",
  "permissions": ["room.join", "audio.join", "surface.view"]
}
```

Signed payload claims are `tenantId`, `roomId`, `participantId`, `displayName`, `role`, optional `roleSource`, `permissions`, `sessionId`, `iat`, `exp`, and `jti`. The server normalizes permissions from the signed role when validating the token.

### `POST /api/tokens/media`

Returns a media-plane join token payload for `LiveKit`.

Requires `Authorization: Bearer <room-session-token>`. The session token must match the requested room and participant. The API derives publish grants from signed room permissions instead of trusting caller-provided role claims.

Request:

```json
{
  "roomId": "demo-room",
  "participantId": "p1",
  "canPublishAudio": true,
  "canPublishVideo": false
}
```

Runtime-mutating endpoints also require the same session token:

- `PUT /api/rooms/:roomId/presence/:participantId`
- `DELETE /api/rooms/:roomId/presence/:participantId`
- `POST /api/rooms/:roomId/diagnostics`
- `PUT /api/rooms/:roomId/xr-telemetry/:participantId`
- `POST /api/tokens/remote-browser-frame`

Response:

```json
{
  "token": "base64url-encoded-payload",
  "expiresInSeconds": 900,
  "livekitUrl": "ws://localhost:7880"
}
```

### Control-plane AuthN/AuthZ

Control-plane protected actions are deny-by-default. They require either `x-vrata-admin-token: <CONTROL_PLANE_ADMIN_TOKEN>` or `Authorization: Bearer <room-session-token>`.

Only the `CONTROL_PLANE_ADMIN_TOKEN` header is an operator/admin identity. Signed room-session tokens can authorize only explicitly allowed room-scoped actions; a room-session role named `admin` is not treated as a control-plane admin.

Host-owned control-plane actions require a trusted room-session role source. Tokens minted through dev-role query mode are valid runtime tokens but are denied for control-plane host-owned actions.

Missing identity returns `401` with `reason: "missing_identity"`. A valid identity without the declared permission returns `403` with `reason: "permission_denied"`.

The current permission matrix is documented in [`docs/security/permissions.md`](./security/permissions.md). The protected endpoint groups are:

- tenant writes
- room create/update/delete
- host-own-room scene-bundle binding
- asset writes
- scene-bundle writes
- XR telemetry admin/host-own-room reads
- control-plane audit reads

Every protected authorization decision writes a control-plane audit entry with `requestId`, `actor`, `action`, `object`, `permission`, and `result`. Operators can inspect the bounded in-memory log with `GET /api/audit/control-plane` using an admin identity.

### Portal integration API

`/integration/v1/*` is the server-to-server API for a portal-managed deployment. It is disabled unless `VRATA_PORTAL_MANAGED=true`, is not routed by the public ingress, and is described in [`docs/integration-api.md`](./integration-api.md). On such a deployment the state, media and presence endpoints above answer `404 room_not_found` for unknown rooms and `410 access_expired` / `423 room_paused` for managed rooms outside their access window; tokens of managed rooms never outlive the room's effective cutoff.

### Personal room administrators

These identity-v2 routes require the current owner of a personal room outside the portal:

| Route | Request and result |
| --- | --- |
| `GET /api/rooms/:roomId/administrators` | `200 {revision, items}`. Each active item has `assignmentId`, `participantId`, `displayName`, `assignedAt`, including participants who have left. |
| `POST /api/rooms/:roomId/administrators` | `{participantId, expectedRevision}`; `201 {assignment, revision}` or `200` with the same shape when the assignment already exists. |
| `POST /api/rooms/:roomId/administrators/:assignmentId/revoke` | `{expectedRevision}`; `200 {assignmentId, revokedAt, revision}`. Repeating a revoke at the current revision returns the original `revokedAt`. |

Use the roster's `revision` as `expectedRevision`. A stale roster produces `409 authority_conflict`, and an unknown target or assignment produces `404`. The session token response and the caller's `/session-control` view report `roomAdministratorRevision` and add `isRoomAdministrator: true` when assigned (in `participant` for the session-control view). The base role and session authority revision are independent. `canManageRoomAdministrators` marks the owner-only roster controls. The session-control view may also identify present targets the caller cannot remove and disable ownership transfer for addressed custom rooms. Portal roster routes are documented separately in [Integration API](integration-api.md#room-administrator-extension-room-administrator-v1).

### Room documents and presentation media

- `GET /api/rooms/:roomId/documents` requires `document.view`.
- `POST /api/rooms/:roomId/documents` requires `document.upload`. PDF, PNG, JPEG, WebP, MP4, and WebM uploads are validated before storage. Images use server-read dimensions; video containers are sniffed and browser-read dimensions/duration are bounded by the server.
- `GET /api/rooms/:roomId/documents/:documentId/download` requires `document.download` and returns an attachment.
- `POST /api/rooms/:roomId/documents/:documentId/surface` requires `document.present`; only validated PDF, image, and video documents can be bound.
- An action authorized by a room administrator assignment uses `surface-guard` instead of `surface`. The binding changes when room-state confirms the selection for the current assignment; the legacy endpoint returns `409 surface_guard_required`.
- `GET /api/rooms/:roomId/documents/:documentId/presentation` requires `surface.view`, returns an inline PDF only while the document is bound, and is used by in-room viewers including guests.
- `GET /api/rooms/:roomId/documents/:documentId/content` requires `surface.view` and returns bounded image/video bytes only while the document is bound.
- `DELETE /api/rooms/:roomId/documents/:documentId` requires `document.delete`, removes matching active PDF/image/video objects through the internal room-state API, deletes the blob, and soft-deletes metadata.

The `presenter`, `host`, and operator `admin` roles have `document.present`. Members and guests remain view-only for presentation state. Images are limited to 16,384 pixels per dimension and 67 million pixels; videos are limited to four hours. Configure the shared PDF/image/video upload size with `DOCUMENT_UPLOAD_MAX_BYTES` and page count with `PDF_PRESENTATION_MAX_PAGES`. Video delivery intentionally uses the bounded upload blob; adaptive streaming and transcoding are not provided.

## Notes

- Room session tokens are signed with `STATE_TOKEN_SECRET` and expire through the `exp` claim.
- Dev role escalation through `requestedRole` is allowed only when the dev-role query mode is enabled; production-safe configs disable it.
- `schemaVersion` must remain explicit in every manifest.
- Runtime should degrade gracefully if media or XR features are unavailable.
