import { HttpsError } from "firebase-functions/v2/https";
import { db } from "../lib/firebase";
import { canManageMenu, STAFF_ROLES } from "./roles";

/** Authorise menu writes against this business's current access settings. */
export async function menuActor(auth: { token: Record<string, unknown> } | undefined) {
  if (!auth) throw new HttpsError("unauthenticated", "Sign in first.");
  const { tenant_id: tenantId, staff_id: staffId, staff_role: role } = auth.token;
  if (typeof tenantId !== "string" || !tenantId || typeof staffId !== "string" || !staffId
    || typeof role !== "string" || !STAFF_ROLES.has(role)) {
    throw new HttpsError("permission-denied", "Sign in with a staff account.");
  }
  if (role !== "owner") {
    const settings = await db.collection("tenant_settings").doc(tenantId).get();
    if (!canManageMenu(settings.data() || {}, role)) {
      throw new HttpsError("permission-denied", "Ask the owner for Menu Admin access.");
    }
  }
  return { tenantId, staffId, role };
}
