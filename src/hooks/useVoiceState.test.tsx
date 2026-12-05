import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useVoiceState } from './useVoiceState';

class MockRecognition {
  static instances: MockRecognition[] = [];
  lang = '';
  continuous = false;
  interimResults = false;
  onstart: ((event: Event) => void) | null = null;
  onresult: ((event: SpeechRecognitionEvent) => void) | null = null;
  onerror: ((event: SpeechRecognitionErrorEvent) => void) | null = null;
  onend: (() => void) | null = null;
  start = vi.fn(() => this.onstart?.(new Event('start')));
  stop = vi.fn(() => queueMicrotask(() => this.onend?.()));
  abort = vi.fn(() => queueMicrotask(() => this.onend?.()));

  constructor() {
    MockRecognition.instances.push(this);
  }

  emit(transcript: string, isFinal = true) {
    this.emitResults([transcript], [isFinal]);
  }

  emitResults(transcripts: string[], finals: boolean[]) {
    const results = transcripts.map((transcript, index) =>
      Object.assign([{ transcript }], { isFinal: finals[index] })
    );
    this.onresult?.({ results, resultIndex: 0 } as unknown as SpeechRecognitionEvent);
  }

  emitError(error: string) {
    this.onerror?.({ error } as SpeechRecognitionErrorEvent);
  }
}

class MockAudio {
  static instances: MockAudio[] = [];
  static rejectPlay = false;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  currentTime = 0;
  play = vi.fn(() => MockAudio.rejectPlay ? Promise.reject(new Error('play rejected')) : Promise.resolve());
  pause = vi.fn();

  constructor(readonly src: string) {
    MockAudio.instances.push(this);
  }
}

describe('useVoiceState', () => {
  beforeEach(() => {
    localStorage.clear();
    MockRecognition.instances = [];
    MockAudio.instances = [];
    MockAudio.rejectPlay = false;
    Object.defineProperty(window, 'webkitSpeechRecognition', {
      configurable: true,
      value: MockRecognition,
    });
    vi.stubGlobal('Audio', MockAudio);
    vi.stubGlobal('fetch', vi.fn(async () => ({
      ok: true,
      headers: { get: () => 'audio/mpeg' },
      blob: async () => new Blob(['mock audio']),
    })));
    vi.stubGlobal('URL', {
      createObjectURL: vi.fn(() => 'blob:mock-audio'),
      revokeObjectURL: vi.fn(),
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  function setup() {
    const onCommand = vi.fn();
    const hook = renderHook(() => useVoiceState({ onCommand }));
    return { ...hook, onCommand };
  }

  it('starts recognition once when duplicate start requests arrive', () => {
    const { result } = setup();

    act(() => {
      result.current.startListening('wake-word');
      result.current.startListening('wake-word');
    });

    expect(MockRecognition.instances).toHaveLength(1);
    expect(MockRecognition.instances[0].start).toHaveBeenCalledTimes(1);
    expect(result.current.status).toBe('LISTENING');
  });

  it('processes a wake phrase with its command exactly once', () => {
    const { result, onCommand } = setup();
    act(() => result.current.startListening('wake-word'));
    const recognition = MockRecognition.instances[0];

    act(() => {
      recognition.emit('P R I J, explain neural networks');
      recognition.emit('P R I J, explain neural networks');
    });

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('explain neural networks');
  });

  it('ignores unrelated wake-mode speech instead of issuing an AI command', () => {
    const { result, onCommand } = setup();
    act(() => result.current.startListening('wake-word'));
    const recognition = MockRecognition.instances[0];

    act(() => recognition.emit('Tell me a joke'));

    expect(onCommand).not.toHaveBeenCalled();
  });

  it('does not restart after the user intentionally stops listening', async () => {
    const { result } = setup();
    act(() => result.current.startListening('wake-word'));
    const recognition = MockRecognition.instances[0];

    act(() => result.current.stopListening());
    await act(async () => {
      recognition.onend?.();
      await Promise.resolve();
    });

    expect(MockRecognition.instances).toHaveLength(1);
    expect(result.current.status).toBe('IDLE');
  });

  it('bounds recovery after repeated unexpected wake-recognition termination', () => {
    vi.useFakeTimers();
    const { result } = setup();
    act(() => result.current.startListening('wake-word'));

    for (let attempt = 0; attempt < 6; attempt += 1) {
      act(() => {
        MockRecognition.instances[MockRecognition.instances.length - 1]?.onend?.();
        vi.advanceTimersByTime(250);
      });
    }

    expect(MockRecognition.instances).toHaveLength(6);
    expect(result.current.status).toBe('ERROR');
    expect(result.current.voiceError).toContain('repeated recognition interruptions');
  });

  it('acknowledges a wake-only phrase and resumes listening after playback', async () => {
    const { result, onCommand } = setup();
    act(() => result.current.startListening('wake-word'));
    const recognition = MockRecognition.instances[0];

    act(() => recognition.emit('Hey PRIJ'));
    await waitFor(() => expect(MockAudio.instances).toHaveLength(1));
    expect(onCommand).not.toHaveBeenCalled();
    expect(result.current.status).toBe('SPEAKING');
    act(() => recognition.emit('P R I J, this is playback echo'));
    expect(onCommand).not.toHaveBeenCalled();
    expect(MockRecognition.instances).toHaveLength(1);

    await act(async () => {
      MockAudio.instances[0].onended?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(MockRecognition.instances).toHaveLength(2));
    expect(result.current.status).toBe('LISTENING');
  });

  it('serializes TTS playback rather than overlapping audio', async () => {
    const { result } = setup();
    let firstSpeech!: Promise<void>;
    let secondSpeech!: Promise<void>;

    act(() => {
      firstSpeech = result.current.speak('First response.', true);
      secondSpeech = result.current.speak('Second response.', true);
    });

    await waitFor(() => expect(MockAudio.instances).toHaveLength(1));
    expect(fetch).toHaveBeenCalledTimes(1);
    await act(async () => {
      MockAudio.instances[0].onended?.();
      await Promise.resolve();
    });
    await waitFor(() => expect(MockAudio.instances).toHaveLength(2));
    expect(fetch).toHaveBeenCalledTimes(2);
    await act(async () => {
      MockAudio.instances[1].onended?.();
      await Promise.all([firstSpeech!, secondSpeech!]);
    });
  });

  it('cleans up ElevenLabs audio when browser playback is rejected', async () => {
    MockAudio.rejectPlay = true;
    const { result } = setup();
    let speech!: Promise<void>;

    act(() => {
      speech = result.current.speak('Playback rejection.', true);
    });
    await waitFor(() => expect(MockAudio.instances).toHaveLength(1));
    await act(async () => {
      await speech;
    });

    expect(MockAudio.instances[0].play).toHaveBeenCalledTimes(1);
    expect(URL.revokeObjectURL).toHaveBeenCalledWith('blob:mock-audio');
    expect(result.current.status).toBe('ERROR');
  });

  it('accepts a manual push-to-talk utterance without a wake phrase', async () => {
    vi.useFakeTimers();
    const { result, onCommand } = setup();
    act(() => result.current.startListening('push-to-talk'));

    await act(async () => {
      MockRecognition.instances[0].emit('What time is it?');
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('What time is it?');
  });

  it('preserves finalized command text when recognition ends unexpectedly', () => {
    const { result, onCommand } = setup();
    act(() => result.current.startListening('push-to-talk'));
    const recognition = MockRecognition.instances[0];

    act(() => {
      recognition.emit('Keep this final transcript');
      recognition.onend?.();
      recognition.onend?.();
    });

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('Keep this final transcript');
  });

  it('reports microphone permission denial without restarting wake recognition', () => {
    vi.useFakeTimers();
    const { result } = setup();
    act(() => result.current.startListening('wake-word'));
    const recognition = MockRecognition.instances[0];

    act(() => {
      recognition.emitError('not-allowed');
      recognition.onend?.();
      vi.advanceTimersByTime(1000);
    });

    expect(result.current.status).toBe('ERROR');
    expect(result.current.voiceError).toContain('Microphone permission was denied');
    expect(MockRecognition.instances).toHaveLength(1);
  });

  it('accumulates interim and final segments and submits once after silence', async () => {
    vi.useFakeTimers();
    const { result, onCommand } = setup();
    act(() => result.current.startListening('push-to-talk'));
    const recognition = MockRecognition.instances[0];

    await act(async () => {
      recognition.emitResults(['What time'], [false]);
      recognition.emitResults(['What time', 'is it?'], [true, false]);
      recognition.emitResults(['What time', 'is it?'], [true, true]);
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('What time is it?');
  });

  it('restarts the silence window when an interim transcript becomes final', async () => {
    vi.useFakeTimers();
    const { result, onCommand } = setup();
    act(() => result.current.startListening('push-to-talk'));
    const recognition = MockRecognition.instances[0];

    act(() => recognition.emit('Say this', false));
    act(() => vi.advanceTimersByTime(1900));
    act(() => recognition.emit('Say this', true));

    await act(async () => {
      vi.advanceTimersByTime(1900);
      await Promise.resolve();
    });
    expect(onCommand).not.toHaveBeenCalled();

    await act(async () => {
      vi.advanceTimersByTime(100);
      await Promise.resolve();
    });
    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('Say this');
  });

  it('rejects an empty command when the no-speech timeout expires', async () => {
    vi.useFakeTimers();
    const { result, onCommand } = setup();
    act(() => result.current.startListening('push-to-talk'));

    await act(async () => {
      vi.advanceTimersByTime(8000);
      await Promise.resolve();
    });

    expect(onCommand).not.toHaveBeenCalled();
    expect(result.current.status).toBe('IDLE');
  });

  it('accepts a normal command after the wake acknowledgement finishes', async () => {
    const { result, onCommand } = setup();
    act(() => result.current.startListening('wake-word'));
    const wakeRecognition = MockRecognition.instances[0];

    act(() => wakeRecognition.emit('Hey PRIJ'));
    await waitFor(() => expect(MockAudio.instances).toHaveLength(1));
    expect(wakeRecognition.stop).toHaveBeenCalledTimes(1);
    expect(MockRecognition.instances).toHaveLength(1);

    vi.useFakeTimers();
    await act(async () => {
      MockAudio.instances[0].onended?.();
      await Promise.resolve();
      await Promise.resolve();
    });
    expect(MockRecognition.instances).toHaveLength(2);

    await act(async () => {
      MockRecognition.instances[1].emit('Explain neural networks');
      vi.advanceTimersByTime(2000);
      await Promise.resolve();
    });

    expect(onCommand).toHaveBeenCalledTimes(1);
    expect(onCommand).toHaveBeenCalledWith('Explain neural networks');
  });

  it('surfaces a TTS and browser-speech failure instead of reporting successful playback', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => ({ ok: false, headers: { get: () => 'application/json' } })));
    const { result } = setup();

    await act(async () => {
      await result.current.speak('Unable to play.', true);
    });

    expect(result.current.status).toBe('ERROR');
    expect(result.current.voiceError).toContain('Speech playback is not supported');
  });
});
