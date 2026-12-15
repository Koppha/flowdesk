import React, { useEffect, useRef, useState } from "react";
import { API, api, type IosInstallLink } from "./api";
import { Apple, CheckCircle2, Clock3, Download, ExternalLink, Link2, QrCode, Settings, ShieldCheck, Smartphone, UploadCloud } from "lucide-react";

type Build = { version: string; originalFilename: string; sizeBytes: number; uploadedAt: string } | null;

function fmtSize(bytes: number) {
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function fmtDate(iso: string) {
  return new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

// iPads ask for the desktop site and report themselves as a Mac with a touch screen.
const isIOSDevice = typeof navigator !== "undefined" &&
  (/iPhone|iPad|iPod/.test(navigator.userAgent) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1));

// One platform card: a coloured band, the main action, details, and - for
// administrators - that platform's own settings at the bottom.
function PlatformCard(props: {
  name: string; tagline: string; accent: string; tint: string; icon: React.ReactNode;
  status: React.ReactNode; children: React.ReactNode; admin?: React.ReactNode;
}) {
  return (
    <section style={{ display: "flex", flexDirection: "column", background: "var(--surface)", border: "1px solid var(--border)", borderRadius: 16, overflow: "hidden", boxShadow: "0 1px 3px rgba(15,23,42,.06), 0 8px 24px rgba(15,23,42,.04)" }}>
      <div style={{ background: `linear-gradient(135deg, ${props.accent}, ${props.tint})`, color: "#fff", padding: "18px 20px", display: "flex", alignItems: "center", gap: 14 }}>
        <div style={{ width: 46, height: 46, borderRadius: 12, background: "rgba(255,255,255,.18)", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>{props.icon}</div>
        <div style={{ flex: 1, minWidth: 0 }}>
          <div style={{ fontSize: 18, fontWeight: 800, letterSpacing: -0.2 }}>{props.name}</div>
          <div style={{ fontSize: 12.5, opacity: 0.9 }}>{props.tagline}</div>
        </div>
        <div>{props.status}</div>
      </div>
      <div style={{ padding: "18px 20px", flex: 1, display: "flex", flexDirection: "column", gap: 12 }}>{props.children}</div>
      {props.admin && (
        <div style={{ borderTop: "1px dashed var(--border)", background: "var(--surface-soft)", padding: "14px 20px" }}>
          <div style={{ display: "flex", alignItems: "center", gap: 6, fontSize: 11.5, fontWeight: 700, textTransform: "uppercase", letterSpacing: 0.4, color: "var(--muted)", marginBottom: 10 }}>
            <Settings size={12} /> For administrators
          </div>
          {props.admin}
        </div>
      )}
    </section>
  );
}

function Pill({ children, tone = "light" }: { children: React.ReactNode; tone?: "light" | "dark" }) {
  return (
    <span style={{ display: "inline-flex", alignItems: "center", gap: 5, fontSize: 11.5, fontWeight: 700, padding: "4px 10px", borderRadius: 999, whiteSpace: "nowrap",
      background: tone === "light" ? "rgba(255,255,255,.22)" : "var(--surface-soft)", color: tone === "light" ? "#fff" : "var(--text)", border: tone === "light" ? "none" : "1px solid var(--border)" }}>
      {children}
    </span>
  );
}

function Steps({ items }: { items: React.ReactNode[] }) {
  return (
    <ol style={{ margin: 0, padding: 0, listStyle: "none", display: "flex", flexDirection: "column", gap: 8 }}>
      {items.map((it, i) => (
        <li key={i} style={{ display: "flex", gap: 10, fontSize: 13, lineHeight: 1.5 }}>
          <span style={{ flexShrink: 0, width: 22, height: 22, borderRadius: "50%", background: "var(--surface-soft)", border: "1px solid var(--border)", display: "flex", alignItems: "center", justifyContent: "center", fontSize: 11.5, fontWeight: 700 }}>{i + 1}</span>
          <span>{it}</span>
        </li>
      ))}
    </ol>
  );
}

const inputStyle: React.CSSProperties = { padding: "9px 11px", fontSize: 13, border: "1px solid var(--border)", borderRadius: 8, background: "var(--surface)", color: "var(--text)", width: "100%", boxSizing: "border-box" };
const primaryBtn = (bg: string, busy?: boolean): React.CSSProperties => ({ display: "inline-flex", alignItems: "center", justifyContent: "center", gap: 8, padding: "12px 20px", border: "none", borderRadius: 10, background: bg, color: "#fff", cursor: busy ? "default" : "pointer", fontSize: 14, fontWeight: 700, textDecoration: "none", opacity: busy ? 0.7 : 1, boxShadow: "0 2px 6px rgba(15,23,42,.15)" });
const smallBtn = (bg: string, disabled?: boolean): React.CSSProperties => ({ padding: "8px 14px", border: "none", borderRadius: 8, background: bg, color: "#fff", cursor: disabled ? "default" : "pointer", fontSize: 12.5, fontWeight: 600, opacity: disabled ? 0.55 : 1 });

// iPhones can't install an app file from a website, so the iPhone card links
// to where Apple hosts FlowDesk (TestFlight or the App Store), with a QR code
// for people reading this on a computer. The link itself is set by an
// administrator at the bottom of the same card.
function IPhoneCard({ link, loading, isAdmin, onSaved }: { link: IosInstallLink | null; loading: boolean; isAdmin?: boolean; onSaved: (link: IosInstallLink | null) => void }) {
  const testFlight = link?.kind === "TESTFLIGHT";
  return (
    <PlatformCard
      name="iPhone"
      tagline={link ? (testFlight ? "Through Apple's TestFlight app" : "From the App Store") : "iPhone and iPad"}
      accent="#111827" tint="#374151"
      icon={<Apple size={24} />}
      status={loading ? null : link ? <Pill><CheckCircle2 size={12} /> Available</Pill> : <Pill><Clock3 size={12} /> Coming soon</Pill>}
      admin={isAdmin ? <IPhoneLinkAdmin link={link} onSaved={onSaved} /> : undefined}
    >
      {loading ? (
        <p style={{ fontSize: 13, color: "var(--muted)", margin: 0 }}>Loading…</p>
      ) : !link ? (
        <div style={{ textAlign: "center", padding: "18px 8px", color: "var(--muted)" }}>
          <Smartphone size={34} style={{ opacity: 0.4 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)", marginTop: 8 }}>The iPhone app isn&apos;t available yet</div>
          <div style={{ fontSize: 12.5, marginTop: 4 }}>It will appear here as soon as it&apos;s ready. Until then, use FlowDesk in Safari.</div>
        </div>
      ) : (
        <>
          <div style={{ display: "flex", gap: 18, alignItems: "center", flexWrap: "wrap" }}>
            <div style={{ flex: "1 1 200px" }}>
              <a href={link.url} target="_blank" rel="noopener noreferrer" onClick={() => void api.mobileAppIosOpened()} style={primaryBtn("#111827")}>
                <ExternalLink size={17} /> Install on iPhone
              </a>
              <div style={{ fontSize: 12, color: "var(--muted)", marginTop: 8 }}>Opens {testFlight ? "TestFlight" : "the App Store"} on your iPhone.</div>
            </div>
            {!isIOSDevice && (
              <div style={{ textAlign: "center" }}>
                <img src={link.qrDataUrl} alt="QR code for the iPhone install link" width={120} height={120} style={{ display: "block", borderRadius: 10, background: "#fff", padding: 6, border: "1px solid var(--border)" }} />
                <div style={{ marginTop: 6, fontSize: 11.5, color: "var(--muted)", display: "flex", alignItems: "center", gap: 4, justifyContent: "center" }}><QrCode size={12} /> Scan with your iPhone</div>
              </div>
            )}
          </div>
          <Steps items={testFlight ? [
            <>Open the link on your iPhone: tap the button, or scan the code with the Camera app.</>,
            <>If you don&apos;t have it yet, install <b>TestFlight</b> from the App Store, then open the link again.</>,
            <>Tap <b>Accept</b>, then <b>Install</b>.</>,
            <>Open FlowDesk from your home screen and sign in with your FlowDesk account.</>
          ] : [
            <>Open the link on your iPhone: tap the button, or scan the code with the Camera app.</>,
            <>Tap <b>Get</b> in the App Store.</>,
            <>Open FlowDesk and sign in with your FlowDesk account.</>
          ]} />
          {testFlight && <div style={{ fontSize: 12, color: "var(--muted)" }}>Updates arrive through TestFlight, which tells you when a new version is ready.</div>}
        </>
      )}
    </PlatformCard>
  );
}

function IPhoneLinkAdmin({ link, onSaved }: { link: IosInstallLink | null; onSaved: (link: IosInstallLink | null) => void }) {
  const [url, setUrl] = useState(link?.url || "");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  useEffect(() => setUrl(link?.url || ""), [link?.url]);

  async function save(next: string) {
    setError(null);
    setSaved(false);
    setSaving(true);
    try {
      const r = await api.setMobileAppIosLink(next.trim());
      onSaved(r.link);
      setSaved(true);
    } catch (e: any) {
      setError(e.message);
    } finally {
      setSaving(false);
    }
  }

  const unchanged = !url.trim() || url.trim() === link?.url;
  return (
    <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
      <label style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}><Link2 size={13} /> Install link</label>
      <span style={{ fontSize: 12, color: "var(--muted)" }}>
        The TestFlight public link (App Store Connect → TestFlight → your external group → Public Link) or, later, the App Store link.
      </span>
      <input type="url" placeholder="https://testflight.apple.com/join/…" value={url} onChange={(e) => { setUrl(e.target.value); setSaved(false); }} style={inputStyle} />
      {error && <span style={{ fontSize: 12, color: "#dc2626" }}>{error}</span>}
      {saved && <span style={{ fontSize: 12, color: "#16a34a" }}>{link ? "Saved: staff now see Install on iPhone." : "Removed: the iPhone card says it isn't available yet."}</span>}
      <div style={{ display: "flex", gap: 8 }}>
        <button onClick={() => save(url)} disabled={saving || unchanged} style={smallBtn("#111827", saving || unchanged)}>{saving ? "Saving…" : "Save link"}</button>
        {link && (
          <button onClick={() => { if (confirm("Remove the iPhone link? Staff will see that the iPhone app isn't available.")) void save(""); }} disabled={saving}
            style={{ padding: "8px 14px", border: "1px solid var(--border)", borderRadius: 8, background: "transparent", color: "var(--text)", cursor: "pointer", fontSize: 12.5, fontWeight: 600 }}>
            Remove
          </button>
        )}
      </div>
    </div>
  );
}

// No public Play Store listing - being logged into FlowDesk at all is the
// access control (see backend-v2/src/lib/mobileAppBuilds.ts). Anyone signed
// in can download the current build; only ADMIN can upload a new one.
export default function GetTheApp({ isAdmin }: { isAdmin?: boolean }) {
  const [build, setBuild] = useState<Build>(null);
  const [loading, setLoading] = useState(true);
  const [downloading, setDownloading] = useState(false);
  const [version, setVersion] = useState("");
  const [file, setFile] = useState<File | null>(null);
  const [uploading, setUploading] = useState(false);
  const [uploadError, setUploadError] = useState<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [iosLink, setIosLink] = useState<IosInstallLink | null>(null);
  const [iosLoading, setIosLoading] = useState(true);

  function loadLatest() {
    setLoading(true);
    api.latestMobileAppBuild()
      .then((r: any) => setBuild(r?.build || null))
      .catch(() => setBuild(null))
      .finally(() => setLoading(false));
  }

  useEffect(loadLatest, []);

  useEffect(() => {
    api.mobileAppIosLink()
      .then((r) => setIosLink(r?.link || null))
      .catch(() => setIosLink(null))
      .finally(() => setIosLoading(false));
  }, []);

  async function handleDownload() {
    // A short-lived token in the URL, not a fetched Blob: this file can be
    // 200MB+, and buffering the whole thing into page memory before
    // anything happens is exactly what left the button stuck on
    // "Preparing…" with no progress. A plain <a> download lets the browser
    // stream it natively instead, with its own progress UI.
    setDownloading(true);
    try {
      const { token } = await api.mobileAppDownloadToken();
      const a = document.createElement("a");
      a.href = `${API}/mobile-app/download?platform=ANDROID&token=${encodeURIComponent(token)}`;
      a.download = build?.originalFilename || "flowdesk.apk";
      a.click();
    } catch (e: any) {
      alert("Couldn't start the download: " + e.message);
    } finally {
      setDownloading(false);
    }
  }

  async function handleUpload() {
    if (!file) { setUploadError("Choose an .apk file first"); return; }
    if (!version.trim()) { setUploadError("Enter a version"); return; }
    setUploadError(null);
    setUploading(true);
    try {
      await api.uploadMobileAppApk(file, version.trim());
      setFile(null);
      setVersion("");
      if (fileInputRef.current) fileInputRef.current.value = "";
      loadLatest();
    } catch (e: any) {
      setUploadError(e.message);
    } finally {
      setUploading(false);
    }
  }

  const androidCard = (
    <PlatformCard
      name="Android"
      tagline="Direct install, no store needed"
      accent="#15803d" tint="#22c55e"
      icon={<Smartphone size={24} />}
      status={loading ? null : build ? <Pill><CheckCircle2 size={12} /> Version {build.version}</Pill> : <Pill><Clock3 size={12} /> Coming soon</Pill>}
      admin={isAdmin ? (
        <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
          <label style={{ fontSize: 12.5, fontWeight: 600, display: "flex", alignItems: "center", gap: 6 }}><UploadCloud size={13} /> Upload a new build</label>
          <div style={{ display: "flex", gap: 8, flexWrap: "wrap" }}>
            <input type="text" placeholder="Version (e.g. 1.4.1)" value={version} onChange={(e) => setVersion(e.target.value)} style={{ ...inputStyle, flex: "0 1 150px", width: "auto" }} />
            <input ref={fileInputRef} type="file" accept=".apk" onChange={(e) => setFile(e.target.files?.[0] || null)} style={{ fontSize: 12.5, flex: "1 1 180px", alignSelf: "center" }} />
          </div>
          {uploadError && <span style={{ fontSize: 12, color: "#dc2626" }}>{uploadError}</span>}
          <div><button onClick={handleUpload} disabled={uploading} style={smallBtn("#15803d", uploading)}>{uploading ? "Uploading…" : "Upload build"}</button></div>
        </div>
      ) : undefined}
    >
      {loading ? (
        <p style={{ fontSize: 13, color: "var(--muted)", margin: 0 }}>Loading…</p>
      ) : !build ? (
        <div style={{ textAlign: "center", padding: "18px 8px", color: "var(--muted)" }}>
          <Smartphone size={34} style={{ opacity: 0.4 }} />
          <div style={{ fontSize: 14, fontWeight: 600, color: "var(--text)", marginTop: 8 }}>No build has been uploaded yet</div>
        </div>
      ) : (
        <>
          <div>
            <button onClick={handleDownload} disabled={downloading} style={primaryBtn("#16a34a", downloading)}>
              <Download size={17} /> {downloading ? "Preparing…" : "Download for Android"}
            </button>
            <div style={{ display: "flex", gap: 6, flexWrap: "wrap", marginTop: 10 }}>
              <Pill tone="dark">Version {build.version}</Pill>
              <Pill tone="dark">{fmtSize(build.sizeBytes)}</Pill>
              <Pill tone="dark">Updated {fmtDate(build.uploadedAt)}</Pill>
            </div>
          </div>
          <Steps items={[
            <>Tap <b>Download for Android</b> on your phone and open the file when it finishes.</>,
            <>First time only: Android asks to let FlowDesk install apps. That&apos;s expected for an internal app - allow it once.</>,
            <>Tap <b>Install</b>, open FlowDesk and sign in with your FlowDesk account.</>
          ]} />
          <div style={{ display: "flex", gap: 8, alignItems: "flex-start", fontSize: 12, color: "var(--muted)", background: "var(--surface-soft)", border: "1px solid var(--border)", borderRadius: 10, padding: "9px 11px" }}>
            <ShieldCheck size={15} style={{ flexShrink: 0, color: "#15803d" }} />
            <span>FlowDesk serves the signed app file straight from this page. You had to sign in to see this button, so nobody outside FlowDesk can reach it.</span>
          </div>
        </>
      )}
    </PlatformCard>
  );

  const iphoneCard = <IPhoneCard link={iosLink} loading={iosLoading} isAdmin={isAdmin} onSaved={setIosLink} />;

  return (
    <div style={{ maxWidth: 1080, padding: 24 }}>
      <div style={{ display: "flex", alignItems: "center", gap: 14, marginBottom: 20 }}>
        <div style={{ width: 52, height: 52, borderRadius: 14, background: "linear-gradient(135deg,#1d4ed8,#7c3aed)", color: "#fff", display: "flex", alignItems: "center", justifyContent: "center", flexShrink: 0 }}>
          <Smartphone size={26} />
        </div>
        <div>
          <h1 style={{ fontSize: 22, fontWeight: 800, margin: 0 }}>Get the FlowDesk app</h1>
          <p style={{ margin: "2px 0 0", fontSize: 13.5, color: "var(--muted)" }}>
            Approvals, requests and chat on your phone. No public store listing and no new account - sign in with your FlowDesk account.
          </p>
        </div>
      </div>

      {/* Android and iPhone side by side; they stack on narrow screens, iPhone first on iPhones. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 380px), 1fr))", gap: 20, alignItems: "stretch" }}>
        {isIOSDevice ? <>{iphoneCard}{androidCard}</> : <>{androidCard}{iphoneCard}</>}
      </div>
    </div>
  );
}
