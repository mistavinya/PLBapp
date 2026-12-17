import { useEffect, useState } from "react";
import Sidebar from "./Sidebar.jsx";
import { getCurrentUser } from "../api/client.js";

export default function AppLayout({ children }) {
  const [user, setUser] = useState(null);

  useEffect(() => {
    getCurrentUser().then(setUser).catch(() => {});
  }, []);

  return (
    <div className="app-layout">
      <Sidebar user={user} />
      <main className="app-content">{children}</main>
    </div>
  );
}
