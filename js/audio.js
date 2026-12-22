/**
 * 动态音效：全部用 Web Audio 现场合成，不依赖任何音频文件。
 *
 * 分两条线：
 *   1. 开场长镜头的"配乐点"——掀盖、蓄光、成心、中心一闪、炸开、铺星盘、
 *      螺旋成树、点亮树顶，每个节点给一次对应的声音；
 *   2. 常态环境声——一层很轻的雪夜底噪 + 偶尔落下一颗铃音。
 *
 * 浏览器要求先有用户手势才能出声，所以音频上下文在点「点亮」那一下解锁。
 */
import { PHASES } from './intro.js?v=29';

let ctx = null;
let master = null;
let ambientGain = null;
let reverb = null;
let noiseBuffer = null;
let unlocked = false;
let muted = false;

/* --- 背景音乐（文件放在站点根目录） --- */
const BGM_URL = './bgm-winter.mp3?v=1';
const BGM_INTRO_LEVEL = 0.30;   // 开场阶段压低，给音效点让路
const BGM_LEVEL = 0.58;         // 成树之后抬起来的常态音量
let bgmEl = null;
let bgmLevel = 0;
let bgmShouldPlay = false;
let bgmFadeTimer = null;

/** 已经放过的节点，避免同一拍重复触发 */
const fired = new Set();

/** 每个音效点的相对音量，整体压低，别盖过"静谧" */
const MASTER_LEVEL = 0.62;

export function initAudio() {
    preloadBgm();
    const btn = document.getElementById('sound-btn');
    if (btn) {
        btn.addEventListener('click', () => {
            unlockAudio();
            setMuted(!muted);
            btn.textContent = muted ? 'Sound Off' : 'Sound On';
        });
    }
}

/* ---------------- 背景音乐 ---------------- */
/*
 * 手机 / iPad（尤其微信内置浏览器）对 <audio> 的限制很多：
 *   · 必须先经过一次用户手势，否则 play() 会被静默拒绝；
 *   · 微信里还要等 WeixinJSBridge 就绪；
 *   · iOS 上 element.volume 有时不生效，靠定时器从 0 淡入就可能永远没声。
 * 所以这里不做长淡入：直接给目标音量；任意首次触摸先"静音预播"一次拿到播放权限；
 * 点「点亮」再开声；万一还是没播起来，浮一个按钮让她点一下。
 */

let bgmPrimed = false;
let bgmHintEl = null;

function preloadBgm() {
    if (bgmEl) return;
    bgmEl = document.getElementById('bgm');
    if (!bgmEl) {
        bgmEl = new Audio();
        bgmEl.src = BGM_URL;
        bgmEl.setAttribute('playsinline', '');
    }
    bgmEl.loop = true;
    bgmEl.preload = 'auto';
    bgmEl.volume = BGM_INTRO_LEVEL;
    bgmEl.addEventListener('canplay', () => {
        if (bgmShouldPlay && !muted && bgmEl.paused) tryPlayBgm();
    });
    bgmEl.addEventListener('stalled', () => {
        if (bgmShouldPlay && !muted) window.setTimeout(tryPlayBgm, 600);
    });
    bindMobileUnlock();
}

/** 微信 / iOS：抢先拿播放权限 */
function bindMobileUnlock() {
    document.addEventListener('WeixinJSBridgeReady', () => {
        wakeWechat();
        if (bgmShouldPlay) tryPlayBgm();
    }, false);
    const firstTouch = () => { primeBgm(); wakeWechat(); };
    document.addEventListener('touchstart', firstTouch, { passive: true });
    document.addEventListener('pointerdown', firstTouch, { passive: true });
    document.addEventListener('click', firstTouch);
    if (typeof window.WeixinJSBridge !== 'undefined') wakeWechat();
}

/** 微信里必须先调一次 WeixinJSBridge，音频才允许出声 */
function wakeWechat() {
    if (typeof window.WeixinJSBridge === 'undefined') return;
    try {
        window.WeixinJSBridge.invoke('getNetworkType', {}, () => {
            if (bgmShouldPlay) tryPlayBgm();
        });
    } catch (e) { }
}

/** 首次触摸时静音播一下，把音频权限解锁（不发出声音） */
function primeBgm() {
    if (bgmPrimed || !bgmEl || bgmShouldPlay) return;
    bgmPrimed = true;
    bgmEl.muted = true;
    const p = bgmEl.play();
    if (p && p.then) {
        p.then(() => {
            if (!bgmShouldPlay) {
                try { bgmEl.pause(); bgmEl.currentTime = 0; } catch (e) { }
            }
        }).catch(() => { });
    }
}

function tryPlayBgm() {
    if (!bgmEl) return;
    try { bgmEl.muted = muted; } catch (e) { }
    const p = bgmEl.play();
    if (p && p.catch) p.catch(() => { });
}

function startBgm() {
    if (!bgmEl) return;
    bgmShouldPlay = true;
    bgmEl.muted = muted;
    try { bgmEl.currentTime = 0; } catch (e) { }
    setBgmLevel(BGM_INTRO_LEVEL, 0);
    tryPlayBgm();
    wakeWechat();
    // 有些环境第一次 play 会被吞掉，补两次
    window.setTimeout(tryPlayBgm, 400);
    window.setTimeout(() => {
        if (!muted && bgmEl.paused) showBgmHint();
    }, 1800);
}

/** 实在播不出来时，浮一个按钮，让用户点一下就出声 */
function showBgmHint() {
    if (bgmHintEl) return;
    bgmHintEl = document.createElement('button');
    bgmHintEl.type = 'button';
    bgmHintEl.textContent = '🔊 点这里开声音';
    bgmHintEl.style.cssText = [
        'position:fixed', 'left:50%', 'bottom:96px', 'transform:translateX(-50%)',
        'z-index:9999', 'padding:10px 18px', 'border-radius:999px',
        'border:1px solid rgba(255,214,170,.6)', 'background:rgba(60,10,26,.86)',
        'color:#ffe6c8', 'font:13px/1.2 -apple-system,sans-serif', 'letter-spacing:.05em',
        'backdrop-filter:blur(6px)', 'cursor:pointer',
    ].join(';');
    bgmHintEl.addEventListener('click', () => {
        bgmEl.muted = false;
        setBgmLevel(bgmLevel || BGM_INTRO_LEVEL, 0);
        tryPlayBgm();
        wakeWechat();
        window.setTimeout(() => {
            if (!bgmEl.paused) { bgmHintEl.remove(); bgmHintEl = null; }
        }, 600);
    });
    document.body.appendChild(bgmHintEl);
    // 自己恢复播放了就撤掉提示
    window.setTimeout(() => {
        if (bgmHintEl && !bgmEl.paused) { bgmHintEl.remove(); bgmHintEl = null; }
    }, 12000);
}

/** 改变背景音乐音量：0 秒就是直接给值，别用淡入，iOS 上更稳 */
function setBgmLevel(level, seconds) {
    bgmLevel = level;
    if (!bgmEl) return;
    const target = muted ? 0 : level;
    if (bgmFadeTimer) { window.cancelAnimationFrame(bgmFadeTimer); bgmFadeTimer = null; }
    if (!seconds) {
        bgmEl.volume = Math.min(1, Math.max(0, target));
        return;
    }
    const from = bgmEl.volume;
    const t0 = performance.now();
    const dur = seconds * 1000;
    const step = () => {
        const k = Math.min(1, (performance.now() - t0) / dur);
        bgmEl.volume = Math.min(1, Math.max(0, from + (target - from) * k));
        if (k < 1) bgmFadeTimer = window.requestAnimationFrame(step);
        else bgmFadeTimer = null;
    };
    bgmFadeTimer = window.requestAnimationFrame(step);
    // rAF 被节流时兜底
    window.setTimeout(() => { bgmEl.volume = Math.min(1, Math.max(0, target)); }, dur + 120);
}

function ensureContext() {
    if (ctx) return ctx;
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return null;

    ctx = new AC();
    master = ctx.createGain();
    master.gain.value = muted ? 0 : MASTER_LEVEL;

    // 一点点混响，让铃音有空间感（脉冲响应也是现场生成的噪声尾巴）
    reverb = ctx.createConvolver();
    reverb.buffer = makeImpulse(2.6, 2.4);
    const wet = ctx.createGain();
    wet.gain.value = 0.5;

    master.connect(ctx.destination);
    reverb.connect(wet);
    wet.connect(ctx.destination);

    noiseBuffer = makeNoise(2);
    return ctx;
}

/** 由用户手势触发：解锁音频并开始环境声 */
export function unlockAudio() {
    ensureContext();
    if (ctx && ctx.state === 'suspended') ctx.resume();
    if (!unlocked) {
        unlocked = true;
        if (ctx) startAmbient();
        startBgm();
    }
}

export function setMuted(value) {
    muted = value;
    if (master && ctx) {
        master.gain.cancelScheduledValues(ctx.currentTime);
        master.gain.setTargetAtTime(muted ? 0 : MASTER_LEVEL, ctx.currentTime, 0.15);
    }
    if (bgmEl) {
        bgmEl.muted = muted;
        setBgmLevel(bgmLevel, 0.3);
        if (!muted && bgmShouldPlay && bgmEl.paused) tryPlayBgm();
    }
}

export function isMuted() {
    return muted;
}

/* ---------------- 合成素材 ---------------- */

function makeImpulse(seconds, decay) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(2, len, ctx.sampleRate);
    for (let ch = 0; ch < 2; ch++) {
        const data = buffer.getChannelData(ch);
        for (let i = 0; i < len; i++) {
            data[i] = (Math.random() * 2 - 1) * Math.pow(1 - i / len, decay);
        }
    }
    return buffer;
}

function makeNoise(seconds) {
    const len = Math.floor(ctx.sampleRate * seconds);
    const buffer = ctx.createBuffer(1, len, ctx.sampleRate);
    const data = buffer.getChannelData(0);
    for (let i = 0; i < len; i++) data[i] = Math.random() * 2 - 1;
    return buffer;
}

/* ---------------- 声音元件 ---------------- */

/** 铃：正弦基频 + 两个泛音，指数衰减，带一点混响 */
function bell(freq, when, dur = 1.4, gain = 0.18, type = 'sine', detune = 0) {
    if (!ctx) return;
    const t0 = ctx.currentTime + when;
    const out = ctx.createGain();
    out.gain.setValueAtTime(0, t0);
    out.gain.linearRampToValueAtTime(gain, t0 + 0.012);
    out.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);
    out.connect(master);
    out.connect(reverb);

    [[1, 1], [2.01, 0.42], [3.02, 0.22]].forEach(([mult, amp]) => {
        const osc = ctx.createOscillator();
        osc.type = type;
        osc.frequency.value = freq * mult;
        osc.detune.value = detune;
        const g = ctx.createGain();
        g.gain.value = amp;
        osc.connect(g);
        g.connect(out);
        osc.start(t0);
        osc.stop(t0 + dur + 0.05);
    });
}

/** 气流：带通扫频的白噪声，用来做掀盖、蓄光、上升 */
function whoosh(when, dur, fromFreq, toFreq, gain = 0.16, q = 0.9) {
    if (!ctx || !noiseBuffer) return;
    const t0 = ctx.currentTime + when;
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;

    const band = ctx.createBiquadFilter();
    band.type = 'bandpass';
    band.Q.value = q;
    band.frequency.setValueAtTime(fromFreq, t0);
    band.frequency.exponentialRampToValueAtTime(toFreq, t0 + dur);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + dur * 0.35);
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + dur);

    src.connect(band);
    band.connect(g);
    g.connect(master);
    g.connect(reverb);
    src.start(t0);
    src.stop(t0 + dur + 0.1);
}

/** 低频冲击：炸开那一下的"胸腔感" */
function boom(when, gain = 0.3) {
    if (!ctx) return;
    const t0 = ctx.currentTime + when;
    const osc = ctx.createOscillator();
    osc.type = 'sine';
    osc.frequency.setValueAtTime(110, t0);
    osc.frequency.exponentialRampToValueAtTime(32, t0 + 0.55);

    const g = ctx.createGain();
    g.gain.setValueAtTime(0.0001, t0);
    g.gain.linearRampToValueAtTime(gain, t0 + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0008, t0 + 0.7);

    osc.connect(g);
    g.connect(master);
    osc.start(t0);
    osc.stop(t0 + 0.75);

    whoosh(when, 0.5, 2400, 300, gain * 0.45, 0.6);
}

/** 琶音：一串铃音，五声音阶听起来才东方、不俗 */
function arp(when, notes, step, gain = 0.12, dur = 1.2) {
    notes.forEach((f, i) => bell(f, when + i * step, dur, gain * (1 - i * 0.06)));
}

/* 音符（Hz），A 调五声：A C D E G */
const N = {
    A3: 220.0, C4: 261.63, D4: 293.66, E4: 329.63, G4: 392.0,
    A4: 440.0, C5: 523.25, D5: 587.33, E5: 659.25, G5: 783.99,
    A5: 880.0, C6: 1046.5, D6: 1174.66, E6: 1318.5, G6: 1567.98,
};

/* ---------------- 环境声 ---------------- */

let ambientNode = null;
let bellTimer = null;

function startAmbient() {
    if (!ctx || ambientNode) return;

    // 雪夜底噪：白噪过一道很低的低通，音量小到"几乎听不见但一关就空"
    const src = ctx.createBufferSource();
    src.buffer = noiseBuffer;
    src.loop = true;

    const lp = ctx.createBiquadFilter();
    lp.type = 'lowpass';
    lp.frequency.value = 420;
    lp.Q.value = 0.4;

    ambientGain = ctx.createGain();
    ambientGain.gain.setValueAtTime(0, ctx.currentTime);
    ambientGain.gain.linearRampToValueAtTime(0.028, ctx.currentTime + 4);

    src.connect(lp);
    lp.connect(ambientGain);
    ambientGain.connect(master);
    src.start();
    ambientNode = src;

    // 偶尔落下一颗铃，间隔随机，像树枝上的雪被风吹了一下
    const tick = () => {
        if (!muted && ctx) {
            const pool = [N.A5, N.C6, N.E6, N.G6, N.D6];
            bell(pool[Math.floor(Math.random() * pool.length)], 0, 2.2, 0.028, 'sine', 6);
        }
        bellTimer = window.setTimeout(tick, 9000 + Math.random() * 10000);
    };
    bellTimer = window.setTimeout(tick, 8000);
}

/* ---------------- 开场配乐点 ---------------- */

/**
 * 每一帧调一次：按开场时间轴走到哪个节点，就把那一下声音放出来。
 * 用"跨过阈值"的方式判断，掉帧也不会漏音。
 */
export function updateIntroSound(t, playing) {
    if (!ctx || !unlocked) return;

    const hit = (key, cond, fn) => {
        if (fired.has(key) || !cond) return;
        fired.add(key);
        fn();
    };

    if (!playing) return;

    // 礼盒浮现：一声很轻的开启音
    hit('box', t >= PHASES.boxIn[0], () => {
        whoosh(0, 0.7, 250, 900, 0.07, 1.2);
    });

    // 掀盖：气流 + 一颗高音
    hit('open', t >= PHASES.open[0], () => {
        whoosh(0, 0.55, 500, 2200, 0.1);
        bell(N.E5, 0.1, 1.1, 0.09);
    });

    // 蓄光：亮度攀升，声音也往上走
    hit('charge', t >= PHASES.charge[0], () => {
        whoosh(0, chargeDur(), 300, 4200, 0.12, 2.2);
    });

    // 星尘聚心：一串轻轻上行的琶音
    hit('heart', t >= PHASES.heartForm[0], () => {
        arp(0, [N.A4, N.C5, N.E5, N.A5], 0.12, 0.1, 1.4);
    });

    // 中心一闪：亮铃 + 细碎星尘
    hit('flash', t >= PHASES.heartForm[1] - 0.05, () => {
        bell(N.C6, 0, 2.0, 0.2);
        bell(N.G6, 0.02, 1.6, 0.12);
        bell(N.E6, 0.06, 1.2, 0.1);
        whoosh(0, 0.35, 3000, 6000, 0.06, 2.5);
    });

    // 炸开：低频冲击 + 向外散的气流
    hit('burst', t >= PHASES.burst[0], () => {
        boom(0, 0.26);
    });

    // 铺星盘：一串从高往低落的琶音，像星尘一层层铺开
    hit('galaxy', t >= PHASES.galaxy[0], () => {
        arp(0, [N.E6, N.D6, N.C6, N.A5, N.G5, N.E5], 0.18, 0.085, 1.6);
        whoosh(0.1, 1.6, 1800, 600, 0.05, 1.1);
    });

    // 螺旋成树：上行五声音阶，一层一层往上堆
    hit('spiral', t >= PHASES.spiral[0], () => {
        arp(0, [N.A4, N.C5, N.D5, N.E5, N.G5, N.A5, N.C6], 0.26, 0.075, 1.8);
        whoosh(0, 2.0, 260, 1600, 0.08, 1.4);
    });

    // 点亮树顶：明亮和弦 + 长尾
    hit('star', t >= PHASES.star[0], () => {
        bell(N.A5, 0, 2.6, 0.2);
        bell(N.E6, 0.04, 2.2, 0.15);
        bell(N.C6, 0.09, 2.0, 0.13);
        bell(N.A4, 0, 3.0, 0.1);
        whoosh(0, 0.9, 1200, 5200, 0.07, 1.6);
    });

    // 树顶定住之后，把背景音乐缓缓抬到常态音量
    hit('bgmLift', t >= PHASES.star[1], () => setBgmLevel(BGM_LEVEL, 8));
}

function chargeDur() {
    return Math.max(0.4, (PHASES.charge[1] - PHASES.charge[0]) || 0.75);
}

/** 信开始逐字浮现时，轻轻一声，像把纸展开 */
export function playLetterCue() {
    if (!ctx || !unlocked) return;
    arp(0, [N.C5, N.G5, N.E6], 0.16, 0.09, 1.8);
}

/** 用户点击照片放大之类的交互音（可选） */
export function playTapCue() {
    if (!ctx || !unlocked) return;
    bell(N.D6, 0, 0.5, 0.08);
}
