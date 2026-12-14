import { createContext, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AppState } from "react-native";
import * as LocalAuthentication from "expo-local-authentication";
import { api, setUnauthorizedHandler } from "@/lib/api";
import { clearToken, getLastUsername, getToken, setLastUsername, setToken as storeToken } from "@/lib/secure-storage";
import { decodeUserFromToken, isTokenExpired, type FlowDeskUser } from "@/lib/jwt";

// Matches the FlowDesk Mobile write-up's Auth model:
// - "loading": deciding which of the three states below applies, on cold start.
// - "signedOut": no token stored - show the full username/password Login screen.
// - "locked": a still-valid token is stored from a previous session - show
//   the Unlock screen (biometric/passcode) instead of asking for credentials.
//   An EXPIRED token never gets here: the session is over, so it is cleared
//   and the user signs in with username and password (sessionExpired = true
//   tells the Login screen to say why). Biometrics only reopen a live
//   session; they never start a new one.
// - "signedIn": unlocked (or freshly logged in) - the token is attached to
//   every API call automatically by lib/api.ts.
export type AuthStatus = "loading" | "signedOut" | "locked" | "signedIn";

type AuthContextValue = {
  status: AuthStatus;
  user: FlowDeskUser | null;
  // True only right after login() on this app instance - never after
  // unlock(). The root layout uses this to route a fresh login through
  // /push-permission once, while a returning unlock skips straight to the
  // app (permission was already asked the first time).
  justLoggedIn: boolean;
  login: (email: string, password: string) => Promise<void>;
  unlock: () => Promise<{ ok: boolean; error?: string }>;
  logout: () => Promise<void>;
  // True when the user was sent to Login because their session ran out (or
  // the server refused it) - the Login screen explains and pre-fills.
  sessionExpired: boolean;
  lastUsername: string;
};

const AuthContext = createContext<AuthContextValue | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [status, setStatus] = useState<AuthStatus>("loading");
  const [user, setUser] = useState<FlowDeskUser | null>(null);
  const [justLoggedIn, setJustLoggedIn] = useState(false);
  const [sessionExpired, setSessionExpired] = useState(false);
  const [lastUsername, setLastUsernameState] = useState("");

  // The session is over: drop the token and go to the username/password
  // sign-in, never the biometric unlock.
  async function expireSession() {
    await clearToken().catch(() => undefined);
    setLastUsernameState(await getLastUsername());
    setUser(null);
    setJustLoggedIn(false);
    setSessionExpired(true);
    setStatus("signedOut");
  }

  useEffect(() => {
    (async () => {
      setLastUsernameState(await getLastUsername());
      const token = await getToken();
      if (token && isTokenExpired(token)) {
        await expireSession();
      } else if (token) {
        setUser(decodeUserFromToken(token));
        setStatus("locked");
      } else {
        setStatus("signedOut");
      }
    })();
  }, []);

  // The server refused the session mid-use (expired or signed out by an
  // admin) - see lib/api.ts.
  useEffect(() => {
    setUnauthorizedHandler(() => void expireSession());
    return () => setUnauthorizedHandler(null);
  }, []);

  // Coming back to the app after it sat in the background: if the session
  // ran out meanwhile, go to the sign-in rather than the unlock screen or a
  // stale, empty app.
  useEffect(() => {
    const sub = AppState.addEventListener("change", async (next) => {
      if (next !== "active") return;
      const token = await getToken();
      if (token && isTokenExpired(token)) await expireSession();
    });
    return () => sub.remove();
  }, []);

  async function login(email: string, password: string) {
    const { token } = await api.login(email, password);
    await storeToken(token);
    await setLastUsername(email);
    setLastUsernameState(email);
    setUser(decodeUserFromToken(token));
    setSessionExpired(false);
    setJustLoggedIn(true);
    setStatus("signedIn");
  }

  async function unlock(): Promise<{ ok: boolean; error?: string }> {
    // Checked again right before the prompt: the unlock screen may have been
    // open since before the session ran out.
    const token = await getToken();
    if (!token || isTokenExpired(token)) {
      await expireSession();
      return { ok: false, error: "Your session has expired. Sign in with your username and password." };
    }
    const hasHardware = await LocalAuthentication.hasHardwareAsync();
    const isEnrolled = await LocalAuthentication.isEnrolledAsync();
    if (!hasHardware || !isEnrolled) {
      // No biometrics/passcode set up on this device - fall back to a full
      // sign-in rather than silently unlocking.
      return { ok: false, error: "No biometrics or device passcode set up" };
    }
    const result = await LocalAuthentication.authenticateAsync({
      promptMessage: "Unlock FlowDesk",
      disableDeviceFallback: false
    });
    if (result.success) {
      // The prompt can sit open past the expiry time.
      const after = await getToken();
      if (!after || isTokenExpired(after)) {
        await expireSession();
        return { ok: false, error: "Your session has expired. Sign in with your username and password." };
      }
      setStatus("signedIn");
      return { ok: true };
    }
    return { ok: false, error: "error" in result ? result.error : "Authentication failed" };
  }

  async function logout() {
    await clearToken();
    setUser(null);
    setJustLoggedIn(false);
    setSessionExpired(false);
    setStatus("signedOut");
  }

  const value = useMemo(
    () => ({ status, user, justLoggedIn, login, unlock, logout, sessionExpired, lastUsername }),
    [status, user, justLoggedIn, sessionExpired, lastUsername]
  );
  return <AuthContext.Provider value={value}>{children}</AuthContext.Provider>;
}

export function useAuth() {
  const ctx = useContext(AuthContext);
  if (!ctx) throw new Error("useAuth must be used within AuthProvider");
  return ctx;
}
