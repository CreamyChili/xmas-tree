/**
 * 入口：按顺序搭好场景，先跑起渲染循环，再去后台加载手势模型。
 *
 * 开场是一段固定分镜的长镜头（礼盒 → 喷发 → 螺旋 → 成树 → 点星），
 * 期间粒子由 intro.js 接管；动画结束、或者用户随手点一下，就交给正常交互。
 */
import { CONFIG, STATE, applyQuality } from './config.js?v=18';
import { initScene, composer, controls, mainGroup, clock } from './scene.js?v=18';
import { createTree, createDust, updateStar, getStar } from './tree.js?v=18';
import { createSnow, updateSnow } from './snow.js?v=18';
import { createGalaxy, updateGalaxy } from './galaxy.js?v=18';
import { createBackdrop, updateBackdrop } from './fireworks.js?v=18';
import { initPhotos, loadInitialPhotos } from './photos.js?v=18';
import { updateParticles } from './particle.js?v=18';
import { initGestures, isGestureOn } from './gestures.js?v=20';
import { initUI, hideLoader, setStatus, startLetter, whenOnboardingClosed } from './ui.js?v=18';
import { initDemo, isDemoMode, updateDemo } from './demo.js?v=18';
import { initIntro, updateIntro, isIntroPlaying, skipIntro, revealProgress, startIntro, introTime } from './intro.js?v=18';
import { initAudio, unlockAudio, updateIntroSound } from './audio.js?v=18';
import { particleSystem } from './particle.js?v=18';

function boot() {
    const tier = applyQuality();
    console.info(
        `[tree] 画质档位：${tier}（装饰物 ${CONFIG.particles.count} / 金尘 ${CONFIG.particles.dustCount} / 雪花 ${CONFIG.particles.snowCount}）` +
        ' · 可用 ?quality=high|medium|low 强制指定'
    );

    // 要在 initUI 之前确定，否则首次引导会盖在演示画面上
    initDemo(pickRandomPhoto);

    initScene();
    createTree();
    createDust();
    createSnow();
    createGalaxy();
    createBackdrop();
    initPhotos();
    initUI();

    // 演示模式要循环跑形态，跳过开场
    if (!isDemoMode()) {
        initIntro({ star: getStar(), onDone: startLetter });
        initAudio();

        // 首次引导还盖在屏幕上时先别开演，等用户点掉再看
        whenOnboardingClosed(() => {
            // 「点亮」那一下就是用户手势，正好用来解锁音频
            unlockAudio();
            startIntro();
            armIntroSkip();

            // iOS 上 getUserMedia 更喜欢发生在用户手势里：启动时那次如果没拿到
            // 摄像头，就借着这一次点击再要一次
            if (!isGestureOn()) window.dispatchEvent(new CustomEvent('tree:cam-retry'));
        });
    } else {
        document.body.classList.add('letter-in');
    }

    // 关键：先让画面动起来再做别的。
    // 旧版本要 await 完 MediaPipe 才调 animate()，模型下载失败就是一片永久黑屏。
    animate();
    hideLoader();

    loadInitialPhotos();

    if (isDemoMode()) return;

    setStatus('正在加载手势模型…');
    initGestures().then((ok) => {
        if (ok) return;
        console.info('[tree] 手势不可用，可用鼠标拖拽旋转、滚轮缩放，T / S 切换形态');
    });
}

/** 用户等不及就点一下：直接跳到片尾 */
function armIntroSkip() {
    const skip = () => {
        if (!isIntroPlaying()) return;
        skipIntro();
    };
    window.addEventListener('pointerdown', skip, { once: true, passive: true });
    window.addEventListener('keydown', skip, { once: true });
}

/** 随机挑一张照片作为 FOCUS 目标。 */
function pickRandomPhoto() {
    const photos = particleSystem.filter((p) => p.type === 'PHOTO');
    return photos.length ? photos[Math.floor(Math.random() * photos.length)].mesh : null;
}

function animate() {
    requestAnimationFrame(animate);

    const dt = Math.min(clock.getDelta(), 0.1); // 切回标签页时 dt 会很大，钳一下防止粒子瞬移

    updateIntro(dt);
    updateIntroSound(introTime(), isIntroPlaying());
    updateDemo(dt, pickRandomPhoto);
    updateRotation(dt);

    // 必须在 updateParticles 之前刷新：FOCUS 模式要把世界坐标换算回 mainGroup
    // 的局部坐标，而 matrixWorld 默认要等到 render() 才更新 —— 那样用的就是上一帧
    // 的朝向，被选中的照片在树旋转时会跟着飘而不是钉在镜头前。
    mainGroup.updateMatrixWorld(true);

    updateParticles(dt, STATE.mode, STATE.focusTarget);
    updateSnow(dt);
    updateGalaxy(dt, revealProgress());
    updateBackdrop(dt);
    updateStar();

    controls.update();
    composer.render();
}

/** 手势散开时由手的位置驱动旋转，否则缓慢自转。 */
function updateRotation(dt) {
    if (STATE.introPlaying) {
        // 开场时镜头纹丝不动，把这棵树「长出来」的过程看清楚
        mainGroup.rotation.y = STATE.rotation.y;
        mainGroup.rotation.x = STATE.rotation.x;
        return;
    }

    if (STATE.mode === 'SCATTER' && STATE.hand.detected) {
        const targetY = STATE.hand.x * Math.PI * 0.9;
        const targetX = STATE.hand.y * Math.PI * 0.25;
        STATE.rotation.y += (targetY - STATE.rotation.y) * 3.0 * dt;
        STATE.rotation.x += (targetX - STATE.rotation.x) * 3.0 * dt;
    } else if (!STATE.userControllingCamera) {
        const spin = STATE.mode === 'TREE' ? 0.3 : 0.1;
        STATE.rotation.y += spin * dt;
        if (STATE.mode === 'TREE') {
            STATE.rotation.x += (0 - STATE.rotation.x) * 2.0 * dt;
        }
    }

    mainGroup.rotation.y = STATE.rotation.y;
    mainGroup.rotation.x = STATE.rotation.x;
}

boot();
