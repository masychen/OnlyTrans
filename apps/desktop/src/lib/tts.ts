/**
 * Lightweight cross-platform TTS helper using native OS voices via Web Speech API
 * (Windows OneCore / SAPI voices in WebView2, macOS AVSpeechSynthesizer in WKWebView).
 */

export function detectSpeechLang(text: string): string {
  const sample = text.trim();
  if (!sample) return "en-US";
  if (/[\u3040-\u30ff]/.test(sample)) return "ja-JP";
  if (/[\uac00-\ud7af]/.test(sample)) return "ko-KR";
  let cjk = 0;
  let latin = 0;
  for (const ch of sample) {
    const code = ch.charCodeAt(0);
    if (code >= 0x4e00 && code <= 0x9fff) cjk++;
    else if ((code >= 65 && code <= 90) || (code >= 97 && code <= 122)) latin++;
  }
  return cjk >= latin && cjk > 0 ? "zh-CN" : "en-US";
}

function pickBestVoice(lang: string): SpeechSynthesisVoice | null {
  if (typeof window === "undefined" || !("speechSynthesis" in window)) return null;
  const voices = window.speechSynthesis.getVoices();
  if (!voices.length) return null;
  const prefix = lang.split("-")[0].toLowerCase();
  const exact = voices.filter((v) => v.lang.toLowerCase().startsWith(lang.toLowerCase()));
  const loose = voices.filter((v) => v.lang.toLowerCase().startsWith(prefix));
  const pool = exact.length > 0 ? exact : loose;
  if (!pool.length) return null;
  // Prefer natural/online/neural system voices when available
  return (
    pool.find((v) => /natural|neural|xiaoxiao|aria|samantha|ting-?ting/i.test(v.name)) ??
    pool[0]
  );
}

export function stopSpeaking(): void {
  if (typeof window !== "undefined" && "speechSynthesis" in window) {
    window.speechSynthesis.cancel();
  }
}

export function speakText(
  text: string,
  onEnd?: () => void
): boolean {
  const clean = text.trim();
  if (!clean || typeof window === "undefined" || !("speechSynthesis" in window)) {
    onEnd?.();
    return false;
  }
  window.speechSynthesis.cancel();
  const utt = new SpeechSynthesisUtterance(clean);
  const lang = detectSpeechLang(clean);
  utt.lang = lang;
  utt.rate = 1.0;
  const voice = pickBestVoice(lang);
  if (voice) {
    utt.voice = voice;
  }
  utt.onend = () => onEnd?.();
  utt.onerror = () => onEnd?.();
  window.speechSynthesis.speak(utt);
  return true;
}
