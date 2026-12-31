import React from "react";
import ReactDOM from "react-dom/client";
import { MainWindow } from "./windows/MainWindow";
import { OverlayWindow } from "./windows/OverlayWindow";
import { PinWindow } from "./windows/PinWindow";
import { TranslatedWindow } from "./windows/TranslatedWindow";
import { ToastWindow } from "./windows/ToastWindow";
import { SelectionWindow } from "./windows/SelectionWindow";
import { TrayMenuWindow } from "./windows/TrayMenuWindow";
import { SplashWindow } from "./windows/SplashWindow";
import { ScrollFrameWindow } from "./windows/ScrollFrameWindow";
import { ScrollBarWindow } from "./windows/ScrollBarWindow";
import { ScrollPreviewWindow } from "./windows/ScrollPreviewWindow";
import "./styles.css";

const params = new URLSearchParams(window.location.search);
const winType = params.get("window") ?? "main";
const imageId = params.get("imageId") ?? "";

function Root() {
  if (winType === "overlay") return <OverlayWindow />;
  if (winType === "pin") return <PinWindow imageId={imageId} />;
  if (winType === "translated") return <TranslatedWindow imageId={imageId} />;
  if (winType === "toast") return <ToastWindow />;
  if (winType === "selection") return <SelectionWindow />;
  if (winType === "tray") return <TrayMenuWindow />;
  if (winType === "splash") return <SplashWindow />;
  if (winType === "scroll-frame") return <ScrollFrameWindow />;
  if (winType === "scroll-bar") return <ScrollBarWindow />;
  if (winType === "scroll-preview") return <ScrollPreviewWindow />;
  return <MainWindow />;
}

// Suppress native WebView2 browser context menu ("更多工具", "检查", etc.) except on editable inputs
window.addEventListener("contextmenu", (e) => {
  const target = e.target as HTMLElement | null;
  if (target && (target.tagName === "INPUT" || target.tagName === "TEXTAREA" || target.isContentEditable)) {
    return;
  }
  e.preventDefault();
});

ReactDOM.createRoot(document.getElementById("root")!).render(
  <React.StrictMode>
    <Root />
  </React.StrictMode>
);
