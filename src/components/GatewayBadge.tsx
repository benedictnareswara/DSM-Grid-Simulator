import { GATEWAY_HINT, GATEWAY_LABEL, type GatewayState } from "@/lib/gateway";

const TONE: Record<GatewayState, string> = {
  up: "ds-badge--live",
  simulated: "ds-badge--simulated",
  down: "ds-badge--offline",
  unknown: "ds-badge--unknown",
};

/** The gateway's state, in words as well as colour and shape. */
export function GatewayBadge({ gateway, label }: { gateway: GatewayState; label?: string }) {
  return (
    <span className={`ds-badge ${TONE[gateway]}`} title={GATEWAY_HINT[gateway]}>
      <span className="ds-dot" />
      {label && `${label} `}
      {GATEWAY_LABEL[gateway]}
    </span>
  );
}
