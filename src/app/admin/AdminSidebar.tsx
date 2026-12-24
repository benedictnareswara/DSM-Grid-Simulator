"use client";

import { useEffect, useState } from "react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { Icon, type IconName } from "@/components/Icon";
import { useAuth } from "@/hooks/useAuth";
import { useFetched } from "@/hooks/useFetched";
import { useTheme } from "@/hooks/useTheme";
import {
  apiGetAlertCount,
  apiGetAuditCount,
  apiGetParticipationCount,
  apiGetUserCounts,
} from "@/hooks/useGridWebSocket";
import { useAdminSocket } from "./GridSocketProvider";
import { BrinEmblem } from "@/components/Brand";
import { GatewayBadge } from "@/components/GatewayBadge";
import { ReadingsBadge } from "@/components/ReadingsBadge";
import { alertKey } from "@/lib/live";
import type { ThemePreference } from "@/lib/theme";

/** The admin shell's navigation rail. */

interface NavItem {
  href: string;
  label: string;
  icon: IconName;
  /** Which count endpoint feeds the badge, if any. */
  count?: keyof Counts;
}

const NAV: NavItem[] = [
  { href: "/admin", label: "Control Room", icon: "dashboard" },
  { href: "/admin/alerts", label: "Alerts", icon: "alerts", count: "alerts" },
  { href: "/admin/participation", label: "Participation", icon: "history", count: "responses" },
  { href: "/admin/accounts", label: "Accounts", icon: "people", count: "accounts" },
  { href: "/admin/audit", label: "Audit log", icon: "audit", count: "audit" },
];

interface Counts {
  alerts: number;
  responses: number;
  accounts: number;
  audit: number;
  /** Not a nav badge — drives the "waiting for approval" dot. */
  pendingAccounts: number;
}

async function loadCounts(): Promise<Counts> {
  const [alerts, responses, users, audit] = await Promise.all([
    apiGetAlertCount(),
    apiGetParticipationCount(),
    apiGetUserCounts(),
    apiGetAuditCount(),
  ]);
  return { alerts, responses, audit, accounts: users.total, pendingAccounts: users.pending };
}

const THEMES: { id: ThemePreference; icon: IconName; label: string }[] = [
  { id: "light", icon: "sun", label: "Light" },
  { id: "dark", icon: "moon", label: "Dark" },
  { id: "system", icon: "auto", label: "System" },
];

export function AdminSidebar() {
  const pathname = usePathname();
  const { username, logout } = useAuth();
  const { preference, setTheme } = useTheme();
  const {
    alerts,
    connected,
    connectionNonce,
    gateway,
    householdCount,
    consumerCount,
    accountsNonce,
    historyNonce,
  } = useAdminSocket();

  // Alerts raised by a tick arrive on the socket, ahead of any refetch.
  const newest = alerts.length > 0 ? alertKey(alerts[0]) : "";
  // A missing badge is not a reason to break the nav, so a failure here just leaves them out.
  const counts = useFetched("counts", `${accountsNonce}|${historyNonce}|${newest}`, loadCounts).data;
  const [drawerOpen, setDrawerOpen] = useState(false);

  useEffect(() => {
    if (!drawerOpen) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setDrawerOpen(false);
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [drawerOpen]);

  const isActive = (href: string) =>
    href === "/admin" ? pathname === "/admin" : pathname.startsWith(href);

  return (
    <>
      {/* Narrow-screen bar. The gateway's state rides it, because the rail is hidden. */}
      <div className="ds-topbar">
        <button
          className="ds-btn ds-btn--icon ds-btn--ghost"
          onClick={() => setDrawerOpen(true)}
          aria-label="Open navigation"
          aria-expanded={drawerOpen}
        >
          <Icon name="menu" size={20} />
        </button>
        <span className="ds-topbar__brand">
          <BrinEmblem size={24} />
          DSM Grid
        </span>
        {connected ? (
          <GatewayBadge gateway={gateway} label="Gateway" />
        ) : (
          <ReadingsBadge connected={false} everConnected={connectionNonce > 0} />
        )}
      </div>

      {drawerOpen && (
        <div
          className="ds-scrim"
          onClick={() => setDrawerOpen(false)}
          aria-hidden="true"
        />
      )}

      <aside className={`ds-sidebar ${drawerOpen ? "ds-sidebar--open" : ""}`}>
        <div className="ds-sidebar__brand">
          <BrinEmblem size={30} />
          <span className="ds-sidebar__wordmark">
            DSM Grid
            <span>Operator console</span>
          </span>
        </div>

        <nav className="ds-sidebar__nav" aria-label="Sections">
          {NAV.map((item) => {
            const active = isActive(item.href);
            const badge = (item.count && counts?.[item.count]) ?? 0;
            const waiting = item.href === "/admin/accounts" ? counts?.pendingAccounts ?? 0 : 0;
            return (
              <Link
                key={item.href}
                href={item.href}
                // The collapsed rail shows only the icon, so the name can't depend on the words.
                aria-label={[item.label, badge > 0 && badge, waiting > 0 && `${waiting} waiting for approval`]
                  .filter(Boolean)
                  .join(", ")}
                title={item.label}
                className={`ds-navitem ${active ? "ds-navitem--active" : ""}`}
                aria-current={active ? "page" : undefined}
                // Closes the narrow-screen drawer on the click that navigates.
                onClick={() => setDrawerOpen(false)}
              >
                <Icon name={item.icon} size={18} className="ds-navitem__icon" />
                <span className="ds-navitem__label">{item.label}</span>
                {badge > 0 && (
                  <span className="ds-navitem__count">{badge.toLocaleString()}</span>
                )}
                {waiting > 0 && (
                  <span className="ds-navitem__flag" title={`${waiting} waiting for approval`} />
                )}
              </Link>
            );
          })}
        </nav>

        <div className="ds-sidebar__status">
          <div className="ds-sidebar__statrow">
            <span className="ds-sidebar__statlabel">Readings</span>
            <ReadingsBadge connected={connected} everConnected={connectionNonce > 0} />
          </div>
          <div className="ds-sidebar__statrow">
            <span className="ds-sidebar__statlabel">Gateway</span>
            <GatewayBadge gateway={gateway} />
          </div>
          <div className="ds-sidebar__statrow">
            <span className="ds-sidebar__statlabel">Households</span>
            <span className="ds-sidebar__statvalue">
              {householdCount}
              {consumerCount !== householdCount && (
                <span className="ds-sidebar__statsub"> on {consumerCount} devices</span>
              )}
            </span>
          </div>
        </div>

        <div className="ds-sidebar__foot">
          <div
            className="ds-segment ds-segment--icons"
            role="group"
            aria-label="Appearance"
            style={
              {
                "--n": THEMES.length,
                "--i": THEMES.findIndex((t) => t.id === preference),
              } as React.CSSProperties
            }
          >
            {THEMES.map((t) => (
              <button
                key={t.id}
                className="ds-segment__btn"
                aria-pressed={preference === t.id}
                aria-label={t.label}
                title={t.label}
                onClick={() => setTheme(t.id)}
              >
                <Icon name={t.icon} size={15} />
              </button>
            ))}
          </div>

          <div className="ds-sidebar__user">
            <span className="ds-sidebar__username" title={username ?? undefined}>
              {username}
            </span>
            <button
              className="ds-btn ds-btn--icon ds-btn--ghost"
              onClick={logout}
              aria-label="Sign out"
              title="Sign out"
            >
              <Icon name="logout" size={17} />
            </button>
          </div>
        </div>
      </aside>
    </>
  );
}
