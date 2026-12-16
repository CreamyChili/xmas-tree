/**
 * 界面：加载遮罩、上传按钮、首次引导、保存图片、快捷键、状态条。
 */
import { STATE } from './config.js';
import { handleImageUpload } from './photos.js';
import { saveImage } from './capture.js';
import { isDemoMode } from './demo.js';

const SEEN_KEY = 'grand-luxury-tree:onboarded';

let statusEl = null;
let debugEl = null;
let onboardingEl = null;
let onboardingClosed = null;

/**
 * 首次引导关掉之后再放开场动画。
 * 反过来的话，那封信和整段礼盒长镜头全都被引导弹窗挡在后面，
 * 用户点了「开始」，好戏已经演完了。
 */
export function whenOnboardingClosed(cb) {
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

    if (!isDemoMode() && !hasSeenOnboarding()) toggleOnboarding(true);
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
 */
export function startLetter() {
    if (letterStarted) return;
    letterStarted = true;

    const note = document.getElementById('love-note');
    const title = document.querySelector('#ui-layer h1');
    if (!note || !title) return;

    document.body.classList.add('letter-in');

    const targets = [title, note].filter(Boolean);
    targets.forEach(splitIntoChars);

    const chars = Array.from(document.querySelectorAll('.reveal-char'));
    chars.forEach((el, i) => {
        el.style.transitionDelay = `${Math.min(i * 0.03, 2.6).toFixed(3)}s`;
        el.classList.add('is-in');
    });

    // 字全部亮完之后解除 will-change，别一直占着合成层
    setTimeout(() => chars.forEach((el) => { el.style.willChange = 'auto'; }), 5200);
}

function splitIntoChars(root) {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const textNodes = [];
    while (walker.nextNode()) textNodes.push(walker.currentNode);

    textNodes.forEach((node) => {
        const text = node.nodeValue;
        if (!text || !text.trim()) return;

        const frag = document.createDocumentFragment();
        for (const ch of text) {
            if (ch === ' ') {
                frag.appendChild(document.createTextNode(' '));
                continue;
            }
            const span = document.createElement('span');
            span.className = 'reveal-char';
            span.textContent = ch;
            frag.appendChild(span);
        }
        node.parentNode.replaceChild(frag, node);
    });
}
