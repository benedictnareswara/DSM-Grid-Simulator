/** Whether readings are coming in. Not yet connected is no failure, so it does not look like one. */
export function ReadingsBadge({ connected, everConnected }: { connected: boolean; everConnected: boolean }) {
  const [tone, text] = connected
    ? ["live", "Live"]
    : everConnected
      ? ["offline", "Offline"]
      : ["unknown", "Connecting"];
  return (
    <span className={`ds-badge ds-badge--${tone}`} title="Grid readings, streamed straight from the server">
      <span className="ds-dot" />
      {text}
    </span>
  );
}
