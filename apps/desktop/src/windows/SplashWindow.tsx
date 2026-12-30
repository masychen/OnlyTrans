import { useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import logoUrl from "../assets/logo.svg";

export function SplashWindow() {
  const [exiting, setExiting] = useState(false);
  const dismissedRef = useRef(false);
  const timerRef = useRef<number | null>(null);

  const dismissNow = () => {
    if (dismissedRef.current) return;
    dismissedRef.current = true;
    if (timerRef.current) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    setExiting(true);
    window.setTimeout(() => {
      void getCurrentWindow().hide();
    }, 220);
  };

  useEffect(() => {
    const win = getCurrentWindow();
    const unlistenClose = win.listen("splash://close", () => {
      dismissNow();
    });
    const unlistenShow = win.listen("splash://show", () => {
      dismissedRef.current = false;
      setExiting(false);
      requestAnimationFrame(() => {
        requestAnimationFrame(() => {
          void win.center().then(() => win.show());
        });
      });
      if (timerRef.current) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(dismissNow, 1100);
    });
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") dismissNow();
    };
    window.addEventListener("keydown", onKey);

    // Hard failsafe: splash can NEVER get stuck even if backend closed before WebView2 mounted
    timerRef.current = window.setTimeout(dismissNow, 1100);

    return () => {
      if (timerRef.current) window.clearTimeout(timerRef.current);
      window.removeEventListener("keydown", onKey);
      void unlistenClose.then((fn) => fn());
      void unlistenShow.then((fn) => fn());
    };
  }, []);

  const handleLogoReady = () => {
    if (dismissedRef.current) return;
    const win = getCurrentWindow();
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        if (!dismissedRef.current) {
          void win.center().then(() => win.show());
        }
      });
    });
  };

  return (
    <div className="splash-shell" onClick={dismissNow}>
      <div className={`splash-card ${exiting ? "exiting" : ""}`}>
        <div className="splash-logo-wrap">
          <img
            src={logoUrl}
            alt="OnlyTrans"
            className="splash-logo"
            draggable={false}
            onLoad={handleLogoReady}
            onError={handleLogoReady}
          />
        </div>
        <h3>OnlyTrans</h3>
        <p>框一下，外文原地变中文</p>
        <div className="splash-bar">
          <i />
        </div>
      </div>
    </div>
  );
}
