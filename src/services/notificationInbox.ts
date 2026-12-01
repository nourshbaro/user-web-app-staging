import { parseInboxNotifications, parseUnreadCount } from "@/lib/notificationInbox";
import { ApiError, apiRequest } from "@/services/api";

async function readNotificationPayload(path: string) {
  const body = await apiRequest<unknown>(path);
  if (body && typeof body === "object" && "success" in body && body.success === false) {
    throw new ApiError("Notification request failed", 200, body);
  }
  return body;
}

/**
 * The signed-in user's notification inbox (portal API, through `apiRequest`:
 * auth headers, 401/403 invalidation, maintenance, timeouts). Read-only:
 * the API has no mark-read mutation. Screens read it through `notificationReads`
 * (`src/services/cachedReads.ts`), never directly.
 */
export const notificationInboxService = {
  async list() {
    return parseInboxNotifications(await readNotificationPayload("/portal/notifications"));
  },
  async unreadCount() {
    return parseUnreadCount(await readNotificationPayload("/portal/notifications/unread-count"));
  },
};
