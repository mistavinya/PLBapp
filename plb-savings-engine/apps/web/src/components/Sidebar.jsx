import { NavLink } from "react-router-dom";
import { LayoutDashboard, FileText, Settings as SettingsIcon, LogOut } from "lucide-react";

function initials(name) {
  if (!name) return "?";
  return name
    .split(" ")
    .map((p) => p[0])
    .join("")
    .slice(0, 2)
    .toUpperCase();
}

const NAV_ITEMS = [
  { to: "/", label: "Dashboard", icon: LayoutDashboard, end: true },
  { to: "/reports", label: "Reports", icon: FileText },
  { to: "/settings", label: "Settings", icon: SettingsIcon },
];

export default function Sidebar({ user }) {
  return (
    <aside className="sidebar no-print">
      <div className="sidebar-brand">
        <img src="/logo-mark.png" alt="" className="sidebar-logo" />
        <div className="sidebar-brand-name">
          <span>Mist</span>
          <span>Avinya</span>
        </div>
      </div>

      <nav className="sidebar-nav">
        {NAV_ITEMS.map(({ to, label, icon: Icon, end }) => (
          <NavLink key={to} to={to} end={end} className={({ isActive }) => `sidebar-nav-item ${isActive ? "active" : ""}`}>
            <Icon size={16} />
            {label}
          </NavLink>
        ))}
      </nav>

      <div className="sidebar-spacer" />

      <div className="sidebar-footer">
        <div className="sidebar-user">
          <div className="av">{initials(user?.name)}</div>
          <span>{user?.name || "Loading…"}</span>
        </div>
        <button className="sidebar-signout" title="Sign out (not yet wired to real auth)">
          <LogOut size={14} /> Sign out
        </button>
      </div>
    </aside>
  );
}
