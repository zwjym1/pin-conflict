/**
 * 100% 离线程序化音效：只用 Web Audio API 的振荡器 + 白噪声实时合成，不加载任何音频文件。
 * AudioContext 在首次用户手势后惰性创建；任何不支持/被拦截的环境静默降级为空操作。
 */
let ctx: AudioContext | null = null;
let muted = false;
let noiseBuffer: AudioBuffer | null = null;

type AudioContextCtor = typeof AudioContext;

function getContext(): AudioContext | null {
  if (muted) return null;
  try {
    if (!ctx) {
      const ctor: AudioContextCtor | undefined =
        window.AudioContext ??
        (window as unknown as { webkitAudioContext?: AudioContextCtor }).webkitAudioContext;
      if (!ctor) return null;
      ctx = new ctor();
    }
    if (ctx.state === 'suspended') {
      void ctx.resume().catch(() => undefined);
    }
    return ctx;
  } catch {
    return null;
  }
}

function getNoise(ctxRef: AudioContext): AudioBuffer {
  if (noiseBuffer && noiseBuffer.sampleRate === ctxRef.sampleRate) return noiseBuffer;
  const length = Math.floor(ctxRef.sampleRate * 1.2);
  const buffer = ctxRef.createBuffer(1, length, ctxRef.sampleRate);
  const data = buffer.getChannelData(0);
  for (let i = 0; i < length; i++) {
    data[i] = Math.random() * 2 - 1;
  }
  noiseBuffer = buffer;
  return buffer;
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

function tone(ctxRef: AudioContext, opts: ToneOptions): void {
  const osc = ctxRef.createOscillator();
  const amp = ctxRef.createGain();
  osc.type = opts.type ?? 'sine';
  osc.frequency.setValueAtTime(opts.freq, opts.start);
  if (opts.endFreq !== undefined) {
    osc.frequency.exponentialRampToValueAtTime(Math.max(20, opts.endFreq), opts.start + opts.duration);
  }
  const attack = opts.attack ?? 0.004;
  amp.gain.setValueAtTime(0.0001, opts.start);
  amp.gain.exponentialRampToValueAtTime(Math.max(0.0002, opts.gain), opts.start + attack);
  amp.gain.exponentialRampToValueAtTime(0.0001, opts.start + opts.duration);
  osc.connect(amp).connect(ctxRef.destination);
  osc.start(opts.start);
  osc.stop(opts.start + opts.duration + 0.02);
}

interface NoiseOptions {
  start: number;
  duration: number;
  gain: number;
  filterType?: BiquadFilterType;
  filterFreq?: number;
  q?: number;
}

function noise(ctxRef: AudioContext, opts: NoiseOptions): void {
  const src = ctxRef.createBufferSource();
  src.buffer = getNoise(ctxRef);
  const filter = ctxRef.createBiquadFilter();
  filter.type = opts.filterType ?? 'highpass';
  filter.frequency.setValueAtTime(opts.filterFreq ?? 1800, opts.start);
  filter.Q.value = opts.q ?? 0.8;
  const amp = ctxRef.createGain();
  amp.gain.setValueAtTime(opts.gain, opts.start);
  amp.gain.exponentialRampToValueAtTime(0.0001, opts.start + opts.duration);
  src.connect(filter).connect(amp).connect(ctxRef.destination);
  src.start(opts.start);
  src.stop(opts.start + opts.duration + 0.02);
}

function schedule(fn: (ctxRef: AudioContext, t: number) => void): void {
  const ctxRef = getContext();
  if (!ctxRef) return;
  try {
    fn(ctxRef, ctxRef.currentTime + 0.005);
  } catch {
    // 忽略音频调度失败，不影响主流程
  }
}

/** 1) 杜邦线插拔的塑料咔哒声 */
export function playPlug(plugged: boolean): void {
  schedule((c, t) => {
    noise(c, { start: t, duration: 0.022, gain: 0.085, filterType: 'bandpass', filterFreq: plugged ? 2400 : 1700, q: 1.2 });
    tone(c, { type: 'triangle', freq: plugged ? 1500 : 1050, endFreq: plugged ? 760 : 520, start: t, duration: 0.035, gain: 0.06 });
    if (plugged) {
      noise(c, { start: t + 0.028, duration: 0.018, gain: 0.045, filterType: 'highpass', filterFreq: 3200 });
      tone(c, { type: 'square', freq: 620, endFreq: 360, start: t + 0.028, duration: 0.03, gain: 0.025 });
    }
  });
}

/** 2) 拨动电源开关的机械脆响 */
export function playSwitch(on: boolean): void {
  schedule((c, t) => {
    noise(c, { start: t, duration: 0.016, gain: 0.11, filterType: 'bandpass', filterFreq: 2000, q: 1.5 });
    noise(c, { start: t + 0.052, duration: 0.02, gain: 0.085, filterType: 'bandpass', filterFreq: 1300, q: 1.1 });
    tone(c, { type: 'triangle', freq: on ? 160 : 120, endFreq: on ? 78 : 60, start: t, duration: 0.055, gain: 0.075 });
    tone(c, { type: 'square', freq: on ? 880 : 640, endFreq: 420, start: t + 0.05, duration: 0.03, gain: 0.02 });
  });
}

/** 3) 短路电弧滋啦 + 电容爆裂闷响 */
export function playArc(): void {
  schedule((c, t) => {
    // 电容爆裂闷响：低频快速衰减
    tone(c, { type: 'sine', freq: 92, endFreq: 34, start: t, duration: 0.3, gain: 0.24, attack: 0.002 });
    tone(c, { type: 'triangle', freq: 58, endFreq: 28, start: t + 0.01, duration: 0.34, gain: 0.12, attack: 0.002 });
    // 电弧主噪声带
    noise(c, { start: t, duration: 0.34, gain: 0.13, filterType: 'bandpass', filterFreq: 1350, q: 0.9 });
    noise(c, { start: t, duration: 0.18, gain: 0.1, filterType: 'highpass', filterFreq: 3000 });
    // 随机滋啦噼啪
    for (let i = 0; i < 9; i++) {
      const offset = t + 0.015 + Math.random() * 0.3;
      noise(c, {
        start: offset,
        duration: 0.02 + Math.random() * 0.025,
        gain: 0.05 + Math.random() * 0.06,
        filterType: 'highpass',
        filterFreq: 1800 + Math.random() * 2600,
      });
      if (i % 2 === 0) {
        tone(c, {
          type: 'sawtooth',
          freq: 1800 + Math.random() * 1400,
          endFreq: 420 + Math.random() * 300,
          start: offset,
          duration: 0.028,
          gain: 0.03,
        });
      }
    }
  });
}

/** 4) 一键避坑重连：多根线依次落针的上升音阶 + 完成提示音 */
export function playReroute(): void {
  schedule((c, t) => {
    const notes = [523.25, 587.33, 659.25, 783.99, 880.0, 1046.5];
    notes.forEach((freq, i) => {
      const at = t + 0.05 + i * 0.085;
      tone(c, { type: 'triangle', freq, endFreq: freq, start: at, duration: 0.1, gain: 0.075, attack: 0.005 });
      noise(c, { start: at, duration: 0.018, gain: 0.04, filterType: 'bandpass', filterFreq: 2200 + i * 120, q: 1.5 });
    });
    const finish = t + 0.05 + notes.length * 0.085 + 0.04;
    [1046.5, 1318.51, 1567.98].forEach((freq, i) => {
      tone(c, {
        type: 'sine',
        freq,
        start: finish + i * 0.012,
        duration: 0.42,
        gain: 0.055,
        attack: 0.01,
      });
    });
    tone(c, { type: 'triangle', freq: 1567.98, endFreq: 2093, start: finish + 0.12, duration: 0.2, gain: 0.03 });
  });
}

export function setMuted(value: boolean): void {
  muted = value;
}

export function isMuted(): boolean {
  return muted;
}

/** 需要由用户手势触发一次，确保浏览器允许音频播放 */
export function unlockAudio(): void {
  getContext();
}
