/** 离线 Web Audio 合成。首次交互时创建音频上下文，不支持音频时不阻塞操作。 */
let ctx: AudioContext | null = null;
let muted = false;
let effects: GainNode | null = null;
let noiseBuffer: AudioBuffer | null = null;
const nextCue = new Map<string, number>();

let bgmEnabled = false;
let music: { source: AudioBufferSourceNode; level: GainNode } | null = null;
let score: Promise<AudioBuffer> | null = null;
let fadeTimer: number | undefined;

type AudioContextCtor = typeof AudioContext;

function getContext(): AudioContext | null {
  try {
    if (document.hidden) return null;
    if (!ctx || ctx.state === 'closed') {
      const ctor: AudioContextCtor | undefined =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext;
      if (!ctor) return null;
      const c = new ctor();
      effects = c.createGain();
      effects.gain.value = muted ? 0 : 1;
      effects.connect(c.destination);
      nextCue.clear();
      music = null;
      ctx = c;
      document.addEventListener('visibilitychange', onVisibilityChange);
    }
    if (ctx.state === 'suspended') void ctx.resume().catch(() => undefined);
    return ctx;
  } catch {
    return null;
  }
}

function getNoise(c: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === c.sampleRate) return noiseBuffer;
  const buffer = c.createBuffer(1, Math.ceil(c.sampleRate * 0.5), c.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < data.length; i++) data[i] = Math.random() * 2 - 1;
  noiseBuffer = buffer;
  return buffer;
}

function envelope(c: AudioContext, start: number, duration: number, gain: number, attack: number): GainNode {
  const amp = c.createGain();
  amp.gain.setValueAtTime(0, start);
  amp.gain.linearRampToValueAtTime(gain, start + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, start + duration);
  amp.gain.linearRampToValueAtTime(0, start + duration + 0.005);
  amp.connect(effects!);
  return amp;
}

interface ToneOptions {
  type?: OscillatorType;
  freq: number;
  endFreq?: number;
  start: number;
  duration: number;
  gain: number;
  attack?: number;
}

function tone(c: AudioContext, opts: ToneOptions): void {
  const osc = c.createOscillator();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(opts.freq, opts.start);
  if (opts.endFreq !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(opts.endFreq, opts.start + opts.duration);
  }
  osc.connect(envelope(c, opts.start, opts.duration, opts.gain, opts.attack ?? 0.004));
  osc.start(opts.start);
  osc.stop(opts.start + opts.duration + 0.01);
}

function noise(c: AudioContext, start: number, duration: number, gain: number, freq: number): void {
  const src = c.createBufferSource();
  src.buffer = getNoise(c);
  const filter = c.createBiquadFilter();
  filter.type = 'bandpass';
  filter.frequency.value = freq;
  filter.Q.value = 1.2;
  src.connect(filter).connect(envelope(c, start, duration, gain, 0.0015));
  src.start(start, Math.random() * 0.15);
  src.stop(start + duration + 0.01);
}

function schedule(cue: string, gap: number, fn: (c: AudioContext, t: number) => void): void {
  if (muted) return;
  const c = getContext();
  if (!c || c.currentTime < (nextCue.get(cue) ?? 0)) return;
  try {
    nextCue.set(cue, c.currentTime + gap);
    fn(c, c.currentTime + 0.005);
  } catch {
    // 音频调度失败不影响主流程。
  }
}

export function playPlug(plugged: boolean): void {
  schedule('plug', 0.05, (c, t) => {
    noise(c, t, 0.032, 0.062, plugged ? 2150 : 1450);
    tone(c, { type: 'triangle', freq: plugged ? 960 : 690, endFreq: plugged ? 420 : 300, start: t, duration: 0.065, gain: 0.048 });
    if (plugged) {
      noise(c, t + 0.026, 0.024, 0.035, 2900);
      tone(c, { freq: 470, endFreq: 240, start: t + 0.026, duration: 0.07, gain: 0.035 });
    }
  });
}

export function playSwitch(on: boolean): void {
  schedule('switch', 0.075, (c, t) => {
    noise(c, t, 0.023, 0.07, 1850);
    noise(c, t + 0.044, 0.036, 0.05, 1150);
    tone(c, { type: 'triangle', freq: on ? 210 : 165, endFreq: 85, start: t, duration: 0.09, gain: 0.065 });
    tone(c, { freq: on ? 530 : 440, endFreq: on ? 660 : 290, start: t + 0.044, duration: 0.11, gain: 0.032 });
  });
}

export function playArc(): void {
  schedule('arc', 0.36, (c, t) => {
    tone(c, { freq: 128, endFreq: 46, start: t, duration: 0.32, gain: 0.12 });
    noise(c, t, 0.31, 0.105, 1250);
    for (let i = 0; i < 5; i++) {
      const start = t + 0.015 + i * 0.047 + Math.random() * 0.022;
      noise(c, start, 0.045, 0.055 - i * 0.008, 1850 + Math.random() * 1350);
      if (i % 2 === 0) {
        tone(c, { type: 'triangle', freq: 1260 + Math.random() * 550, endFreq: 380, start, duration: 0.045, gain: 0.019 });
      }
    }
  });
}

export function playReroute(index = 0): void {
  schedule('reroute', 0.055, (c, t) => {
    const notes = [392, 440, 523.25, 587.33, 659.25, 783.99];
    const freq = notes[index % notes.length];
    tone(c, { freq, start: t, duration: 0.16, gain: 0.042 });
    noise(c, t, 0.023, 0.027, 1450 + freq);
  });
}

export function playScan(): void {
  schedule('scan', 0.25, (c, t) => {
    tone(c, { freq: 320, endFreq: 860, start: t, duration: 0.21, gain: 0.027, attack: 0.055 });
    tone(c, { freq: 659.25, start: t + 0.14, duration: 0.14, gain: 0.022 });
  });
}

export function playSolveComplete(): void {
  schedule('solve', 0.45, (c, t) => {
    [392, 523.25, 659.25].forEach((freq, i) => {
      tone(c, { freq, start: t + i * 0.085, duration: 0.32 + i * 0.065, gain: 0.034, attack: 0.012 });
    });
  });
}

export function playCopy(ok = true): void {
  schedule('copy', 0.16, (c, t) => {
    tone(c, { freq: 523.25, start: t, duration: 0.09, gain: 0.029 });
    tone(c, { freq: ok ? 783.99 : 349.23, start: t + 0.05, duration: 0.15, gain: 0.024 });
  });
}

export function setMuted(value: boolean): void {
  muted = value;
  if (ctx && effects) effects.gain.setTargetAtTime(value ? 0 : 1, ctx.currentTime, 0.006);
}

export function isMuted(): boolean {
  return muted;
}

/** 首次开启时离线渲染一轮；提前铺入上一轮的尾音，跨循环边界保持连续。 */
async function renderScore(): Promise<AudioBuffer> {
  const rate = 22050;
  const period = 48;
  const c = new OfflineAudioContext(2, (period + 12) * rate, rate);
  function voice(at: number, freq: number, pan: number, peak: number, attack: number, duration: number): void {
    const osc = c.createOscillator();
    const amp = c.createGain();
    const stereo = c.createStereoPanner();
    stereo.pan.value = pan;
    osc.frequency.value = freq;
    amp.gain.setValueAtTime(0, at);
    amp.gain.linearRampToValueAtTime(peak, at + attack);
    amp.gain.exponentialRampToValueAtTime(0.00001, at + duration - 0.1);
    amp.gain.linearRampToValueAtTime(0, at + duration);
    osc.connect(amp).connect(stereo).connect(c.destination);
    osc.start(at);
    osc.stop(at + duration);
  }

  const pads = [
    [130.81, 196, 293.66], [110, 164.81, 261.63], [146.83, 220, 329.63], [98, 196, 293.66],
    [110, 196, 261.63], [130.81, 164.81, 293.66], [146.83, 220, 261.63], [98, 196, 329.63],
  ];
  const glints = [440, 392, 0, 293.66, 523.25, 329.63, 0, 392];
  for (let bar = 0; bar < pads.length + 2; bar++) {
    const i = bar % pads.length;
    const t = bar * 6;
    pads[i].forEach((freq, j) => {
      const pan = [0, -0.48, 0.48][j];
      voice(t + j * 0.34, freq, pan, 0.014 - j * 0.002, 3.9, 11);
      voice(t + j * 0.34 + 0.23, freq * 1.002, -pan, 0.005, 4.4, 10.8);
    });
    if (glints[i]) {
      const pan = i % 2 ? -0.52 : 0.52;
      const at = t + 1.8 + (i % 3) * 0.74;
      voice(at, glints[i], pan, 0.006, 0.22, 4.9);
      voice(at + 0.59, glints[i], -pan, 0.002, 0.32, 5.8);
    }
  }
  return c.startRendering();
}

async function startMusic(c: AudioContext): Promise<void> {
  try {
    score ??= renderScore();
    const buffer = await score;
    if (!bgmEnabled || document.hidden || c !== ctx || music) return;
    const source = c.createBufferSource();
    const level = c.createGain();
    source.buffer = buffer;
    source.loop = true;
    source.loopStart = 12;
    source.loopEnd = buffer.duration;
    level.gain.value = 0;
    source.connect(level).connect(c.destination);
    source.start(0, source.loopStart);
    music = { source, level };
    level.gain.setTargetAtTime(1, c.currentTime, 0.55);
  } catch {
    score = null;
  }
}

export function setBgmEnabled(value: boolean): void {
  bgmEnabled = value;
  window.clearTimeout(fadeTimer);
  if (value) {
    const c = getContext();
    if (!c) return;
    if (music) music.level.gain.setTargetAtTime(1, c.currentTime, 0.55);
    else void startMusic(c);
  } else if (ctx && music) {
    music.level.gain.setTargetAtTime(0, ctx.currentTime, 0.085);
    fadeTimer = window.setTimeout(() => {
      if (!music || bgmEnabled) return;
      music.source.stop();
      music.level.disconnect();
      music = null;
    }, 550);
  }
}

export function isBgmEnabled(): boolean {
  return bgmEnabled;
}

function onVisibilityChange(): void {
  if (!ctx) return;
  if (document.hidden) {
    void ctx.suspend().catch(() => undefined);
  } else {
    void ctx.resume().catch(() => undefined);
    if (bgmEnabled && !music) void startMusic(ctx);
  }
}

/** 需要由用户手势触发一次，确保浏览器允许音频播放 */
export function unlockAudio(): void {
  if (!muted || bgmEnabled) getContext();
}
