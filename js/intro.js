/**
 * 开场长镜头：礼盒浮现 → 掀盖透光 → 蓄光 → 喷发 → 螺旋上升 → 收束成树 → 点亮树顶。
 *
 * 这里只负责三件事：
 *   1. 用一条全局时间轴推进整段动画；
 *   2. 给每颗粒子算出「此刻应该在哪」；
 *   3. 驱动礼盒、盒盖、内部光晕和树顶星星。
 *
 * 粒子的位置仍然由 particle.js 写进各自的 holder / InstancedMesh，
 * 这样 2300 颗粒子依旧只有个位数 draw call。
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js';
import { mainGroup } from './scene.js';
import { createGlowTexture } from './utils.js';

/** 礼盒停在树根的高度上，开场时略微偏上，让它在画面中下部而不是贴着屏幕底 */
const BOX_Y = -2.6;
const BOX_CENTER = new THREE.Vector3(0, BOX_Y + 0.3, 0);

/** 螺旋收口的高度：树顶稍下方，之后由收束阶段撒成树冠 */
const APEX_Y = 11.2;

/** 礼盒整体放大一点，才能在一整屏里当主角 */
const BOX_SCALE = 2.2;

const clamp01 = (v) => (v < 0 ? 0 : v > 1 ? 1 : v);
const easeOutCubic = (u) => 1 - Math.pow(1 - u, 3);
const easeInCubic = (u) => u * u * u;
const easeInOutSine = (u) => -(Math.cos(Math.PI * u) - 1) / 2;
const easeOutBack = (u) => 1 + 2.2 * Math.pow(u - 1, 3) + 1.2 * Math.pow(u - 1, 2);

/** 各阶段的时间区间，buildSchedule() 里按 config 累加出来 */
export const PHASES = {};

let time = 0;
let boxGroup = null;
let lid = null;
let boxMats = [];
let innerGlow = null;
let burstGlow = null;
let innerLight = null;
let starMesh = null;
let onFinish = null;
let finished = false;
let started = false;

const paths = new WeakMap();
const _v = new THREE.Vector3();
const _burstPoint = new THREE.Vector3();
const _helixEnd = new THREE.Vector3();

function buildSchedule() {
    const T = CONFIG.intro;
    let t = 0;
    const step = (dur) => {
        const from = t;
        t += dur;
        return [from, t];
    };

    PHASES.boxIn = step(T.boxIn);
    PHASES.open = step(T.open);
    PHASES.charge = step(T.charge);
    PHASES.burst = step(T.burst);
    PHASES.spiral = step(T.spiral);
    PHASES.converge = step(T.converge);
    PHASES.star = step(T.star);
    PHASES.total = t;
}

/** 每颗粒子一套固定的随机参数，按 Object3D 的 id 播撒，刷新前后一致。 */
function mulberry32(seed) {
    let a = seed >>> 0;
    return function random() {
        a = (a + 0x6d2b79f5) >>> 0;
        let t = a;
        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
        return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
}

function pathFor(p) {
    const cached = paths.get(p);
    if (cached) return cached;

    const rnd = mulberry32((p.mesh.id * 2654435761 + 1013904223) >>> 0);

    const offAngle = rnd() * Math.PI * 2;
    const offRadius = 0.12 + rnd() * 0.45;
    const boxOff = new THREE.Vector3(
        Math.cos(offAngle) * offRadius,
        (rnd() - 0.5) * 0.85,
        Math.sin(offAngle) * offRadius
    );

    // 喷发方向：整体向上偏，避免粒子糊成一圈
    const dirAngle = rnd() * Math.PI * 2;
    const tilt = 0.55 + rnd() * 0.7;   // 0.55~1.25 弧度，越高越直立
    const dir = new THREE.Vector3(
        Math.cos(dirAngle) * Math.cos(tilt),
        Math.sin(tilt),
        Math.sin(dirAngle) * Math.cos(tilt)
    ).normalize();

    const data = {
        boxOff,
        dir,
        burstLen: 2.0 + rnd() * 3.4,
        spin: 1.1 + rnd() * 1.2,          // 螺旋圈数
        radiusMid: 5.2 + rnd() * 1.6,     // 旋臂中段鼓出的半径
        radiusEnd: 0.7 + rnd() * 0.9,     // 树顶附近收成细腰
        apexY: APEX_Y - rnd() * 1.6,      // 各自的到达高度，错开一点才不会挤成一圈
        // 负延迟：这颗粒子比时间轴慢一拍。几千颗粒子错峰排开，
        // 任何一瞬间都有一整段弧线在空中，才看得出"螺旋光带"而不是一道环。
        delay: -rnd() * CONFIG.intro.trail,
    };

    paths.set(p, data);
    return data;
}

export function initIntro({ star, onDone }) {
    buildSchedule();
    starMesh = star;
    onFinish = onDone;

    if (starMesh) {
        starMesh.visible = false;
        starMesh.scale.setScalar(0.001);
    }

    boxGroup = createGiftBox();
    mainGroup.add(boxGroup);

    STATE.introPlaying = true;
}

/** 真正开演。initIntro 只是把礼盒摆好，等首次引导关掉再从这里拨动时间轴 */
export function startIntro() {
    if (finished) return;
    started = true;
    time = 0;
}

/** 供 main.js 判断是否要拦下形态切换 */
export function isIntroPlaying() {
    return !finished && time < PHASES.total;
}

export function introTime() {
    return time;
}

/** 树底星盘、背景光晕按这个进度淡入，避免开场就抢戏 */
export function revealProgress() {
    if (!PHASES.converge) return 1;
    return clamp01((time - PHASES.converge[0]) / (PHASES.converge[1] - PHASES.converge[0] + 0.8));
}

/** 跳过：直接把时间推到片尾，下一次 update 收尾 */
export function skipIntro() {
    if (finished) return;
    time = PHASES.total - 0.02;
}

/** 给 particle.js 用：这颗粒子此刻的位置。 */
export function introTarget(p, out) {
    const d = pathFor(p);
    const t = time - d.delay;

    // 1) 盒内蓄光：先待在盒子里，蓄光阶段向中心收一点
    if (t <= PHASES.charge[1]) {
        const k = clamp01((t - PHASES.charge[0]) / CONFIG.intro.charge);
        out.copy(BOX_CENTER).addScaledVector(d.boxOff, 1 - 0.6 * easeInCubic(k));
        return out;
    }

    // 2) 喷发：沿各自方向冲出盒口
    if (t <= PHASES.burst[1]) {
        const u = clamp01((t - PHASES.burst[0]) / CONFIG.intro.burst);
        const e = easeOutCubic(u);
        out.copy(BOX_CENTER).addScaledVector(d.dir, d.burstLen * e);
        out.y += e * 2.2;
        return out;
    }

    // 喷发终点，接下来的螺旋从这里接着走
    _burstPoint.copy(BOX_CENTER).addScaledVector(d.dir, d.burstLen);
    _burstPoint.y += 1.2;

    const rB = Math.hypot(_burstPoint.x, _burstPoint.z) || 0.001;
    const aB = Math.atan2(_burstPoint.z, _burstPoint.x);

    // 3) 螺旋：从中段鼓出的旋臂一路收紧到树顶细腰，像一股上升的光带
    if (t <= PHASES.spiral[1]) {
        const u = clamp01((t - PHASES.spiral[0]) / CONFIG.intro.spiral);
        const angle = aB + d.spin * Math.PI * 2 * u;

        const bulge = easeOutCubic(clamp01(u / 0.42));
        const squeeze = easeInOutSine(clamp01((u - 0.42) / 0.58));
        const radius = THREE.MathUtils.lerp(
            THREE.MathUtils.lerp(rB, d.radiusMid, bulge),
            d.radiusEnd,
            squeeze
        );

        out.set(
            Math.cos(angle) * radius,
            THREE.MathUtils.lerp(_burstPoint.y, d.apexY, easeOutCubic(u)),
            Math.sin(angle) * radius
        );
        return out;
    }

    // 螺旋终点（u = 1 时的解析解），收束阶段从这里出发
    const angleEnd = aB + d.spin * Math.PI * 2;
    _helixEnd.set(Math.cos(angleEnd) * d.radiusEnd, d.apexY, Math.sin(angleEnd) * d.radiusEnd);

    // 4) 收束：绕轴转着撒开，从上往下落到各自的位置
    if (t <= PHASES.converge[1]) {
        const u = clamp01((t - PHASES.converge[0]) / CONFIG.intro.converge);
        const e = easeOutCubic(u);

        // 极坐标插值，而不是直线插值：粒子是「转着散开」的，
        // 直线插值会让同一角度的粒子排成两条笔直的斜柱，看着像树被劈成两半。
        const r1 = Math.hypot(p.posTree.x, p.posTree.z) || 0.001;
        const a1 = Math.atan2(p.posTree.z, p.posTree.x);
        let da = a1 - angleEnd;
        da = Math.atan2(Math.sin(da), Math.cos(da)); // 取最短转向

        const angle = angleEnd + da * e;
        const radius = THREE.MathUtils.lerp(d.radiusEnd, r1, e) + Math.sin(Math.PI * u) * 1.6;
        const y = THREE.MathUtils.lerp(d.apexY, p.posTree.y, e) + Math.sin(Math.PI * u) * 1.1;

        out.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
        return out;
    }

    // 5) 归位
    out.copy(p.posTree);
    return out;
}

/** 开场期间粒子的缩放：盒内是微光，喷发后逐渐长回原尺寸。 */
export function introScale(p) {
    const d = pathFor(p);
    const t = time - d.delay;
    const base = p.baseScale;

    if (t <= PHASES.charge[1]) return base * 0.35;
    if (t <= PHASES.burst[1]) return base * (0.35 + 0.6 * easeOutCubic(clamp01((t - PHASES.burst[0]) / CONFIG.intro.burst)));
    return base;
}

export function updateIntro(dt) {
    if (finished || !started) return;

    time += dt;

    animateBox();
    animateStar();

    if (time >= PHASES.total) finish();
}

function finish() {
    finished = true;
    STATE.introPlaying = false;
    STATE.mode = 'TREE';

    if (boxGroup) boxGroup.visible = false;
    if (starMesh) {
        starMesh.visible = true;
        starMesh.scale.setScalar(1);
    }

    if (onFinish) onFinish();
}

/* ---------------- 礼盒 ---------------- */

function createGiftBox() {
    const group = new THREE.Group();
    group.position.set(BOX_CENTER.x, BOX_Y - 1.4, BOX_CENTER.z);
    group.scale.setScalar(0.001);

    boxMats = [];

    const roseMat = new THREE.MeshStandardMaterial({
        color: 0x8e1b3f,
        metalness: 0.45,
        roughness: 0.32,
        emissive: 0x3d0a1c,
        emissiveIntensity: 0.35,
        transparent: true,
        opacity: 1,
    });
    const goldMat = new THREE.MeshStandardMaterial({
        color: CONFIG.colors.champagneGold,
        metalness: 1,
        roughness: 0.18,
        emissive: 0x6a4a10,
        emissiveIntensity: 0.7,
        transparent: true,
        opacity: 1,
    });
    boxMats.push(roseMat, goldMat);

    const body = new THREE.Mesh(new THREE.BoxGeometry(2.6, 1.8, 2.6), roseMat);
    body.position.y = 0.9;
    group.add(body);

    // 盒身的两道金色缎带
    const ribbonA = new THREE.Mesh(new THREE.BoxGeometry(0.36, 1.84, 2.64), goldMat);
    ribbonA.position.y = 0.9;
    group.add(ribbonA);

    const ribbonB = new THREE.Mesh(new THREE.BoxGeometry(2.64, 1.84, 0.36), goldMat);
    ribbonB.position.y = 0.9;
    group.add(ribbonB);

    lid = new THREE.Group();
    lid.position.y = 1.9;
    const lidSlab = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.42, 2.9), roseMat);
    lid.add(lidSlab);
    const lidRibbonA = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.46, 2.94), goldMat);
    const lidRibbonB = new THREE.Mesh(new THREE.BoxGeometry(2.94, 0.46, 0.36), goldMat);
    lid.add(lidRibbonA, lidRibbonB);
    group.add(lid);

    // 盒内的光：一张始终面向镜头的柔光，加一盏点光把盒子内壁照亮
    const glowTex = createGlowTexture();
    innerGlow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: glowTex,
            color: 0xffd8ee,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        })
    );
    innerGlow.position.y = 1.9;
    innerGlow.scale.setScalar(0.6);
    group.add(innerGlow);

    // 喷发瞬间的爆闪光
    burstGlow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: glowTex,
            color: 0xfff2cc,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        })
    );
    burstGlow.position.y = 2.2;
    burstGlow.scale.setScalar(0.5);
    group.add(burstGlow);

    innerLight = new THREE.PointLight(0xffc2e0, 0, 14, 2);
    innerLight.position.y = 1.6;
    group.add(innerLight);

    return group;
}

function animateBox() {
    if (!boxGroup || !boxGroup.visible) return;

    const t = time;

    // 浮现 + 从下方微微升起；停下时留一点侧转，才看得出是立体的盒子而不是一块板
    if (t <= PHASES.boxIn[1]) {
        const u = clamp01((t - PHASES.boxIn[0]) / CONFIG.intro.boxIn);
        const e = easeOutCubic(u);
        boxGroup.scale.setScalar((0.25 + 0.75 * e) * BOX_SCALE);
        boxGroup.position.y = BOX_Y - 1.4 * (1 - e);
        boxGroup.rotation.y = 0.42 + (1 - e) * 0.9;
    }

    // 掀盖：盖子抬起 1.5 并向后仰，盒内光透出来
    const openU = clamp01((t - PHASES.open[0]) / (CONFIG.intro.open + 0.25));
    if (openU > 0 && lid) {
        const e = easeOutCubic(openU);
        lid.position.y = 1.9 + e * 1.55;
        lid.rotation.x = -e * 0.62;
        lid.rotation.z = e * 0.12;
    }

    // 蓄光：光晕越来越亮，点光把盒子内部照亮，盒身自己也透出光
    const chargeU = clamp01((t - PHASES.charge[0]) / (CONFIG.intro.charge + 0.15));
    const burstU = t >= PHASES.burst[0] ? clamp01((t - PHASES.burst[0]) / 0.55) : 0;

    boxMats.forEach((m) => {
        m.emissiveIntensity = 0.35 + chargeU * 1.5 + burstU * 1.6;
    });

    if (innerGlow) {
        innerGlow.material.opacity = Math.min(1, openU * 0.55 + chargeU * 0.95);
        innerGlow.scale.setScalar(0.6 + chargeU * 1.7 + burstU * 2.2);
    }
    if (innerLight) {
        innerLight.intensity = chargeU * 26 + burstU * 60;
    }
    if (burstGlow) {
        // 喷发瞬间闪一下随即收掉
        burstGlow.material.opacity = burstU > 0 ? Math.max(0, 1 - burstU) * 0.9 : 0;
        burstGlow.scale.setScalar(0.5 + burstU * 7);
    }

    // 喷发之后礼盒沉回树根并淡出，把舞台让给树和星盘
    if (t > PHASES.burst[1]) {
        const k = clamp01((t - PHASES.burst[1]) / 1.6);
        boxGroup.position.y = BOX_Y - k * 8.2;
        boxGroup.scale.setScalar((1 - k * 0.55) * BOX_SCALE);
        boxMats.forEach((m) => { m.opacity = 1 - k; });
        if (innerGlow) innerGlow.material.opacity *= 1 - k;
        if (innerLight) innerLight.intensity *= 1 - k;
        if (k >= 1) boxGroup.visible = false;
    }
}

function animateStar() {
    if (!starMesh) return;

    const [from, to] = PHASES.star;
    if (time < from) return;

    const u = clamp01((time - from) / (to - from));
    starMesh.visible = true;
    starMesh.scale.setScalar(0.001 + 0.999 * easeOutBack(u));

    // 刚点亮时先闪一下，再落回常态呼吸
    const flash = Math.max(0, 1 - u * 2.2);
    starMesh.material.emissiveIntensity = 1 + flash * 3.2;
}
