import type { useAlertNotifications } from "@/hooks/useAlertNotifications";
import { Notice } from "@/components/Notice";

/** Explains why notifications are or aren't available, rather than silently doing nothing. */
export function NotificationNotice({
  support,
  permission,
  request,
  onDismiss,
}: ReturnType<typeof useAlertNotifications> & { onDismiss: () => void }) {
  if (support === "insecure") {
    return (
      <Notice title="Notifications need HTTPS" onDismiss={onDismiss}>
        This page is served over plain HTTP, so your browser blocks them. Alerts still arrive here live with a sound
        while the app is open.
      </Notice>
    );
  }
  if (support === "unsupported") {
    return (
      <Notice onDismiss={onDismiss}>
        This browser has no notification support. Alerts still arrive here live with a sound while the app is open.
      </Notice>
    );
  }
  if (permission === "denied") {
    return (
      <Notice onDismiss={onDismiss}>
        Notifications are blocked for this site. Re-enable them in your browser&rsquo;s site settings if you want
        alerts while the app is in the background.
      </Notice>
    );
  }
  if (permission === "default") {
    return (
      <Notice title="Get alerted when the grid needs you" onDismiss={onDismiss}>
        Notifications appear while this app is open or in the background.
        <span className="ds-actions">
          <button className="ds-btn ds-btn--sm" onClick={request}>
            Enable notifications
          </button>
        </span>
      </Notice>
    );
  }
  return (
    <Notice title="Notifications on" className="ds-install-hint" onDismiss={onDismiss}>
      Keep this app open or in the background to get them. Adding it to your Home Screen from the browser&rsquo;s Share
      menu makes that easier.
    </Notice>
  );
}
