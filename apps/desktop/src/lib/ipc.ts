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

export interface LiveTextBlock {
  text: string;
  bbox: BBox;
}

export interface LiveTextResult {
  img_width: number;
  img_height: number;
  blocks: LiveTextBlock[];
}

export interface CaptureSessionPayload {
  frame_id: string;
  mode: string;
  monitor: MonitorInfo;
  windows: WindowInfo[];
  image_width: number;
  image_height: number;
  is_cursor_monitor?: boolean;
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

export interface TranslatedImageState {
  image_id: string;
  status: "loading" | "ready" | "error";
  ocr_text: string;
  translated_blocks: OverlayTranslatedBlock[];
  font_size: number;
  note: string | null;
}

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface UpdateCheckResult {
  current_version: string;
  latest_version: string;
  has_update: boolean;
  release_notes: string;
  release_url: string;
  download_url: string | null;
  asset_name: string | null;
}

export interface AppSettings {
  target_lang: string;
  engine_mode: string;
  onboarding_done: boolean;
  auto_start?: boolean;
  last_install_path?: string;
  last_save_dir?: string;
  overlay_font_size: number;
  double_copy_translate: boolean;
  openai_base_url: string;
  openai_model: string;
  hotkey_capture: string;
  hotkey_pin: string;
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
  captureStart: (mode?: "area" | "pin" | "image_translate" | "ocr" | "selection_ocr") =>
    invoke<CaptureSessionPayload>("capture_start", { mode }),
  captureCancel: () => invoke<void>("capture_cancel"),
  getCaptureSession: (frameId: string) =>
    invoke<CaptureSessionPayload | null>("get_capture_session", { frameId }),
  captureCommit: (
    frameId: string,
    rect: { x: number; y: number; width: number; height: number },
    action: "copy" | "save" | "pin" | "ocr" | "translate" | "image_translate" | "selection_ocr",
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
  aiChat: (messages: ChatMessage[]) => invoke<string>("ai_chat", { messages }),
  getSettings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings) =>
    invoke<string[]>("save_settings", { settings }),
  pauseHotkeys: () => invoke<void>("pause_hotkeys"),
  resumeHotkeys: () => invoke<string[]>("resume_hotkeys"),
  setApiKey: (providerId: string, apiKey: string) =>
    invoke<void>("set_api_key", { providerId, apiKey }),
  hasApiKey: (providerId: string) =>
    invoke<boolean>("has_api_key", { providerId }),
  copyPngBase64: (pngBase64: string) =>
    invoke<void>("copy_png_base64", { pngBase64 }),
  pinPngBase64: (pngBase64: string) =>
    invoke<string>("pin_png_base64", { pngBase64 }),
  savePngBase64: (pngBase64: string) =>
    invoke<string | null>("save_png_base64", { pngBase64 }),
  savePngWithDialog: (pngBase64: string, defaultName: string, closeOverlay: boolean) =>
    invoke<string | null>("save_png_with_dialog", {
      pngBase64,
      defaultName,
      closeOverlay,
    }),
  scrollCaptureStart: (
    frameId: string,
    rect: { x: number; y: number; width: number; height: number },
    direction: "vertical" | "horizontal"
  ) => invoke<void>("scroll_capture_start", { frameId, rect, direction }),
  scrollCaptureSetDirection: (direction: "vertical" | "horizontal") =>
    invoke<void>("scroll_capture_set_direction", { direction }),
  scrollCaptureToggleAuto: (enabled: boolean) =>
    invoke<void>("scroll_capture_toggle_auto", { enabled }),
  scrollCaptureFinish: (action: "copy" | "pin" | "save") =>
    invoke<void>("scroll_capture_finish", { action }),
  scrollCaptureCancel: () => invoke<void>("scroll_capture_cancel"),
  ocrCachedImage: (imageId: string) =>
    invoke<LiveTextResult>("ocr_cached_image", { imageId }),
  ocrFrameRect: (
    frameId: string,
    rect: { x: number; y: number; width: number; height: number }
  ) => invoke<LiveTextResult>("ocr_frame_rect", { frameId, rect }),
  openSelectionWithText: (text: string) =>
    invoke<void>("open_selection_with_text", { text }),
  testTranslationConnection: (
    baseUrl: string,
    model: string,
    targetLang: string,
    apiKeyOverride?: string
  ) =>
    invoke<string>("test_translation_connection", {
      baseUrl,
      model,
      targetLang,
      apiKeyOverride: apiKeyOverride?.trim() || null,
    }),
  getTranslatedResult: (imageId: string) =>
    invoke<TranslatedImageState | null>("get_translated_result", { imageId }),
  completeOnboarding: () => invoke<void>("complete_onboarding"),
  openMainView: (view: string) => invoke<void>("open_main_view", { view }),
  triggerSelectionTranslate: () => invoke<void>("trigger_selection_translate_cmd"),
  quitApp: () => invoke<void>("quit_app"),
  getAppVersion: () => invoke<string>("get_app_version"),
  checkForUpdates: () => invoke<UpdateCheckResult>("check_for_updates"),
  downloadAndInstallUpdate: (downloadUrl: string, assetName: string) =>
    invoke<void>("download_and_install_update", { downloadUrl, assetName }),
  openExternalUrl: (url: string) => invoke<void>("open_external_url", { url }),
  copyCachedImage: (imageId: string) =>
    invoke<void>("copy_cached_image", { imageId }),
  saveCachedImage: (imageId: string) =>
    invoke<string>("save_cached_image", { imageId }),
};
