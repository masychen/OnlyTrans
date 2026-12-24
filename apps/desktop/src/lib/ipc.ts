import { invoke } from "@tauri-apps/api/core";

export interface MonitorInfo {
  id: number;
  name: string;
  x: number;
  y: number;
  width: number;
  height: number;
  scale_factor: number;
  is_primary: boolean;
}

export interface WindowInfo {
  id: number;
  title: string;
  app_name: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureSessionPayload {
  frame_id: string;
  mode: string;
  monitor: MonitorInfo;
  windows: WindowInfo[];
  image_width: number;
  image_height: number;
}

export interface BBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OverlayTranslatedBlock {
  id: string;
  bbox: BBox;
  src: string;
  dst: string;
  bg_rgba: [number, number, number, number];
  fg_rgba: [number, number, number, number];
  is_complex_bg: boolean;
}

export interface CommitResponse {
  image_id: string;
  action: string;
  ocr_text: string | null;
  qr_codes: string[];
  translated_blocks: OverlayTranslatedBlock[];
  note: string | null;
}

export interface AppSettings {
  target_lang: string;
  double_copy_translate: boolean;
  openai_base_url: string;
  openai_model: string;
  hotkey_capture: string;
  hotkey_image_translate: string;
  hotkey_selection_translate: string;
  hotkey_silent_ocr: string;
}

const IS_WINDOWS =
  typeof navigator !== "undefined" && /Windows/i.test(navigator.userAgent);

export function captureFrameUrl(frameId: string): string {
  // Tauri v2 custom URI scheme:
  // - Windows (WebView2): http://<scheme>.localhost/<path>
  // - macOS / Linux:      <scheme>://localhost/<path>
  return IS_WINDOWS
    ? `http://capture.localhost/frame/${frameId}`
    : `capture://localhost/frame/${frameId}`;
}

export const ipc = {
  captureStart: (mode?: "area" | "image_translate" | "ocr") =>
    invoke<CaptureSessionPayload>("capture_start", { mode }),
  captureCancel: () => invoke<void>("capture_cancel"),
  captureCommit: (
    frameId: string,
    rect: { x: number; y: number; width: number; height: number },
    action: "copy" | "pin" | "ocr" | "translate" | "image_translate",
    annotatedPngBase64?: string
  ) =>
    invoke<CommitResponse>("capture_commit", {
      req: {
        frame_id: frameId,
        rect,
        action,
        annotated_png_base64: annotatedPngBase64 ?? null,
      },
    }),
  selectionRead: () => invoke<string>("selection_read"),
  translateText: (text: string, sourceLang: string, targetLang: string) =>
    invoke<string>("translate_text", {
      text,
      sourceLang,
      targetLang,
    }),
  getSettings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    invoke<string[]>("save_settings", { settings }),
  setApiKey: (providerId: string, apiKey: string) =>
    invoke<void>("set_api_key", { providerId, apiKey }),
  hasApiKey: (providerId: string) =>
    invoke<boolean>("has_api_key", { providerId }),
};
