import { useEffect, useState } from "react";
import { AlertTriangle } from "lucide-react";
import { api } from "./api";

// Roles & Permissions warning: permissions / workflow steps given to a group
// nobody is in, so they reach no one (e.g. after a section is retired or
// renamed). See backend lib/permissionHealth.ts - the same list is emailed
// daily while any remain.
export default function EmptyGroupWarning() {
  const [lines, setLines] = useState<string[]>([]);
  useEffect(() => {
    let cancelled = false;
    api.permissionHealth()
      .then((r: { lines?: string[] }) => { if (!cancelled) setLines(r.lines || []); })
      .catch(() => { /* warning only - never block the page */ });
    return () => { cancelled = true; };
  }, []);
  if (!lines.length) return null;
  return (
    <div role="alert" style={{ margin: "0 0 16px", padding: "12px 14px", borderRadius: 10, border: "1px solid #fca5a5", background: "#fef2f2", color: "#7f1d1d", fontSize: 13 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 8, fontWeight: 700, marginBottom: 6 }}>
        <AlertTriangle size={16} aria-hidden /> {lines.length} group{lines.length === 1 ? "" : "s"} below {lines.length === 1 ? "has" : "have"} nobody in {lines.length === 1 ? "it" : "them"} - those permissions reach no one
      </div>
      <ul style={{ margin: 0, paddingLeft: 18 }}>
        {lines.map((l) => <li key={l}>{l}</li>)}
      </ul>
      <div style={{ marginTop: 6, color: "#991b1b" }}>Replace each with the group those people are in now (Roles & Permissions, or the step in Workflow Builder).</div>
    </div>
  );
}
