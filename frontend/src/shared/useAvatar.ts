import { useEffect, useState } from "react";
import { API, getToken } from "../api";

// Profile pictures (backend modules/avatars). GET /avatars/:userId needs the
// session token, which an <img> can't send - so each picture is fetched once
// with it and shown from an object URL. avatar_v (the photo's version) is in
// the URL, so a changed photo is a new entry and old ones are never stale.
const cache = new Map<string, Promise<string | null>>();

function load(url: string) {
  let p = cache.get(url);
  if (!p) {
    const token = getToken();
    p = fetch(url, { headers: token ? { Authorization: `Bearer ${token}` } : {} })
      .then((r) => (r.ok ? r.blob() : null))
      .then((b) => (b ? URL.createObjectURL(b) : null))
      .catch(() => null);
    cache.set(url, p);
  }
  return p;
}

/** The picture to show for a person, or null (show initials). */
export function useAvatarSrc(userId?: string | null, avatarV?: number | null) {
  const url = userId && avatarV ? `${API}/avatars/${userId}?v=${avatarV}` : null;
  const [src, setSrc] = useState<string | null>(null);
  useEffect(() => {
    let alive = true;
    setSrc(null);
    if (url) void load(url).then((s) => alive && setSrc(s));
    return () => {
      alive = false;
    };
  }, [url]);
  return src;
}
