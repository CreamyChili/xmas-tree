/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE } from './config.js?v=18';
import { handleImageUpload } from './photos.js?v=18';
import { saveImage } from './capture.js?v=18';
import { isDemoMode } from './demo.js?v=18';
import { playLetterCue } from './audio.js?v=18';

const SEEN_KEY = 'grand-luxury-tree:onboarded';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;
let onboardingClosed = null;
let giftEl = null;
let pendingStart = null;

/**
 * 开场前的仪式：先亮一句"有一颗圣诞树送给你"，点「点亮」才开演。
 * 礼物弹窗优先于手势引导 —— 送礼这件事不需要先讲操作。
 */
export function whenOnboardingClosed(cb) {
    if (giftEl && !giftEl.hidden) {
        pendingStart = cb;
        return;
    }
    if (!onboardingEl || onboardingEl.hidden) {
        cb();
        return;
    }
    onboardingClosed = cb;
}

export function initUI() {
    statusEl = document.getElementById('status-info');
    debugEl = document.getElementById('debug-info');
    onboardingEl = document.getElementById('onboarding');

    document.getElementById('file-input').addEventListener('change', handleImageUpload);
    document.getElementById('folder-input').addEventListener('change', handleImageUpload);
    document.getElementById('save-btn').addEventListener('click', onSave);
    document.getElementById('help-btn').addEventListener('click', () => toggleOnboarding(true));
    document.getElementById('onboarding-close').addEventListener('click', () => toggleOnboarding(false));

    window.addEventListener('keydown', onKeyDown);

    // 面板上的「开启摄像头」：用户点了才重试，iOS 上这一次点击就是授权所需的用户手势
    const camRetry = document.getElementById('cam-retry');
    if (camRetry) {
        camRetry.addEventListener('click', (e) => {
            e.stopPropagation();
            camRetry.hidden = true;
            setStatus('正在开启摄像头…');
            window.dispatchEvent(new CustomEvent('tree:cam-retry'));
        });
    }

    giftEl = document.getElementById('gift-intro');
    const giftBtn = document.getElementById('gift-start');
    if (giftBtn) giftBtn.addEventListener('click', onGiftStart);

    if (!isDemoMode() && !hasSeenOnboarding() && !giftEl) toggleOnboarding(true);
}

/* ---------- 开场仪式 ---------- */

function onGiftStart() {
    if (!giftEl) return;

    giftEl.classList.add('is-closing');
    // 淡出期间先把动画留着，等透明度走完再彻底摘掉
    setTimeout(() => {
        if (!giftEl) return;
        giftEl.hidden = true;
        giftEl.style.display = 'none';
    }, 640);

    const cb = pendingStart;
    pendingStart = null;
    if (cb) cb();
}

/* ---------- 首次引导 ---------- */

function hasSeenOnboarding() {
    // 隐私模式下 localStorage 会直接抛异常，读不到就当没看过，无伤大雅
    try {
        return localStorage.getItem(SEEN_KEY) === '1';
    } catch {
        return false;
    }
}

function toggleOnboarding(show) {
    if (!onboardingEl) return;
    onboardingEl.hidden = !show;

    if (show) return;
    try {
        localStorage.setItem(SEEN_KEY, '1');
    } catch {
        // 存不下就算了，下次再弹一遍也不是什么大问题
    }

    if (onboardingClosed) {
        const cb = onboardingClosed;
        onboardingClosed = null;
        cb();
    }
}

/* ---------- 保存图片 ---------- */

async function onSave(e) {
    const btn = e.currentTarget;
    const label = btn.textContent;
    btn.disabled = true;
    btn.textContent = 'Saving…';

    try {
        const ok = await saveImage();
        btn.textContent = ok ? 'Saved' : 'Failed';
    } catch (err) {
        console.error('[tree] 保存图片失败', err);
        btn.textContent = 'Failed';
    }

    setTimeout(() => {
        btn.textContent = label;
        btn.disabled = false;
    }, 1600);
}

/* ---------- 快捷键 ---------- */

function onKeyDown(e) {
    // 在输入框里打字时不触发快捷键
    if (e.target instanceof HTMLInputElement) return;
    // 放过一切组合键：Cmd/Ctrl+S 是「保存网页」，不该把树炸开；
    // Cmd+H 是 macOS 的隐藏窗口，Ctrl+D 是加书签，都不该被我们截胡。
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    // 演示模式接管了形态切换，按键掺和进来只会打架
    if (isDemoMode()) return;

    if (e.key === 'Escape') {
        toggleOnboarding(false);
        return;
    }

    switch (e.key.toLowerCase()) {
        case 'h':
            // 隐藏全部 UI，方便截图 / 录屏当壁纸
            document.body.classList.toggle('ui-hidden-all');
            break;
        case 'd':
            // 手势调试数值默认藏起来，需要调阈值时按 D 打开
            document.body.classList.toggle('debug-visible');
            break;
        case 't':
            STATE.mode = 'TREE';
            STATE.focusTarget = null;
            break;
        case 's':
            STATE.mode = 'SCATTER';
            STATE.focusTarget = null;
            break;
    }
}

/* ---------- 状态显示 ---------- */

/** 面向用户的一行提示。 */
export function setStatus(text) {
    if (statusEl) statusEl.textContent = text;
}

/** 手势原始数值，只有按过 D 才可见。 */
export function setDebug(text) {
    if (debugEl) debugEl.textContent = text;
}

export function hideLoader() {
    const loader = document.getElementById('loader');
    if (!loader) return;
    loader.style.opacity = '0';
    setTimeout(() => loader.remove(), 800);
}

/* ---------- 信件逐字浮现 ---------- */

let letterStarted = false;

/**
 * 树顶星芒亮起之后调用：标题和整封信按字依次浮现。
 *
 * 把每行文字拆成一个个 span，再统一加上 is-in 类，靠 CSS 的 transition-delay
 * 错峰 —— 比用 JS 定时器逐个改样式省事，也不会在掉帧时错位。
 * 节奏是"先整行标题，再一句一句往下写"，每个字之间拉开 0.05~0.07 秒，
 * 慢到肉眼能看清是一笔一笔写出来的，而不是整块同时亮起。
 */
export function startLetter() {
    if (letterStarted) return;
    letterStarted = true;

    const note = document.getElementById('love-note');
    const title = document.querySelector('#ui-layer h1');
    if (!note || !title) return;

    document.body.classList.add('letter-in');
    playLetterCue();

    splitIntoChars(title, true);   // 标题拆到单个字母，才有逐字浮现的感觉
    splitIntoChars(note);          // 信里的英文单词不拆开，免得断行难看

    // 关键一步：先把拆好的字按 opacity:0 渲染一帧，再挂 is-in。
    // 如果在同一个任务里拆字 + 加类，浏览器还没算过初始样式，没有「起始值」，
    // transition 就不会跑 —— 结果是所有字「啪」地同时出现，等于没有逐字浮现。
    void note.offsetWidth;

    requestAnimationFrame(() => {
        requestAnimationFrame(() => applyReveal(title, note));
    });
}

/** 给每个字排出上场时间，然后统一点亮 */
function applyReveal(title, note) {
    const titleChars = Array.from(title.querySelectorAll('.reveal-char'));
    const noteChars = Array.from(note.querySelectorAll('.reveal-char'));

    // 标题先来，一个字 0.055 秒：比"逐字"快一点，避免长时间半透明叠在一起像重影
    const TITLE_START = 0.15;
    const TITLE_STEP = 0.055;
    titleChars.forEach((el, i) => {
        el.style.transitionDelay = `${(TITLE_START + i * TITLE_STEP).toFixed(3)}s`;
        el.classList.add('is-in');
    });

    // 信紧跟其后，一个字 0.045 秒，标点稍微快一点，读起来有呼吸
    const noteStart = TITLE_START + titleChars.length * TITLE_STEP + 0.3;
    let t = noteStart;
    noteChars.forEach((el) => {
        el.style.transitionDelay = `${t.toFixed(3)}s`;
        el.classList.add('is-in');
        t += /[，。！、：；,.!?]/.test(el.textContent) ? 0.025 : 0.045;
    });

    const all = titleChars.concat(noteChars);

    // 字全部亮完之后解除 will-change，别一直占着合成层
    setTimeout(() => all.forEach((el) => { el.style.willChange = 'auto'; }), (t + 1.4) * 1000);
}

/** 中文一个字一个 span；英文默认按单词整块，标题可以按字母逐字 */
function splitIntoChars(root, perLetter = false) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);

    textNodes.forEach((node) => {
        const text = node.nodeValue;
        if (!text || !text.trim()) return;

        const frag = document.createDocumentFragment();
        const push = (str) => {
            if (!str) return;
            if (/^\s+$/.test(str)) {
                frag.appendChild(document.createTextNode(' '));
                return;
            }
            const span = document.createElement('span');
            span.className = 'reveal-char';
            span.textContent = str;
            frag.appendChild(span);
        };

        if (perLetter) {
            // 标题：一个字母一个 span，"Merry Christmas" 才能一个字一个字亮起来
            Array.from(text).forEach((ch) => push(ch));
        } else {
            // 信里的英文单词整块一个 span（2026、Christmas 不被拆到两行）
            let buf = '';
            for (const ch of text) {
                if (/[A-Za-z0-9'’]/.test(ch)) {
                    buf += ch;
                } else {
                    push(buf);
                    buf = '';
                    push(ch);
                }
            }
            push(buf);
        }

        node.parentNode.replaceChild(frag, node);
    });
}
