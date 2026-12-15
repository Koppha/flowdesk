import { useEffect, useRef, useState } from "react";
import { API, api, type IosInstallLink } from "./api";
import { Download, ExternalLink, Link2, Smartphone, UploadCloud } from "lucide-react";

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

// iPhones can't install an app file from a website, so the iPhone section is a
// link to where Apple hosts FlowDesk (TestFlight or the App Store), plus a QR
// code for people reading this on a computer.
function IPhoneSection({ link, loading }: { link: IosInstallLink | null; loading: boolean }) {
  const testFlight = link?.kind === "TESTFLIGHT";
  return (
    <div className="ep-panel" style={{ marginBottom: 20 }}>
      <div className="ep-panel-head">
        <div className="ep-panel-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Smartphone size={16} /> iPhone
        </div>
        {link && (
          <span style={{ fontSize: 12, color: "var(--muted)" }}>{testFlight ? "Through Apple's TestFlight app" : "From the App Store"}</span>
        )}
      </div>
      <div style={{ padding: "16px 18px" }}>
        {loading ? (
          <p style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</p>
        ) : !link ? (
          <p style={{ fontSize: 13, color: "var(--muted)" }}>The iPhone app isn&apos;t available yet.</p>
        ) : (
          <div style={{ display: "flex", gap: 20, flexWrap: "wrap", alignItems: "flex-start" }}>
            <div style={{ flex: "1 1 260px" }}>
              <a
                href={link.url}
                target="_blank"
                rel="noopener noreferrer"
                onClick={() => void api.mobileAppIosOpened()}
                style={{ display: "inline-flex", alignItems: "center", gap: 8, padding: "10px 18px", borderRadius: 8, background: "#111827", color: "#fff", fontSize: 13.5, fontWeight: 700, textDecoration: "none" }}
              >
                <ExternalLink size={16} /> Install on iPhone
              </a>
              <ol style={{ margin: "14px 0 0", paddingLeft: 18, fontSize: 13, lineHeight: 1.6 }}>
                {testFlight ? (
                  <>
                    <li>Open the link on your iPhone: tap the button, or scan the code with the Camera app.</li>
                    <li>If you don&apos;t have it yet, install <b>TestFlight</b> from the App Store, then open the link again.</li>
                    <li>Tap <b>Accept</b>, then <b>Install</b>.</li>
                    <li>Open FlowDesk from your home screen and sign in with your FlowDesk account.</li>
                  </>
                ) : (
                  <>
                    <li>Open the link on your iPhone: tap the button, or scan the code with the Camera app.</li>
                    <li>Tap <b>Get</b> in the App Store.</li>
                    <li>Open FlowDesk and sign in with your FlowDesk account.</li>
                  </>
                )}
              </ol>
              {testFlight && (
                <p style={{ marginTop: 10, fontSize: 12, color: "var(--muted)" }}>
                  Updates arrive through TestFlight, which notifies you when a new version is ready.
                </p>
              )}
            </div>
            {!isIOSDevice && (
              <div style={{ textAlign: "center" }}>
                <img src={link.qrDataUrl} alt="QR code for the iPhone install link" width={140} height={140} style={{ display: "block", borderRadius: 8, background: "#fff", padding: 6, border: "1px solid var(--border)" }} />
                <div style={{ marginTop: 6, fontSize: 11.5, color: "var(--muted)" }}>Scan with your iPhone</div>
              </div>
            )}
          </div>
        )}
      </div>
    </div>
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

  return (
    <div className="ep-panel" style={{ marginBottom: 20 }}>
      <div className="ep-panel-head">
        <div className="ep-panel-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
          <Link2 size={16} /> iPhone install link
        </div>
      </div>
      <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: 10, maxWidth: 480 }}>
        <span style={{ fontSize: 12.5, color: "var(--muted)" }}>
          The TestFlight public link (App Store Connect → TestFlight → your external group → Public Link) or, later, the App Store link.
        </span>
        <input
          type="url"
          placeholder="https://testflight.apple.com/join/…"
          value={url}
          onChange={(e) => { setUrl(e.target.value); setSaved(false); }}
          style={{ padding: "8px 10px", fontSize: 13, border: "1px solid var(--border)", borderRadius: 6 }}
        />
        {error && <span style={{ fontSize: 12, color: "#dc2626" }}>{error}</span>}
        {saved && <span style={{ fontSize: 12, color: "#16a34a" }}>{link ? "Saved: staff now see Install on iPhone." : "Removed: the iPhone section says it isn't available yet."}</span>}
        <div style={{ display: "flex", gap: 8 }}>
          <button
            onClick={() => save(url)}
            disabled={saving || !url.trim() || url.trim() === link?.url}
            style={{ padding: "8px 16px", border: "none", borderRadius: 7, background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 12.5, fontWeight: 600, opacity: saving || !url.trim() || url.trim() === link?.url ? 0.6 : 1 }}
          >
            {saving ? "Saving…" : "Save link"}
          </button>
          {link && (
            <button
              onClick={() => { if (confirm("Remove the iPhone link? Staff will see that the iPhone app isn't available.")) void save(""); }}
              disabled={saving}
              style={{ padding: "8px 16px", border: "1px solid var(--border)", borderRadius: 7, background: "transparent", cursor: "pointer", fontSize: 12.5, fontWeight: 600 }}
            >
              Remove
            </button>
          )}
        </div>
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

  return (
    <div style={{ maxWidth: 1040, padding: 24 }}>
      <h1 style={{ fontSize: 22, fontWeight: 700, margin: "0 0 4px" }}>Inside FlowDesk: Get the App</h1>
      <p style={{ margin: "0 0 20px", fontSize: 13.5, color: "var(--muted)" }}>
        No public store listing, no separate account to create. Staff only ever reach this page because they&apos;re already
        logged into FlowDesk — that login is the allow-list.
      </p>

      {/* Android and iPhone side by side; they stack on narrow screens, iPhone first on iPhones. */}
      <div style={{ display: "grid", gridTemplateColumns: "repeat(auto-fit, minmax(min(100%, 360px), 1fr))", columnGap: 20, alignItems: "stretch" }}>
      {isIOSDevice && <IPhoneSection link={iosLink} loading={iosLoading} />}

      <div className="ep-panel" style={{ marginBottom: 20 }}>
        <div className="ep-panel-head">
          <div className="ep-panel-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
            <Smartphone size={16} /> Android
          </div>
          <span style={{ fontSize: 12, color: "var(--muted)" }}>Direct install, no store needed</span>
        </div>
        <div style={{ padding: "16px 18px" }}>
          {loading ? (
            <p style={{ fontSize: 13, color: "var(--muted)" }}>Loading…</p>
          ) : !build ? (
            <p style={{ fontSize: 13, color: "var(--muted)" }}>No build has been uploaded yet.</p>
          ) : (
            <>
              <p style={{ margin: "0 0 14px", fontSize: 13.5 }}>
                FlowDesk serves the signed app file straight from this page. Because you had to log in to see this
                button, the link itself is the allow-list — nobody outside FlowDesk can reach it.
              </p>
              <button
                onClick={handleDownload}
                disabled={downloading}
                style={{ display: "flex", alignItems: "center", gap: 8, padding: "10px 18px", border: "none", borderRadius: 8, background: "#16a34a", color: "#fff", cursor: "pointer", fontSize: 13.5, fontWeight: 700, opacity: downloading ? 0.7 : 1 }}
              >
                <Download size={16} /> {downloading ? "Preparing…" : "Download for Android"}
              </button>
              <p style={{ marginTop: 10, fontSize: 12, color: "var(--muted)" }}>
                Version {build.version} · {fmtSize(build.sizeBytes)} · Updated {fmtDate(build.uploadedAt)}
              </p>
              <p style={{ marginTop: 10, fontSize: 12, color: "var(--muted)" }}>
                First time only: Android will ask permission to let FlowDesk install apps. Expected for an internal
                app — approve it once.
              </p>
            </>
          )}
        </div>
      </div>

      {!isIOSDevice && <IPhoneSection link={iosLink} loading={iosLoading} />}
      </div>

      {isAdmin && <div style={{ maxWidth: 640 }}><IPhoneLinkAdmin link={iosLink} onSaved={setIosLink} /></div>}

      {isAdmin && (
        <div className="ep-panel" style={{ maxWidth: 640 }}>
          <div className="ep-panel-head">
            <div className="ep-panel-title" style={{ display: "flex", alignItems: "center", gap: 8 }}>
              <UploadCloud size={16} /> Upload a new build
            </div>
          </div>
          <div style={{ padding: "16px 18px", display: "flex", flexDirection: "column", gap: 10, maxWidth: 360 }}>
            <input
              type="text"
              placeholder="Version (e.g. 1.4.1)"
              value={version}
              onChange={(e) => setVersion(e.target.value)}
              style={{ padding: "8px 10px", fontSize: 13, border: "1px solid var(--border)", borderRadius: 6 }}
            />
            <input
              ref={fileInputRef}
              type="file"
              accept=".apk"
              onChange={(e) => setFile(e.target.files?.[0] || null)}
              style={{ fontSize: 13 }}
            />
            {uploadError && <span style={{ fontSize: 12, color: "#dc2626" }}>{uploadError}</span>}
            <button
              onClick={handleUpload}
              disabled={uploading}
              style={{ alignSelf: "flex-start", padding: "8px 16px", border: "none", borderRadius: 7, background: "#1d4ed8", color: "#fff", cursor: "pointer", fontSize: 12.5, fontWeight: 600, opacity: uploading ? 0.7 : 1 }}
            >
              {uploading ? "Uploading…" : "Upload"}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
