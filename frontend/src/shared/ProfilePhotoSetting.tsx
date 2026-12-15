import { useRef, useState } from "react";
import { api } from "../api";
import { useAvatarSrc } from "./useAvatar";

// Settings > My Profile: add, change or remove my profile picture. Colleagues
// see it in Chat (portal and FlowDesk Mobile). The server crops it square.
export default function ProfilePhotoSetting({ userId, name, avatarV, onChange }: { userId: string; name: string; avatarV: number | null; onChange: (v: number | null) => void }) {
  const src = useAvatarSrc(userId, avatarV);
  const [busy, setBusy] = useState(false);
  const input = useRef<HTMLInputElement>(null);
  const initials = (name.trim().split(/\s+/).map((p) => p[0]).filter(Boolean).slice(0, 2).join("") || "?").toUpperCase();

  async function upload(file: File) {
    if (file.size > 10 * 1024 * 1024) return alert("The photo is too large - up to 10 MB.");
    setBusy(true);
    try {
      const r = await api.setMyAvatar(file);
      onChange(r.avatar_v);
    } catch (e: any) {
      alert("Could not save the photo: " + e.message);
    } finally {
      setBusy(false);
      if (input.current) input.current.value = "";
    }
  }

  async function remove() {
    if (!confirm("Remove your profile photo? People will see your initials instead.")) return;
    setBusy(true);
    try {
      await api.removeMyAvatar();
      onChange(null);
    } catch (e: any) {
      alert("Could not remove the photo: " + e.message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div style={{ display: "flex", alignItems: "center", gap: 12, marginBottom: 8 }}>
      <div style={{ width: 56, height: 56, borderRadius: "50%", overflow: "hidden", flexShrink: 0, display: "flex", alignItems: "center", justifyContent: "center", background: "#eff6ff", color: "#1d4ed8", fontWeight: 700, fontSize: 20, opacity: busy ? 0.6 : 1 }}>
        {src ? <img src={src} alt="Your profile photo" style={{ width: 56, height: 56, objectFit: "cover" }} /> : initials}
      </div>
      <div style={{ display: "flex", flexDirection: "column", gap: 4 }}>
        <div style={{ display: "flex", gap: 6 }}>
          <button type="button" className="ep-btn-outline" style={{ padding: "4px 10px", fontSize: 12 }} disabled={busy} onClick={() => input.current?.click()}>
            {busy ? "Saving…" : avatarV ? "Change photo" : "Add a photo"}
          </button>
          {avatarV ? (
            <button type="button" className="ep-btn-outline" style={{ padding: "4px 10px", fontSize: 12 }} disabled={busy} onClick={() => void remove()}>
              Remove
            </button>
          ) : null}
        </div>
        <span style={{ fontSize: 11, color: "var(--muted)" }}>Colleagues see it in Chat, on the website and in FlowDesk Mobile.</span>
      </div>
      <input ref={input} type="file" accept="image/*" hidden onChange={(e) => { const f = e.target.files?.[0]; if (f) void upload(f); }} />
    </div>
  );
}
