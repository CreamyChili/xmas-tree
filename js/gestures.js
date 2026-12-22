/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js?v=29';
import { particleSystem } from './particle.js?v=29';
import { setStatus, setDebug } from './ui.js?v=29';

const WASM_PATH = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm';
// 国内 jsdelivr 时不时抽风，给一份 npmmirror 镜像兜底：哪个先通用哪个
const WASM_MIRRORS = [
    WASM_PATH,
    'https://registry.npmmirror.com/@mediapipe/tasks-vision/0.10.3/files/wasm',
];
// 模型放在本站：原来吃 storage.googleapis.com，国内网络经常连不上，
// 表现就是「手势一直不出现」。现在跟页面同一个域名，走 GitHub Pages。
const MODEL_PATH = './models/hand_landmarker.task';

const MODE_LABEL = {
    TREE: '握拳 · 聚成树',
    SCATTER: '张开 · 星云',
    FOCUS: '捏合 · 看照片',
};

// 连续出错多少帧才提示用户（偶发单帧失败不值得打扰）
const ERROR_LIMIT = 30;

let handLandmarker = null;
let video = null;
let lastVideoTime = -1;
let consecutiveErrors = 0;
let starting = false;

const BOOT_TIME = Date.now();
let predictBound = false;      // 一个 stream 只能绑一次 predictWebcam
let deniedByUser = false;      // 浏览器/用户明确拒绝后，不再无声重试
let camRetryTimer = null;
let camRetryCount = 0;
let modelTries = 0;
let watched = false;

/** 摄像头是否真的已经在出画面（语音之外的唯一判据）。 */
export function isGestureOn() {
    return !!(video && video.srcObject);
}

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
    armAutoWatch();
    // 点「开启摄像头」重试时可能连点，别同时起两次 getUserMedia
    if (starting) return false;
    starting = true;
    try {
        return await start();
    } finally {
        starting = false;
    }
}

async function start() {
    video = video || document.getElementById('webcam');

    // ?nocam=1：调试或投屏时彻底关掉摄像头
    if (new URLSearchParams(location.search).get('nocam') === '1') {
        showCamOff('手势已关闭 · 鼠标仍可操作', false);
        return false;
    }

    /*
     * 顺序是重点：先开摄像头，再加载模型。
     * 旧版先等模型（wasm 走 CDN，国内几 MB 常常二十几秒），模型没下来就永远
     * 走不到 getUserMedia —— 用户那边看到的就成了「摄像头打开失败」。
     */
    if (!(await openCamera())) return false;

    await loadModel();
    return true;
}

/* ==================== 摄像头 ==================== */

async function openCamera() {
    if (isGestureOn()) return true;

    if (!navigator.mediaDevices?.getUserMedia) {
        showCamOff('当前浏览器不支持摄像头', false);
        return false;
    }
    if (!window.isSecureContext) {
        showCamOff('要用 https 链接打开才能开摄像头', false);
        return false;
    }

    setStatus('正在打开摄像头…');

    // 先用带方向/分辨率的约束，不行再退回最宽松的 video:true
    const tries = [
        { video: { facingMode: 'user', width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } }, audio: false },
        { video: true, audio: false },
    ];

    let lastErr = null;
    for (const constraints of tries) {
        try {
            // 浏览器弹了授权框但用户一直没点，getUserMedia 会一直挂着 ——
            // 4 秒后把状态改成「等你点允许」，免得面板停在「正在打开摄像头」像个死穴
            const waiting = setTimeout(() => {
                if (!isGestureOn()) setStatus('等待浏览器允许使用摄像头…');
            }, 4000);
            let stream;
            try {
                stream = await navigator.mediaDevices.getUserMedia(constraints);
            } finally {
                clearTimeout(waiting);
            }
            video.srcObject = stream;
            try { await video.play(); } catch (e) { /* 自动播放被拦时下面 playing 事件还会来 */ }
            // 这里曾经只在 loadeddata 上挂一次 predictWebcam：可 await play() 之后
            // loadeddata 往往已经错过了，识别循环再也起不来 —— 画面能动、手势全无反应。
            // 现在直接起循环（循环内部自己等 readyState），并额外挂 playing 兜底。
            startPredictLoop();
            if (!predictBound) {
                predictBound = true;
                video.addEventListener('playing', startPredictLoop);
            }
            showCamOff(null);
            setStatus('摄像头已开启 · 伸手试试');
            deniedByUser = false;
            camRetryCount = 0;
            return true;
        } catch (err) {
            lastErr = err;
            // 权限类 / 设备不存在，换约束也没用
            if (err && ['NotAllowedError', 'SecurityError', 'NotSupportedError', 'NotFoundError', 'DevicesNotFoundError'].includes(err.name)) break;
        }
    }

    handleCameraError(lastErr);
    return false;
}

function handleCameraError(err) {
    const name = err?.name || '';
    const inApp = /MicroMessenger|QQ\/|Weibo|AlipayClient|DingTalk|Feishu|Lark/i.test(navigator.userAgent);

    if (inApp) {
        // 微信/QQ 内置浏览器基本拿不到摄像头，只能引导去系统浏览器
        showCamOff('微信内开不了摄像头 · 点右上角 ··· 用浏览器打开', true);
        return;
    }
    if (name === 'NotAllowedError' || name === 'SecurityError') {
        deniedByUser = true;
        showCamOff('摄像头被拦了 · 点地址栏的相机图标允许后再点这里', true);
        return;
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
        showCamOff('没找到摄像头设备', true);
        return;
    }
    if (name === 'NotReadableError' || name === 'TrackStartError' || name === 'AbortError') {
        // 常见于别的 App 正占着摄像头，过几秒通常就释放了 —— 自动再试
        showCamOff('摄像头被占用 · 正在自动重试…', true);
        scheduleCamRetry(2500);
        return;
    }
    showCamOff('摄像头没打开 · 点这里重试', true);
}

function scheduleCamRetry(ms) {
    if (camRetryTimer || camRetryCount >= 4) return;
    camRetryTimer = setTimeout(() => {
        camRetryTimer = null;
        camRetryCount++;
        initGestures();
    }, ms);
}

/**
 * 自动重开的触发点，目标是「只要不是用户自己拒绝，就不用动手」：
 * 首次触摸（iOS 要求授权发生在用户手势里）、切回前台、以及隔几秒的兜底探测。
 */
function armAutoWatch() {
    if (watched) return;
    watched = true;

    const kick = () => {
        if (!isGestureOn() && !deniedByUser && !starting) {
            camRetryCount = 0;
            initGestures();
        }
    };
    document.addEventListener('pointerdown', kick, { once: true, passive: true });
    document.addEventListener('touchstart', kick, { once: true, passive: true });
    document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible') kick();
    });

    const timer = setInterval(() => {
        if (isGestureOn() || deniedByUser) return;
        if (Date.now() - BOOT_TIME > 10 * 60 * 1000) { clearInterval(timer); return; }
        if (!starting) initGestures();
    }, 6000);
}

/* ==================== 模型 ==================== */

async function loadModel() {
    if (handLandmarker) return true;

    try {
        setStatus('摄像头已开 · 正在加载手势模型…');
        let vision = null;
        for (const base of WASM_MIRRORS) {
            try {
                vision = await withTimeout(FilesetResolver.forVisionTasks(base), 15000);
                break;
            } catch (e) {
                console.warn('[tree] wasm 源不可用，换下一个', base, e);
            }
        }
        if (!vision) throw new Error('wasm load failed');

        // GPU delegate 在部分安卓 / 老 iPad 上会直接创建失败（没有 WebGL2 或
        // 显存不足），这时退回 CPU 只是慢一点，但手势还能用 —— 不能就这么放弃。
        for (const delegate of ['GPU', 'CPU']) {
            try {
                handLandmarker = await withTimeout(
                    HandLandmarker.createFromOptions(vision, {
                        baseOptions: { modelAssetPath: MODEL_PATH, delegate },
                        runningMode: 'VIDEO',
                        numHands: 1,
                    }),
                    40000
                );
                break;
            } catch (e) {
                console.warn(`[tree] ${delegate} delegate 初始化失败`, e);
            }
        }
        if (!handLandmarker) throw new Error('landmarker init failed');

        setStatus('手势已就绪 · 伸手试试');
        startPredictLoop();
        return true;
    } catch (err) {
        modelTries++;
        console.warn('[tree] 手势模型加载失败，画面照常可用', err);
        // 画面已经在了，模型可以慢慢补：自动再试两次，之后靠点屏幕重试
        setStatus(modelTries < 3 ? '手势模型加载中 · 稍等' : '手势模型没加载上 · 点屏幕重试');
        if (modelTries < 3) setTimeout(() => { if (!handLandmarker) initGestures(); }, 8000);
        return false;
    }
}

/** 给可能永远不 resolve 的 Promise 加个上限，避免一直停在"正在加载" */
function withTimeout(promise, ms) {
    return new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`timeout ${ms}ms`)), ms);
        promise.then(
            (v) => { clearTimeout(timer); resolve(v); },
            (e) => { clearTimeout(timer); reject(e); }
        );
    });
}

/**
 * 手势面板的两种状态：正常（小窗预览）和「关掉了」（说清楚原因 + 提供重试）。
 * 旧版本失败时直接把整个面板 display:none —— 用户只会觉得「没有手势」，
 * 既不知道发生了什么，也没有任何入口可以重新打开摄像头。
 */
function showCamOff(message, withRetry) {
    const wrapper = document.getElementById('webcam-wrapper');
    if (!wrapper) return;

    if (message === null) {
        wrapper.classList.remove('cam-off');
        const btn = document.getElementById('cam-retry');
        if (btn) btn.hidden = true;
        return;
    }

    wrapper.classList.add('cam-off');
    const btn = document.getElementById('cam-retry');
    if (btn) btn.hidden = !withRetry;
    setStatus(message);
}

let loopStarted = false;

/** 只起一条 rAF 循环；重复调用安全（摄像头重连时不会叠出第二条）。 */
function startPredictLoop() {
    if (loopStarted) return;
    loopStarted = true;
    requestAnimationFrame(predictWebcam);
}

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    // readyState < 2（还没拿到画面数据）时别喂给 detectForVideo，否则每帧都抛错
    if (!handLandmarker || !video || video.readyState < 2) return;
    if (video.currentTime === lastVideoTime) return;
    lastVideoTime = video.currentTime;

    try {
        processGestures(handLandmarker.detectForVideo(video, performance.now()));
    } catch (err) {
        // 偶发一帧失败无所谓，下一帧再来；连续失败才值得提醒
        if (++consecutiveErrors === ERROR_LIMIT) {
            console.warn(`[tree] 手势识别连续 ${ERROR_LIMIT} 帧出错，已降级为鼠标操作`, err);
            setStatus('手势识别异常 · 鼠标仍可操作');
        }
        return;
    }

    consecutiveErrors = 0;
}

/**
 * 用「相对比例」而非绝对像素距离判定手势，
 * 这样手离摄像头远近不同也能稳定识别。
 */
function processGestures(result) {
    if (!result.landmarks?.length) {
        STATE.hand.detected = false;
        setStatus('未检测到手 · 试试握拳');
        setDebug('—');
        return;
    }

    const lm = result.landmarks[0];
    const wrist = lm[0];
    const middleMCP = lm[9];   // 中指指根

    // 以「手腕→中指指根」为基准长度，抵消远近带来的尺度差异。
    // 这道门槛必须在写 STATE.hand 之前：手太小说明人离得很远或识别不稳，
    // 此时的坐标抖得厉害，一旦写进去就会直接甩动 SCATTER 模式下的视角。
    const handSize = Math.hypot(middleMCP.x - wrist.x, middleMCP.y - wrist.y);
    if (handSize < CONFIG.gestures.minHandSize) {
        STATE.hand.detected = false;
        return;
    }

    STATE.hand.detected = true;

    // 取负号做镜像：预览画面用 CSS scaleX(-1) 翻转过（照镜子的直觉），
    // 而 MediaPipe 给的是未翻转的原始坐标。不翻的话，用户看着预览里手往右移，
    // 树却往反方向转 —— 画面和操作对不上。
    STATE.hand.x = -(middleMCP.x - 0.5) * 2;
    STATE.hand.y = (middleMCP.y - 0.5) * 2;

    const tips = [lm[8], lm[12], lm[16], lm[20]];
    const avgTipDist =
        tips.reduce((sum, t) => sum + Math.hypot(t.x - wrist.x, t.y - wrist.y), 0) / tips.length;

    const extensionRatio = avgTipDist / handSize;
    const pinchRatio = Math.hypot(lm[4].x - lm[8].x, lm[4].y - lm[8].y) / handSize;

    setDebug(
        `size ${handSize.toFixed(3)} · ext ${extensionRatio.toFixed(2)} · pinch ${pinchRatio.toFixed(2)}`
    );

    const g = CONFIG.gestures;

    // 先判握拳：否则大拇指贴近食指时会被误判成「捏合」
    if (extensionRatio < g.fistExtensionRatio) {
        STATE.mode = 'TREE';
        STATE.focusTarget = null;
    } else if (pinchRatio < g.pinchRatio) {
        if (STATE.mode !== 'FOCUS') {
            STATE.mode = 'FOCUS';
            const photos = particleSystem.filter((p) => p.type === 'PHOTO');
            STATE.focusTarget = photos.length
                ? photos[Math.floor(Math.random() * photos.length)].mesh
                : null;
        }
    } else if (extensionRatio > g.openExtensionRatio) {
        STATE.mode = 'SCATTER';
        STATE.focusTarget = null;
    }

    setStatus(MODE_LABEL[STATE.mode] ?? STATE.mode);
}
