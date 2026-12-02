import { createHmac } from "node:crypto";

/** Entry codes, identity credentials and sessions issued only by assignment
 * must fail closed on a platform version that cannot enforce revocation. */
export function managedRoomAdministratorKey(secret: string): string {
  return createHmac("sha256", secret).update("vrata/managed-room-administrator/v1").digest("base64url");
}
