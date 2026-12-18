/**
 * MediaPipe 手势识别。
 *
 * 设计前提：这一整块都是「锦上添花」。没有摄像头、用户拒绝授权、CDN 连不上，
 * 都只会让手势失效，绝不能影响 3D 场景的渲染 —— 旧版本把 `await initMediaPipe()`
 * 放在 init() 里且没有兜底，模型下载一失败就永远停在 loading 界面。
 */
import { FilesetResolver, HandLandmarker } from '@mediapipe/tasks-vision';
import { CONFIG, STATE } from './config.js?v=18';
import { particleSystem } from './particle.js?v=18';
import { setStatus, setDebug } from './ui.js?v=18';

const WASM_PATH = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.3/wasm';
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

/** 摄像头是否真的已经在出画面（语音之外的唯一判据）。 */
export function isGestureOn() {
    return !!(video && video.srcObject);
}

/** @returns {Promise<boolean>} 手势是否成功启用 */
export async function initGestures() {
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

    if (!handLandmarker) {
        setStatus('正在加载手势模型…');
        try {
            // 手机流量下这个模型有几 MB，卡住不动的话用户只会看到一句"正在加载"，
            // 所以给个上限：超过 22 秒就当失败，露出重试按钮
            const vision = await withTimeout(FilesetResolver.forVisionTasks(WASM_PATH), 22000);
            handLandmarker = await withTimeout(
                HandLandmarker.createFromOptions(vision, {
                    baseOptions: { modelAssetPath: MODEL_PATH, delegate: 'GPU' },
                    runningMode: 'VIDEO',
                    numHands: 1,
                }),
                22000
            );
        } catch (err) {
            console.warn('[tree] 手势模型加载失败，仅鼠标模式可用', err);
            showCamOff('手势模型加载失败 · 点按钮重试', true);
            return false;
        }
    }

    if (!navigator.mediaDevices?.getUserMedia) {
        showCamOff('当前浏览器不支持摄像头', false);
        return false;
    }

    try {
        const stream = await navigator.mediaDevices.getUserMedia({
            video: { width: { ideal: 640 }, height: { ideal: 480 }, frameRate: { ideal: 30 } },
        });
        video.srcObject = stream;
        video.addEventListener('loadeddata', predictWebcam, { once: true });
        showCamOff(null);
        setStatus('摄像头已开启，伸手试试');
        return true;
    } catch (err) {
        // iOS / 微信里常见：没点过授权、或者上次点了「拒绝」，这里给个能重试的按钮
        console.warn('[tree] 摄像头不可用', err);
        showCamOff('点一下，开启手势', true);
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

function predictWebcam() {
    // rAF 必须排在最前：一旦 detectForVideo 抛错（video 尚未就绪、GPU 上下文
    // 丢失、ROI 异常），循环就再也排不上队，手势会在余下的整个会话里静默失效。
    requestAnimationFrame(predictWebcam);

    if (!handLandmarker || video.currentTime === lastVideoTime) return;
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
