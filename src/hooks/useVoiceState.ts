import { useCallback, useEffect, useRef, useState } from 'react';
import { detectWakeWord, extractCommandFromWakeWord, normalizeWakeTranscript } from '../intent';

export type VoiceInputMode = 'push-to-talk' | 'wake-word';
export type VoiceStatus = 'IDLE' | 'LISTENING' | 'WAKE_DETECTED' | 'COMMAND' | 'THINKING' | 'SPEAKING' | 'ERROR' | 'OFFLINE';

export interface UseVoiceStateOptions {
  onCommand: (command: string) => void;
  onAudioElement?: (audio: HTMLAudioElement) => void;
}

const voiceEnabledKey = 'ajax_voice_enabled';
const autoSpeakKey = 'ajax_auto_speak';
const voiceInputModeKey = 'ajax_voice_input_mode';
const preferredVoiceKey = 'ajax_preferred_voice';

type SpeechRecognitionCtor = new () => SpeechRecognition;

function readStorageBool(key: string, fallback: boolean) {
  if (typeof window === 'undefined') return fallback;
  const val = window.localStorage.getItem(key);
  return val === null ? fallback : val === 'true';
}

function readStorageStr<T extends string>(key: string, fallback: T): T {
  if (typeof window === 'undefined') return fallback;
  return (window.localStorage.getItem(key) as T) || fallback;
}

export function useVoiceState({ onCommand, onAudioElement }: UseVoiceStateOptions) {
  const [status, setStatus] = useState<VoiceStatus>('IDLE');
  const [voiceInputMode, setVoiceInputMode] = useState<VoiceInputMode>(() =>
    readStorageStr(voiceInputModeKey, 'push-to-talk')
  );
  const [voiceEnabled, setVoiceEnabled] = useState(() => readStorageBool(voiceEnabledKey, true));
  const [autoSpeak, setAutoSpeak] = useState(() => readStorageBool(autoSpeakKey, true));
  const [isMuted, setIsMuted] = useState(false);
  const [voiceError, setVoiceError] = useState<string>('');
  const [voiceSupported, setVoiceSupported] = useState(false);
  const [availableVoices, setAvailableVoices] = useState<SpeechSynthesisVoice[]>([]);
  const [preferredVoiceName, setPreferredVoiceName] = useState<string>(() => readStorageStr(preferredVoiceKey, ''));
  const [lastSpokenText, setLastSpokenText] = useState('');

  const onCommandRef = useRef(onCommand);
  onCommandRef.current = onCommand;

  const onAudioElementRef = useRef(onAudioElement);
  onAudioElementRef.current = onAudioElement;

  const recognitionRef = useRef<SpeechRecognition | null>(null);
  const recognitionCtorRef = useRef<SpeechRecognitionCtor | null>(null);
  const recognitionActiveRef = useRef(false);
  const recognitionStartingRef = useRef(false);
  const recognitionGenerationRef = useRef(0);
  const processedGenerationRef = useRef(0);
  const recoveryAttemptsRef = useRef(0);
  const recoveryWindowStartRef = useRef(0);
  const shouldListenRef = useRef(false);
  const wakePausedRef = useRef(false);
  const intentionalStopRef = useRef(false);
  const restartTimerRef = useRef<number | null>(null);
  const startRecognitionRef = useRef<() => void>(() => undefined);
  const currentModeRef = useRef<VoiceInputMode>(voiceInputMode);
  const selectedModeRef = useRef<VoiceInputMode>(voiceInputMode);

  const isMutedRef = useRef(isMuted);
  isMutedRef.current = isMuted;

  const autoSpeakRef = useRef(autoSpeak);
  autoSpeakRef.current = autoSpeak;

  const voiceEnabledRef = useRef(voiceEnabled);
  voiceEnabledRef.current = voiceEnabled;

  const preferredVoiceNameRef = useRef(preferredVoiceName);
  preferredVoiceNameRef.current = preferredVoiceName;

  const selectVoiceInputMode = useCallback((mode: VoiceInputMode) => {
    selectedModeRef.current = mode;
    currentModeRef.current = mode;
    setVoiceInputMode(mode);
  }, []);

  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const activeSpeechCancelRef = useRef<(() => void) | null>(null);
  const speechGenerationRef = useRef(0);
  const speechQueueRef = useRef<Promise<void>>(Promise.resolve());
  const activeSpeechAbortRef = useRef<AbortController | null>(null);
  const speakRef = useRef<(text: string, force?: boolean) => Promise<void>>(() => Promise.resolve());

  // Persist settings
  useEffect(() => {
    if (typeof window !== 'undefined') {
      window.localStorage.setItem(voiceEnabledKey, String(voiceEnabled));
      window.localStorage.setItem(autoSpeakKey, String(autoSpeak));
      window.localStorage.setItem(voiceInputModeKey, voiceInputMode);
      window.localStorage.setItem(preferredVoiceKey, preferredVoiceName);
    }
  }, [voiceEnabled, autoSpeak, voiceInputMode, preferredVoiceName]);

  // Sync available speech synthesis voices
  useEffect(() => {
    const syncVoices = () => {
      if ('speechSynthesis' in window) {
        const voices = window.speechSynthesis.getVoices();
        setAvailableVoices(voices);

        if (!preferredVoiceNameRef.current && voices.length > 0) {
          const britishVoice =
            voices.find(
              (v) =>
                (v.lang.startsWith('en-GB') ||
                  v.name.toLowerCase().includes('united kingdom') ||
                  v.name.toLowerCase().includes('uk')) &&
                (v.name.toLowerCase().includes('male') ||
                  v.name.toLowerCase().includes('george') ||
                  v.name.toLowerCase().includes('ryan') ||
                  v.name.toLowerCase().includes('arthur') ||
                  v.name.toLowerCase().includes('oliver'))
            ) ||
            voices.find((v) => v.lang.startsWith('en-GB')) ||
            voices.find((v) => v.lang.startsWith('en'));

          if (britishVoice) {
            setPreferredVoiceName(britishVoice.name);
          }
        }
      }
    };

    if ('speechSynthesis' in window) {
      syncVoices();
      window.speechSynthesis.onvoiceschanged = syncVoices;
    }

    return () => {
      if ('speechSynthesis' in window) {
        window.speechSynthesis.onvoiceschanged = null;
      }
    };
  }, []);

  // Keep recognition construction centralized so every session has fresh callbacks.
  useEffect(() => {
    const speechCtor = (window as typeof window & {
      SpeechRecognition?: SpeechRecognitionCtor;
      webkitSpeechRecognition?: SpeechRecognitionCtor;
    }).SpeechRecognition ?? (window as typeof window & { webkitSpeechRecognition?: SpeechRecognitionCtor }).webkitSpeechRecognition;

    if (speechCtor) {
      setVoiceSupported(true);
      recognitionCtorRef.current = speechCtor;
    } else {
      setVoiceSupported(false);
    }
    return () => {
      shouldListenRef.current = false;
      recognitionStartingRef.current = false;
      recognitionGenerationRef.current += 1;
      if (restartTimerRef.current !== null) window.clearTimeout(restartTimerRef.current);
      recognitionRef.current?.abort();
      recognitionRef.current = null;
    };
  }, []);

  const stopSpeaking = useCallback(() => {
    speechGenerationRef.current += 1;
    activeSpeechAbortRef.current?.abort();
    activeSpeechAbortRef.current = null;
    activeSpeechCancelRef.current?.();
    activeSpeechCancelRef.current = null;

    if (activeAudioRef.current) {
      activeAudioRef.current.pause();
      activeAudioRef.current.currentTime = 0;
      activeAudioRef.current = null;
    }

    if (activeBlobUrlRef.current) {
      URL.revokeObjectURL(activeBlobUrlRef.current);
      activeBlobUrlRef.current = null;
    }

    if ('speechSynthesis' in window) {
      window.speechSynthesis.cancel();
    }

    setStatus('IDLE');
    if (shouldListenRef.current && currentModeRef.current === 'wake-word') {
      wakePausedRef.current = false;
      startRecognitionRef.current();
    }
  }, []);

  const interrupt = useCallback(() => {
    shouldListenRef.current = false;
    wakePausedRef.current = false;
    intentionalStopRef.current = true;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.abort();
      } catch {
        setVoiceError('Voice recognition could not be stopped cleanly.');
      }
    }
    stopSpeaking();
  }, [stopSpeaking]);

  useEffect(() => () => {
    speechGenerationRef.current += 1;
    activeSpeechAbortRef.current?.abort();
    activeSpeechCancelRef.current?.();
    activeAudioRef.current?.pause();
    if (activeBlobUrlRef.current) URL.revokeObjectURL(activeBlobUrlRef.current);
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }, []);

  const startRecognition = useCallback(() => {
    const SpeechRecognition = recognitionCtorRef.current;
    if (!shouldListenRef.current || wakePausedRef.current || !SpeechRecognition || recognitionActiveRef.current || recognitionStartingRef.current) return;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }

    let recognition: SpeechRecognition;
    try {
      recognition = new SpeechRecognition();
      const generation = ++recognitionGenerationRef.current;
      recognitionRef.current = recognition;
      recognition.lang = 'en-GB';
      recognition.continuous = false;
      recognition.interimResults = false;
      recognitionStartingRef.current = true;
      intentionalStopRef.current = false;
      processedGenerationRef.current = 0;

      const isCurrentSession = () => recognitionRef.current === recognition &&
        recognitionGenerationRef.current === generation;
      const stopCurrentRecognition = () => {
        try {
          recognition.stop();
        } catch {
          try {
            recognition.abort();
          } catch {
            setVoiceError('Voice recognition could not be stopped cleanly.');
          }
        }
      };

      recognition.onstart = () => {
        if (!isCurrentSession()) return;
        recognitionStartingRef.current = false;
        recognitionActiveRef.current = true;
        if (!shouldListenRef.current || wakePausedRef.current) {
          intentionalStopRef.current = true;
          try {
            recognition.abort();
          } catch {
            setVoiceError('Voice recognition could not be stopped cleanly.');
            setStatus('ERROR');
          }
          return;
        }
        setStatus('LISTENING');
        setVoiceError('');
      };

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        if (!isCurrentSession() || !shouldListenRef.current || processedGenerationRef.current === generation) return;
        const results = Array.from(event.results || []);
        const last = results[results.length - 1];
        if (!last || last.isFinal === false) return;
        const transcript = Array.from(last).map((item) => item.transcript).join(' ').trim();
        if (!transcript) return;

        const mode = currentModeRef.current;
        if (mode === 'push-to-talk') {
          processedGenerationRef.current = generation;
          shouldListenRef.current = false;
          intentionalStopRef.current = true;
          stopCurrentRecognition();
          currentModeRef.current = selectedModeRef.current;
          setStatus('THINKING');
          onCommandRef.current(transcript);
          return;
        }

        if (!detectWakeWord(normalizeWakeTranscript(transcript))) return;
        processedGenerationRef.current = generation;
        wakePausedRef.current = true;
        intentionalStopRef.current = true;
        setStatus('WAKE_DETECTED');
        stopCurrentRecognition();

        const command = extractCommandFromWakeWord(transcript);
        if (!command) {
          if (autoSpeakRef.current && !isMutedRef.current) {
            void speakRef.current('Yes?', true).catch(() => undefined);
          } else {
            wakePausedRef.current = false;
            intentionalStopRef.current = false;
          }
          return;
        }

        recoveryAttemptsRef.current = 0;
        setStatus('COMMAND');
        onCommandRef.current(command);
      };

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (!isCurrentSession()) return;
        const error = event.error || 'unavailable';
        if (error === 'not-allowed' || error === 'service-not-allowed') {
          shouldListenRef.current = false;
          wakePausedRef.current = false;
          intentionalStopRef.current = true;
          setVoiceError('Microphone permission was denied. Allow microphone access in browser settings, then try again.');
          setStatus('ERROR');
          return;
        }
        if (error === 'no-speech' || error === 'aborted') return;
        if (error === 'audio-capture') {
          shouldListenRef.current = false;
          setVoiceError('No microphone was found. Connect a microphone and try again.');
        } else {
          setVoiceError(`Voice input failed: ${error}.`);
        }
        setStatus('ERROR');
      };

      recognition.onend = () => {
        if (!isCurrentSession()) return;
        recognitionActiveRef.current = false;
        recognitionStartingRef.current = false;
        recognitionRef.current = null;
        if (shouldListenRef.current && !wakePausedRef.current) {
          if (currentModeRef.current === 'wake-word' && !intentionalStopRef.current &&
            processedGenerationRef.current !== generation) {
            const now = Date.now();
            if (now - recoveryWindowStartRef.current > 60000) {
              recoveryWindowStartRef.current = now;
              recoveryAttemptsRef.current = 0;
            }
            recoveryAttemptsRef.current += 1;
            if (recoveryAttemptsRef.current > 5) {
              shouldListenRef.current = false;
              setVoiceError('Listening stopped after repeated recognition interruptions. Tap the microphone to resume.');
              setStatus('ERROR');
              return;
            }
          }
          restartTimerRef.current = window.setTimeout(() => startRecognitionRef.current(), 250);
        } else if (!shouldListenRef.current) {
          setStatus((prev) => (prev === 'LISTENING' ? 'IDLE' : prev));
        }
      };

      recognition.start();
    } catch (error) {
      recognitionStartingRef.current = false;
      recognitionActiveRef.current = false;
      recognitionRef.current = null;
      const message = error instanceof Error ? error.message : 'unavailable';
      setStatus('ERROR');
      setVoiceError(`Unable to start voice recognition: ${message}.`);
    }
  }, []);

  startRecognitionRef.current = startRecognition;

  const startListening = useCallback((modeOverride?: VoiceInputMode) => {
    if (status === 'THINKING' || status === 'SPEAKING' || status === 'COMMAND' || status === 'WAKE_DETECTED') return;
    if (!voiceEnabledRef.current) {
      setVoiceError('Voice input is disabled in Settings.');
      setStatus('ERROR');
      return;
    }

    if (!recognitionCtorRef.current) {
      setVoiceError("Voice input isn't supported in this browser. You can still type to PRIJ.");
      setStatus('ERROR');
      return;
    }

    currentModeRef.current = modeOverride || selectedModeRef.current;

    shouldListenRef.current = true;
    intentionalStopRef.current = false;
    recoveryAttemptsRef.current = 0;
    recoveryWindowStartRef.current = Date.now();
    setVoiceError('');
    startRecognition();
  }, [startRecognition, status]);

  const stopListening = useCallback(() => {
    shouldListenRef.current = false;
    wakePausedRef.current = false;
    intentionalStopRef.current = true;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    if (recognitionRef.current) {
      try {
        recognitionRef.current.stop();
      } catch {
        try {
          recognitionRef.current.abort();
        } catch {
          setVoiceError('Voice recognition could not be stopped cleanly.');
        }
      }
    }
    setStatus('IDLE');
  }, []);

  useEffect(() => {
    if (!voiceEnabled) {
      stopListening();
      stopSpeaking();
    }
  }, [voiceEnabled, stopListening, stopSpeaking]);

  const speakFallback = useCallback((cleanText: string, generation: number): Promise<void> => {
    if (!('speechSynthesis' in window)) {
      return Promise.reject(new Error('Speech playback is not supported in this browser.'));
    }

    return new Promise((resolve, reject) => {
      const utterance = new SpeechSynthesisUtterance(cleanText);
      const voices = window.speechSynthesis.getVoices();
      const preferred = preferredVoiceNameRef.current
        ? voices.find((v) => v.name === preferredVoiceNameRef.current || v.voiceURI === preferredVoiceNameRef.current)
        : voices.find((v) => v.lang.startsWith('en-GB')) || voices.find((v) => v.lang.startsWith('en'));

      if (preferred) utterance.voice = preferred;
      utterance.rate = 1.0;
      utterance.pitch = 0.94;
      utterance.volume = 1.0;

      let settled = false;
      const finish = (error?: Error) => {
        if (settled) return;
        settled = true;
        activeSpeechCancelRef.current = null;
        if (generation === speechGenerationRef.current) {
          setStatus(error ? 'ERROR' : 'IDLE');
        }
        if (error) reject(error);
        else resolve();
      };

      activeSpeechCancelRef.current = () => {
        window.speechSynthesis.cancel();
        finish();
      };
      utterance.onstart = () => {
        if (generation === speechGenerationRef.current) setStatus('SPEAKING');
      };
      utterance.onend = () => finish();
      utterance.onerror = () => {
        if (generation === speechGenerationRef.current) finish(new Error('Browser speech playback failed.'));
        else finish();
      };

      window.speechSynthesis.speak(utterance);
    });
  }, []);

  const resumeWakeListening = useCallback(() => {
    if (shouldListenRef.current && voiceEnabledRef.current && wakePausedRef.current && currentModeRef.current === 'wake-word') {
      wakePausedRef.current = false;
      startRecognition();
    }
  }, [startRecognition]);

  const speak = useCallback((text: string, force = false): Promise<void> => {
    if (!text || (!force && (isMutedRef.current || !voiceEnabledRef.current))) return Promise.resolve();

    const cleanText = String(text)
      .replace(/<[^>]*>/g, ' ')
      .replace(/[`*_#>[\]()]/g, ' ')
      .replace(/\s+/g, ' ')
      .trim();
    if (!cleanText) return Promise.resolve();

    const generation = speechGenerationRef.current;
    const task = speechQueueRef.current.catch(() => undefined).then(async () => {
      if (generation !== speechGenerationRef.current) return;

      setLastSpokenText(cleanText);
      setStatus('SPEAKING');
      if (recognitionActiveRef.current || recognitionStartingRef.current) {
        if (currentModeRef.current === 'wake-word' && shouldListenRef.current) {
          wakePausedRef.current = true;
        } else {
          shouldListenRef.current = false;
        }
        intentionalStopRef.current = true;
        try {
          recognitionRef.current?.stop();
        } catch {
          try {
            recognitionRef.current?.abort();
          } catch {
            setVoiceError('Voice recognition could not be stopped cleanly.');
          }
        }
      }

      const controller = new AbortController();
      const timeoutId = window.setTimeout(() => controller.abort(), 15000);
      activeSpeechAbortRef.current = controller;
      try {
        const response = await fetch('/api/tts', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: cleanText.slice(0, 1000) }),
          signal: controller.signal,
        });
        if (generation !== speechGenerationRef.current) return;

        if (response.ok && response.headers.get('content-type')?.includes('audio')) {
          const blob = await response.blob();
          if (generation !== speechGenerationRef.current) return;
          const blobUrl = URL.createObjectURL(blob);
          const audio = new Audio(blobUrl);
          activeBlobUrlRef.current = blobUrl;
          activeAudioRef.current = audio;
          onAudioElementRef.current?.(audio);

          const played = await new Promise<boolean>((resolve) => {
            let settled = false;
            const cleanup = () => {
              if (settled) return;
              settled = true;
              audio.onended = null;
              audio.onerror = null;
              if (activeAudioRef.current === audio) activeAudioRef.current = null;
              if (activeBlobUrlRef.current === blobUrl) {
                URL.revokeObjectURL(blobUrl);
                activeBlobUrlRef.current = null;
              }
              activeSpeechCancelRef.current = null;
            };
            const finish = (success: boolean) => {
              cleanup();
              resolve(success);
            };

            activeSpeechCancelRef.current = () => {
              audio.pause();
              audio.currentTime = 0;
              finish(false);
            };
            audio.onended = () => finish(true);
            audio.onerror = () => {
              audio.pause();
              finish(false);
            };
            audio.play().catch(() => {
              audio.pause();
              finish(false);
            });
          });

          if (!played && generation === speechGenerationRef.current) {
            await speakFallback(cleanText, generation);
          }
        } else {
          await speakFallback(cleanText, generation);
        }
      } catch {
        if (generation !== speechGenerationRef.current) return;
        await speakFallback(cleanText, generation);
      } finally {
        window.clearTimeout(timeoutId);
        if (activeSpeechAbortRef.current === controller) activeSpeechAbortRef.current = null;
        if (generation === speechGenerationRef.current) {
          activeSpeechCancelRef.current = null;
          setStatus('IDLE');
          resumeWakeListening();
        }
      }
    }).catch((error: unknown) => {
      if (generation === speechGenerationRef.current) {
        const message = error instanceof Error ? error.message : 'Speech playback failed.';
        setVoiceError(message);
        setStatus('ERROR');
        resumeWakeListening();
      }
    });

    speechQueueRef.current = task.then(() => undefined, () => undefined);
    return task;
  }, [resumeWakeListening, speakFallback]);

  speakRef.current = speak;

  return {
    status,
    setStatus,
    voiceInputMode,
    setVoiceInputMode: selectVoiceInputMode,
    voiceEnabled,
    setVoiceEnabled,
    autoSpeak,
    setAutoSpeak,
    isMuted,
    setIsMuted,
    voiceError,
    setVoiceError,
    voiceSupported,
    availableVoices,
    preferredVoiceName,
    setPreferredVoiceName,
    lastSpokenText,
    isListening: status === 'LISTENING',
    isThinking: status === 'THINKING',
    isSpeaking: status === 'SPEAKING',
    startListening,
    stopListening,
    stopSpeaking,
    interrupt,
    speak,
    resumeWakeListening,
  };
}
