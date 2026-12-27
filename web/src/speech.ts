import { useRef, useState } from 'react';

const Recognition = (window as any).SpeechRecognition ?? (window as any).webkitSpeechRecognition;

/** Browser speech recognition (Chrome, Edge, Safari). en-IN also copes well with Hinglish. */
export function useSpeech(onHeard: (text: string) => void) {
  const [listening, setListening] = useState(false);
  const rec = useRef<any>(null);
  const toggle = () => {
    if (listening) { rec.current?.stop(); return; }
    speechSynthesis?.cancel();
    const r = new Recognition();
    r.lang = 'en-IN';
    r.onresult = (e: any) => onHeard(e.results[0][0].transcript);
    r.onend = () => setListening(false);
    r.onerror = () => setListening(false);
    rec.current = r;
    setListening(true);
    r.start();
  };
  return { supported: Boolean(Recognition), listening, toggle };
}
/** Genie answers out loud only when the user spoke. */
export function speak(text: string): void {
  if (!('speechSynthesis' in window) || !text) return;
  const u = new SpeechSynthesisUtterance(text.replace(/₹\s*(\d+)/g, '$1 rupees'));
  u.lang = 'en-IN';
  speechSynthesis.speak(u);
}
