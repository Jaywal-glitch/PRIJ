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
  const commandCaptureRef = useRef(false);
  const commandFinalizedRef = useRef(false);
  const commandHasSpeechRef = useRef(false);
  const commandSegmentsRef = useRef<Map<number, string>>(new Map());
  const interimSegmentsRef = useRef<Map<number, string>>(new Map());
  const lastActivityTextRef = useRef('');
  const commandSilenceTimerRef = useRef<number | null>(null);
  const commandNoSpeechTimerRef = useRef<number | null>(null);
  const commandMaxDurationTimerRef = useRef<number | null>(null);
  const restartTimerRef = useRef<number | null>(null);
  const startRecognitionRef = useRef<() => void>(() => undefined);
  const startCommandCaptureRef = useRef<() => void>(() => undefined);
  const stopRecognitionRef = useRef<(abort?: boolean) => void>(() => undefined);
  const recognitionEndPromiseRef = useRef<Promise<void> | null>(null);
  const resolveRecognitionEndRef = useRef<(() => void) | null>(null);
  const currentModeRef = useRef<VoiceInputMode>(voiceInputMode);
  const selectedModeRef = useRef<VoiceInputMode>(voiceInputMode);
  const speakingRef = useRef(false);
  const awaitingCommandRef = useRef(false);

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
    setVoiceInputMode(mode);
  }, []);

  const activeAudioRef = useRef<HTMLAudioElement | null>(null);
  const activeBlobUrlRef = useRef<string | null>(null);
  const activeSpeechCancelRef = useRef<(() => void) | null>(null);
  const speechGenerationRef = useRef(0);
  const speechQueueRef = useRef<Promise<void>>(Promise.resolve());
  const pendingSpeechCountRef = useRef(0);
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
      stopRecognitionRef.current(true);
      recognitionRef.current = null;
    };
  }, []);

  const clearCommandTimers = useCallback(() => {
    if (commandSilenceTimerRef.current !== null) window.clearTimeout(commandSilenceTimerRef.current);
    if (commandNoSpeechTimerRef.current !== null) window.clearTimeout(commandNoSpeechTimerRef.current);
    if (commandMaxDurationTimerRef.current !== null) window.clearTimeout(commandMaxDurationTimerRef.current);
    commandSilenceTimerRef.current = null;
    commandNoSpeechTimerRef.current = null;
    commandMaxDurationTimerRef.current = null;
  }, []);

  const getCommandTranscript = useCallback(() => {
    return Array.from(commandSegmentsRef.current.entries())
      .sort(([left], [right]) => left - right)
      .map(([, transcript]) => transcript)
      .filter(Boolean)
      .join(' ')
      .trim();
  }, []);

  const finalizeCommand = useCallback((transcript: string) => {
    const command = transcript.trim();
    if (!command || commandFinalizedRef.current) return;

    commandFinalizedRef.current = true;
    commandCaptureRef.current = false;
    clearCommandTimers();
    if (currentModeRef.current === 'wake-word') {
      shouldListenRef.current = true;
      wakePausedRef.current = true;
    } else {
      shouldListenRef.current = false;
      currentModeRef.current = selectedModeRef.current;
    }
    intentionalStopRef.current = true;
    setStatus('THINKING');
    onCommandRef.current(command);
  }, [clearCommandTimers]);

  const startCommandCapture = useCallback(() => {
    if (!shouldListenRef.current || !voiceEnabledRef.current || speakingRef.current) return;
    commandCaptureRef.current = true;
    commandFinalizedRef.current = false;
    commandHasSpeechRef.current = false;
    commandSegmentsRef.current.clear();
    interimSegmentsRef.current.clear();
    lastActivityTextRef.current = '';
    wakePausedRef.current = false;
    intentionalStopRef.current = false;
    clearCommandTimers();
    startRecognitionRef.current();
  }, [clearCommandTimers]);
  startCommandCaptureRef.current = startCommandCapture;

  const stopRecognition = useCallback((abort = false) => {
    const recognition = recognitionRef.current;
    if (!recognition) return;

    intentionalStopRef.current = true;
    try {
      if (abort) recognition.abort();
      else recognition.stop();
    } catch (error) {
      try {
        if (abort) recognition.stop();
        else recognition.abort();
      } catch (fallbackError) {
        const isInvalidState = (candidate: unknown) =>
          typeof candidate === 'object' && candidate !== null &&
          'name' in candidate && candidate.name === 'InvalidStateError';
        if (isInvalidState(error) && isInvalidState(fallbackError)) {
          recognition.onend?.();
        } else {
          setVoiceError('Voice recognition could not be stopped cleanly.');
        }
      }
    }
  }, []);
  stopRecognitionRef.current = stopRecognition;

  const stopSpeaking = useCallback(() => {
    speakingRef.current = false;
    awaitingCommandRef.current = false;
    pendingSpeechCountRef.current = 0;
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
    if (currentModeRef.current === 'wake-word' && selectedModeRef.current !== 'wake-word') {
      shouldListenRef.current = false;
      wakePausedRef.current = false;
      currentModeRef.current = selectedModeRef.current;
    } else if (shouldListenRef.current && currentModeRef.current === 'wake-word') {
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
    clearCommandTimers();
    commandCaptureRef.current = false;
    awaitingCommandRef.current = false;
    stopRecognitionRef.current(true);
    stopSpeaking();
  }, [clearCommandTimers, stopSpeaking]);

  useEffect(() => () => {
    clearCommandTimers();
    speechGenerationRef.current += 1;
    activeSpeechAbortRef.current?.abort();
    activeSpeechCancelRef.current?.();
    activeAudioRef.current?.pause();
    if (activeBlobUrlRef.current) URL.revokeObjectURL(activeBlobUrlRef.current);
    if ('speechSynthesis' in window) window.speechSynthesis.cancel();
  }, [clearCommandTimers]);

  const startRecognition = useCallback(() => {
    const SpeechRecognition = recognitionCtorRef.current;
    if (!shouldListenRef.current || wakePausedRef.current || speakingRef.current || !SpeechRecognition ||
      recognitionActiveRef.current || recognitionStartingRef.current) return;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }

    let recognition: SpeechRecognition;
    try {
      recognition = new SpeechRecognition();
      const generation = ++recognitionGenerationRef.current;
      const isCommandCaptureSession = commandCaptureRef.current;
      recognitionRef.current = recognition;
      recognition.lang = 'en-GB';
      recognition.continuous = true;
      recognition.interimResults = true;
      recognitionStartingRef.current = true;
      intentionalStopRef.current = false;
      processedGenerationRef.current = 0;
      commandSegmentsRef.current.clear();
      interimSegmentsRef.current.clear();
      let resolveRecognitionEnded!: () => void;
      recognitionEndPromiseRef.current = new Promise<void>((resolve) => {
        resolveRecognitionEnded = resolve;
      });
      resolveRecognitionEndRef.current = resolveRecognitionEnded;

      const isCurrentSession = () => recognitionRef.current === recognition &&
        recognitionGenerationRef.current === generation;
      const startCommandTimers = () => {
        if (!commandCaptureRef.current) return;
        commandNoSpeechTimerRef.current = window.setTimeout(() => {
          if (!isCurrentSession() || commandHasSpeechRef.current) return;
          intentionalStopRef.current = true;
          stopRecognitionRef.current();
        }, 8000);
        commandMaxDurationTimerRef.current = window.setTimeout(() => {
          if (!isCurrentSession()) return;
          intentionalStopRef.current = true;
          stopRecognitionRef.current();
        }, 30000);
      };
      const resetSilenceTimer = () => {
        if (commandSilenceTimerRef.current !== null) window.clearTimeout(commandSilenceTimerRef.current);
        commandSilenceTimerRef.current = window.setTimeout(() => {
          if (!isCurrentSession() || !commandHasSpeechRef.current) return;
          intentionalStopRef.current = true;
          stopRecognitionRef.current();
        }, 2000);
      };

      recognition.onstart = () => {
        if (!isCurrentSession()) return;
        recognitionStartingRef.current = false;
        recognitionActiveRef.current = true;
        if (!shouldListenRef.current || wakePausedRef.current) {
          intentionalStopRef.current = true;
          stopRecognitionRef.current(true);
          return;
        }
        setStatus('LISTENING');
        setVoiceError('');
        startCommandTimers();
      };

      recognition.onresult = (event: SpeechRecognitionEvent) => {
        if (!isCurrentSession() || !shouldListenRef.current || processedGenerationRef.current === generation) return;
        const results = Array.from(event.results || []);
        interimSegmentsRef.current.clear();
        let receivedNewFinalResult = false;
        results.forEach((result, index) => {
          const transcript = result[0]?.transcript?.trim() || '';
          if (!transcript) return;
          if (result.isFinal !== false) {
            if (commandSegmentsRef.current.get(index) !== transcript) receivedNewFinalResult = true;
            commandSegmentsRef.current.set(index, transcript);
          } else {
            interimSegmentsRef.current.set(index, transcript);
          }
        });

        const transcript = getCommandTranscript();
        const activityText = [
          transcript,
          ...Array.from(interimSegmentsRef.current.values()),
        ].filter(Boolean).join(' ').trim();
        if (commandCaptureRef.current) {
          if (activityText && (activityText !== lastActivityTextRef.current || receivedNewFinalResult)) {
            lastActivityTextRef.current = activityText;
            commandHasSpeechRef.current = true;
            if (commandNoSpeechTimerRef.current !== null) {
              window.clearTimeout(commandNoSpeechTimerRef.current);
              commandNoSpeechTimerRef.current = null;
            }
            resetSilenceTimer();
          }
          return;
        }

        if (currentModeRef.current !== 'wake-word' || !transcript ||
          !detectWakeWord(normalizeWakeTranscript(transcript))) return;
        processedGenerationRef.current = generation;
        wakePausedRef.current = true;
        intentionalStopRef.current = true;
        setStatus('WAKE_DETECTED');
        const command = extractCommandFromWakeWord(transcript);
        if (command) {
          recoveryAttemptsRef.current = 0;
          stopRecognitionRef.current();
          finalizeCommand(command);
        } else {
          awaitingCommandRef.current = true;
          stopRecognitionRef.current();
          if (autoSpeakRef.current && !isMutedRef.current) {
            void speakRef.current('Yes?', true).catch(() => undefined);
          } else {
            const ended = recognitionEndPromiseRef.current;
            void ended?.then(() => {
              if (!awaitingCommandRef.current) return;
              awaitingCommandRef.current = false;
              startCommandCaptureRef.current();
            });
          }
        }
      };

      recognition.onerror = (event: SpeechRecognitionErrorEvent) => {
        if (!isCurrentSession()) return;
        const error = event.error || 'unavailable';
        if (error === 'not-allowed' || error === 'service-not-allowed') {
          shouldListenRef.current = false;
          wakePausedRef.current = false;
          commandCaptureRef.current = false;
          intentionalStopRef.current = true;
          clearCommandTimers();
          setVoiceError('Microphone permission was denied. Allow microphone access in browser settings, then try again.');
          setStatus('ERROR');
          return;
        }
        if (error === 'audio-capture') {
          shouldListenRef.current = false;
          wakePausedRef.current = false;
          commandCaptureRef.current = false;
          intentionalStopRef.current = true;
          clearCommandTimers();
          setVoiceError('No microphone was found. Connect a microphone and try again.');
          setStatus('ERROR');
          return;
        }
        if (error !== 'no-speech' && error !== 'aborted') {
          setVoiceError(`Voice input failed: ${error}.`);
          setStatus('ERROR');
        }
      };

      recognition.onend = () => {
        if (!isCurrentSession()) return;
        recognitionActiveRef.current = false;
        recognitionStartingRef.current = false;
        recognitionRef.current = null;
        clearCommandTimers();
        resolveRecognitionEndRef.current?.();
        resolveRecognitionEndRef.current = null;

        if (commandCaptureRef.current) {
          const command = getCommandTranscript();
          if (command) {
            finalizeCommand(command);
          } else {
            commandCaptureRef.current = false;
            if (currentModeRef.current === 'wake-word' && shouldListenRef.current && !speakingRef.current) {
              wakePausedRef.current = false;
            } else {
              shouldListenRef.current = false;
              setStatus((prev) => (prev === 'LISTENING' ? 'IDLE' : prev));
            }
          }
        }

        if (shouldListenRef.current && !wakePausedRef.current && !speakingRef.current) {
          if (!isCommandCaptureSession && currentModeRef.current === 'wake-word' && !intentionalStopRef.current &&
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
          if (restartTimerRef.current === null) {
            restartTimerRef.current = window.setTimeout(() => {
              restartTimerRef.current = null;
              startRecognitionRef.current();
            }, 250);
          }
        } else if (!shouldListenRef.current) {
          setStatus((prev) => (prev === 'LISTENING' ? 'IDLE' : prev));
        }
      };

      recognition.start();
    } catch (error) {
      clearCommandTimers();
      recognitionStartingRef.current = false;
      recognitionActiveRef.current = false;
      recognitionRef.current = null;
      resolveRecognitionEndRef.current?.();
      resolveRecognitionEndRef.current = null;
      const message = error instanceof Error ? error.message : 'unavailable';
      setStatus('ERROR');
      setVoiceError(`Unable to start voice recognition: ${message}.`);
    }
  }, [clearCommandTimers, finalizeCommand, getCommandTranscript]);

  startRecognitionRef.current = startRecognition;

  const startListening = useCallback((modeOverride?: VoiceInputMode) => {
    if (status === 'THINKING' || status === 'SPEAKING' || status === 'COMMAND' || status === 'WAKE_DETECTED') return;
    if (recognitionActiveRef.current || recognitionStartingRef.current) return;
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
    commandCaptureRef.current = currentModeRef.current === 'push-to-talk';
    commandFinalizedRef.current = false;
    commandHasSpeechRef.current = false;

    shouldListenRef.current = true;
    wakePausedRef.current = false;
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
    awaitingCommandRef.current = false;
    if (restartTimerRef.current !== null) {
      window.clearTimeout(restartTimerRef.current);
      restartTimerRef.current = null;
    }
    clearCommandTimers();
    stopRecognitionRef.current();
    setStatus('IDLE');
  }, [clearCommandTimers]);

  useEffect(() => {
    if (!voiceEnabled) {
      commandCaptureRef.current = false;
      awaitingCommandRef.current = false;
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
        if (error && generation === speechGenerationRef.current) setStatus('ERROR');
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
    if (currentModeRef.current === 'wake-word' && selectedModeRef.current !== 'wake-word') {
      shouldListenRef.current = false;
      wakePausedRef.current = false;
      currentModeRef.current = selectedModeRef.current;
      return;
    }
    if (!speakingRef.current && shouldListenRef.current && voiceEnabledRef.current &&
      wakePausedRef.current && currentModeRef.current === 'wake-word') {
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
    pendingSpeechCountRef.current += 1;
    const task = speechQueueRef.current.catch(() => undefined).then(async () => {
      if (generation !== speechGenerationRef.current) {
        return;
      }

      setLastSpokenText(cleanText);
      speakingRef.current = true;
      setStatus('SPEAKING');
      if (recognitionActiveRef.current || recognitionStartingRef.current) {
        if (currentModeRef.current === 'wake-word' && shouldListenRef.current) {
          wakePausedRef.current = true;
        } else {
          shouldListenRef.current = false;
        }
        intentionalStopRef.current = true;
        stopRecognitionRef.current(true);
        await recognitionEndPromiseRef.current;
      }

      if (generation !== speechGenerationRef.current) return;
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
          activeBlobUrlRef.current = blobUrl;
          const audio = new Audio(blobUrl);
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
            try {
              audio.play().catch(() => {
                audio.pause();
                finish(false);
              });
            } catch {
              audio.pause();
              finish(false);
            }
          });

          if (!played && generation === speechGenerationRef.current) {
            await speakFallback(cleanText, generation);
          }
        } else {
          await speakFallback(cleanText, generation);
        }
      } catch {
        if (generation !== speechGenerationRef.current) return;
        if (activeAudioRef.current) {
          activeAudioRef.current.pause();
          activeAudioRef.current = null;
        }
        if (activeBlobUrlRef.current) {
          URL.revokeObjectURL(activeBlobUrlRef.current);
          activeBlobUrlRef.current = null;
        }
        await speakFallback(cleanText, generation);
      } finally {
        window.clearTimeout(timeoutId);
        if (activeSpeechAbortRef.current === controller) activeSpeechAbortRef.current = null;
        if (generation === speechGenerationRef.current) {
          activeSpeechCancelRef.current = null;
          pendingSpeechCountRef.current = Math.max(0, pendingSpeechCountRef.current - 1);
          if (pendingSpeechCountRef.current === 0) {
            speakingRef.current = false;
            if (awaitingCommandRef.current) {
              awaitingCommandRef.current = false;
              startCommandCaptureRef.current();
            } else {
              setStatus('IDLE');
              resumeWakeListening();
            }
          }
        }
      }
    }).catch((error: unknown) => {
      if (generation === speechGenerationRef.current) {
        const message = error instanceof Error ? error.message : 'Speech playback failed.';
        setVoiceError(message);
        setStatus('ERROR');
        if (pendingSpeechCountRef.current === 0) {
          speakingRef.current = false;
          if (awaitingCommandRef.current) {
            awaitingCommandRef.current = false;
            startCommandCaptureRef.current();
          } else {
            resumeWakeListening();
          }
        }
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
