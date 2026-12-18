/**
 * 开场长镜头：
 *   礼盒浮现 → 掀盖透光 → 盒内光点向中心聚拢、亮度攀升 →
 *   星尘飘出盒口、一边上浮一边聚成一颗星尘爱心 → 心成的一刻中心一闪 →
 *   快速炸开、摊平、落下 → 慢慢铺成树底的粉色银河星盘 →
 *   以星盘为底螺旋向上、收成树形 → 点亮树顶。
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
import { CONFIG, STATE } from './config.js?v=18';
import { mainGroup } from './scene.js?v=18';
import { createGlowTexture } from './utils.js?v=18';

/** 礼盒停在树根的高度上，开场时略微偏上，让它在画面中下部而不是贴着屏幕底 */
const BOX_Y = -2.6;
const BOX_CENTER = new THREE.Vector3(0, BOX_Y + 0.3, 0);

/** 爱心的中心高度与大小：整颗心悬在盒口正上方，和礼盒是同一组光 */
const HEART_Y = 7.0;
const HEART_SCALE = 0.19;

/** 星盘躺平的高度，比 galaxy.js 那层光稍微高一点，粒子落地时才不会被它盖住 */
const GALAXY_Y = CONFIG.galaxy.y + 0.7;

/** 螺旋收口的高度：树顶稍下方，之后由收束阶段撒成树冠 */
const APEX_Y = 11.2;

/** 树顶星起飞的位置与起始角度：从星盘外圈斜后方起步，顺时针盘上 2.4 圈 */
const STAR_A0 = -Math.PI * 0.35;
const STAR_R0 = 11;
/** 星星最终悬停的高度，和 tree.js 里 treeHeight/2 + 1.2 保持一致 */
const STAR_Y = CONFIG.particles.treeHeight / 2 + 1.2;

/** 礼盒整体放大一点，才能在一整屏里当主角 */
const BOX_SCALE_BASE = 3.6;

/**
 * 竖屏手机横向视野窄，同一个盒子会占掉大半个屏幕。
 * 按宽高比收一点，让礼盒在手机上也只占画面 ~1/3 宽。
 */
function boxScale() {
    const w = window.innerWidth || 1;
    const h = window.innerHeight || 1;
    const aspect = w / Math.max(1, h);
    const factor = Math.min(1, Math.max(0.5, 1.05 * aspect));
    return BOX_SCALE_BASE * factor;
}

const DECOR_TYPES = new Set(['APPLE']);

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
let lidMats = [];
let innerGlow = null;
let burstGlow = null;
let innerLight = null;
let starMesh = null;
let starHalo = null;
let heartGlow = null;
let onFinish = null;
let finished = false;
let started = false;

const paths = new WeakMap();
const _v = new THREE.Vector3();
const _from = new THREE.Vector3();
const _liftEnd = new THREE.Vector3();
const _helixEnd = new THREE.Vector3();
const _heart = new THREE.Vector3();
const _disc = new THREE.Vector3();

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
    PHASES.heartForm = step(T.heartForm);
    PHASES.burst = step(T.burst);
    PHASES.galaxy = step(T.galaxy);
    PHASES.discHold = step(T.galaxyHold);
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

    // 出盒时的横向散角：光丝从盒口被拉出来，各自走得偏一点
    const dirAngle = rnd() * Math.PI * 2;
    const data = {
        boxOff,
        // 爱心：沿心形曲线排一圈，厚薄和前后错开一点，才有体积感
        heartT: rnd() * Math.PI * 2,
        heartThick: 0.9 + rnd() * 0.16,
        heartZ: (rnd() - 0.5) * 0.55,
        // 一部分粒子不贴在轮廓上，而是散在心形内侧 —— 空心的一圈线看着像记号笔画的，
        // 有实心的星尘垫在里头，才是一颗会发光的、蓬松的心。
        heartFill: rnd(),
        sway: rnd(),
        // 星尘各自绕着中轴轻旋：每颗粒子的旋量和相位都不同，
        // 几千条不一样的螺旋叠起来，才是一片"活的星尘"而不是一条飘带。
        swirl: (rnd() - 0.5) * 3.6,
        phase: rnd() * Math.PI * 2,
        // 星盘：和 galaxy.js 一样分三条旋臂，粒子落点就能和那层光对上
        discR: 3.5 + Math.pow(rnd(), 0.65) * CONFIG.galaxy.radius,
        discArm: Math.floor(rnd() * 3),
        discSpin: 0.5 + rnd() * 0.7,       // 摊平过程中的自转圈数
        discJitter: (rnd() - 0.5) * 0.5,   // 星盘有厚度，不是一张纸
        // 螺旋：上升圈数、树顶附近收成细腰、各自的到达高度
        spin: 1.3 + rnd() * 1.3,
        radiusEnd: 0.7 + rnd() * 0.9,
        apexY: APEX_Y - rnd() * 1.6,
        // 螺旋阶段：粒子直接落到自己的枝位，所以先记下它在树上的相对高度，
        // 越低的枝位越先到 —— 树是从星盘往上"长"出来的，不用再收起来重撒一遍
        spread: rnd(),
        hNorm: Math.min(1, Math.max(0, p.posTree.y / APEX_Y)),
        // 负延迟：这颗粒子比时间轴慢一拍。几千颗粒子错峰排开，
        // 任何一瞬间都有一整段弧线在空中，才看得出"光带"而不是一道环。
        delay: -rnd() * CONFIG.intro.trail,
    };
    data.discAngle =
        (data.discArm / 3) * Math.PI * 2 + data.discR * 0.26 + (rnd() - 0.5) * 0.6;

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
        starHalo = starMesh.children.find((c) => c.isSprite) || null;
        if (starHalo) starHalo.material.opacity = 0;
    }

    boxGroup = createGiftBox();
    // 点「点亮」之前先别露出来：弹窗后面应该只有一片安静的星空
    boxGroup.visible = false;
    mainGroup.add(boxGroup);

    // 爱心炸开时的一下爆闪，位置就在心的中心
    heartGlow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: createGlowTexture(),
            color: 0xffb8dc,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        })
    );
    heartGlow.position.set(0, HEART_Y, 0);
    heartGlow.scale.setScalar(1);
    heartGlow.visible = false;
    mainGroup.add(heartGlow);

    // 树顶星的光迹：一串跟随它位置、逐级变淡的光点，
    // 星星顺时针盘上树的时候拖出一条尾巴，落顶之后由它自己撑住光冠
    starTrail = createStarTrail();
    mainGroup.add(starTrail);

    STATE.introPlaying = true;
}

const TRAIL_COUNT = 22;
let starTrail = null;
const _trailPos = new THREE.Vector3();
const _starPos = new THREE.Vector3();

/** 星星尾迹的采样点：每帧把星的位置塞进队首，越靠后越淡、越小 */
function createStarTrail() {
    const group = new THREE.Group();
    const tex = createGlowTexture();
    for (let i = 0; i < TRAIL_COUNT; i++) {
        const sprite = new THREE.Sprite(
            new THREE.SpriteMaterial({
                map: tex,
                color: 0xffd9a4,
                transparent: true,
                opacity: 0,
                blending: THREE.AdditiveBlending,
                depthWrite: false,
            })
        );
        sprite.visible = false;
        group.add(sprite);
    }
    group.visible = false;
    return group;
}

function updateStarTrail(u, strength) {
    if (!starTrail) return;

    if (!(strength > 0.01) || !(u > 0)) {
        starTrail.visible = false;
        return;
    }

    starTrail.visible = true;
    // 尾迹直接按"星轨解析式"往回算：每一节停在 t 略早一点的位置，
    // 不依赖帧率，快慢机器上都拖出同样的一条连续光尾
    starTrail.children.forEach((sprite, i) => {
        const k = i / (TRAIL_COUNT - 1);
        const ui = u - k * 0.3;
        if (ui <= 0) { sprite.visible = false; return; }
        sprite.visible = true;
        starPathAt(Math.min(1, ui), _trailPos);
        sprite.position.copy(_trailPos);
        sprite.material.opacity = Math.pow(1 - k, 1.8) * 0.95 * strength;
        sprite.scale.setScalar(2.8 - 1.85 * k);
    });
}

/** 星轨：从星盘外圈顺时针盘到树顶，位置只跟进度 u 有关 */
function starPathAt(u, out) {
    const e = easeInOutSine(u);
    const ang = STAR_A0 - Math.PI * 2 * 2.4 * u;
    const rad = THREE.MathUtils.lerp(STAR_R0, 0.45, e);
    out.set(
        Math.cos(ang) * rad,
        THREE.MathUtils.lerp(GALAXY_Y + 1.2, STAR_Y, e),
        Math.sin(ang) * rad
    );
    return out;
}

/** 真正开演。initIntro 只是把礼盒摆好，等首次引导关掉再从这里拨动时间轴 */
export function startIntro() {
    if (finished || started) return;
    started = true;
    time = 0;
    if (boxGroup) boxGroup.visible = true;
}

/** 供 main.js 判断是否要拦下形态切换 */
export function isIntroPlaying() {
    return !finished && time < PHASES.total;
}

export function introTime() {
    return time;
}

/** 树底星盘、背景光晕按这个进度淡入：从爱心炸开那一刻开始，跟着粒子一起落成星盘 */
export function revealProgress() {
    if (!PHASES.galaxy) return 1;
    const start = PHASES.burst[0] + 0.1;
    const span = PHASES.galaxy[1] - start + 0.35;   // 粒子落定那一刻，底下的银河刚好亮满
    return clamp01((time - start) / span);
}

/** 跳过：直接把时间推到片尾，下一次 update 收尾 */
export function skipIntro() {
    if (finished) return;
    time = PHASES.total - 0.02;
}

/**
 * 心形锚点（经典心形参数方程）。
 *
 * s 控制整颗心的大小（0 = 缩成一点），tNow 让心"活着"：每颗粒子自己的呼吸相位
 * 让边缘毛茸茸地起伏，整颗心再极缓地轻摆、绕竖轴微转。
 * 一张正对着镜头、纹丝不动的图形就是"僵"的来源。
 */
function heartAnchor(d, s, cy, tNow, out) {
    if (s <= 0.0001) {
        out.set(0, cy, 0);
        return out;
    }

    const tt = d.heartT;
    const hx = 16 * Math.pow(Math.sin(tt), 3);
    const hy =
        13 * Math.cos(tt) -
        5 * Math.cos(2 * tt) -
        2 * Math.cos(3 * tt) -
        Math.cos(4 * tt);

    // 呼吸：相邻粒子的相位不同，边缘像被微风吹过
    const breathe = 1 + 0.05 * Math.sin(tNow * 2.3 + d.phase * 1.7);
    // 一半贴着轮廓，一半收进内侧当"实心星尘"—— 只有一圈线看着像记号笔画的，
    // 里头垫着松松的星尘，才是一颗蓬松会发光的心。
    const fillK = d.heartFill < 0.45
        ? 0.16 + 0.84 * Math.pow(d.heartFill / 0.45, 0.62)
        : 1;
    const k = HEART_SCALE * d.heartThick * s * breathe * fillK;

    // 星尘的毛边：一部分是固定的、一部分随时间游走，轮廓才不会像一根画出来的线
    const fuzzX = d.boxOff.x * 0.34 + Math.sin(tNow * 3.3 + d.phase * 2.7) * 0.07;
    const fuzzY = d.boxOff.y * 0.3 + Math.cos(tNow * 2.9 + d.phase * 1.9) * 0.07;

    // 整颗心的轻摆与微转（幅度都很小，只在余光里看得出来）
    const sway = Math.sin(tNow * 1.1 + d.phase * 0.25) * 0.16 * s;
    const turn = Math.sin(tNow * 0.75) * 0.16;

    const x0 = hx * k + sway + fuzzX * s;
    const y0 = hy * k + Math.sin(tNow * 1.6 + d.phase * 0.4) * 0.12 * s + fuzzY * s;
    const z0 = d.heartZ * s * 3.6 + Math.cos(tNow * 1.25 + d.phase) * 0.12 * s;

    const cos = Math.cos(turn);
    const sin = Math.sin(turn);

    out.set(
        x0 * cos + z0 * sin,
        cy + y0,
        -x0 * sin + z0 * cos
    );
    return out;
}

/**
 * 每颗粒子的当地时间。
 *
 * 蓄光阶段粒子之间要错开一拍（不然所有粒子同时在同一位置，看着是一坨死光），
 * 但到了画心、落星盘，这种错峰会让画面糊成一团 —— 心还没成形，
 * 跑得快的粒子已经跑去铺星盘了。所以错峰只在蓄光时生效，
 * 之后压缩到原来的 15%，大家基本同步。
 */
function localTime(d) {
    const compress = clamp01((time - PHASES.charge[0]) / Math.max(0.2, CONFIG.intro.charge));
    return time - d.delay * (1 - 0.85 * compress);
}

/**
 * 带阻尼的回弹缓动：落位前轻轻顿一下再收住，比匀速更像星尘被吸过去。
 */
function easeSpring(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const raw = 1 - Math.exp(-5.2 * u) * Math.cos(7 * u);
    return raw / (1 - Math.exp(-5.2) * Math.cos(7));
}

/** 给 particle.js 用：这颗粒子此刻的位置。 */
export function introTarget(p, out) {
    const d = pathFor(p);
    const t = localTime(d);

    // 1) 盒内蓄光：光点在盒里越收越紧，一边收一边抖，亮度一路往上走
    if (t <= PHASES.charge[1]) {
        const k = clamp01((t - PHASES.charge[0]) / CONFIG.intro.charge);
        out.copy(BOX_CENTER).addScaledVector(d.boxOff, 1 - 0.82 * easeInCubic(k));
        out.y += Math.sin(time * 3.1 + d.phase) * 0.07 * (1 - k);
        return out;
    }

    // 2) 星尘聚心：不是一条飘带被"画"上去，而是几千粒星尘各自从盒口飘起来，
    //    一边往上浮、一边绕着中轴轻旋，慢慢认出心形 —— 所以没有公共的弧线。
    if (t <= PHASES.heartForm[1]) {
        const u = clamp01((t - PHASES.heartForm[0]) / CONFIG.intro.heartForm);
        const phi = d.heartT / (Math.PI * 2);       // 0~1，决定它排在心形的哪一段

        // 各自错开出发（沿心形顺序，但错得很少），边缘才不是一条整齐的推进线
        const startAt = phi * 0.2 + d.sway * 0.18;
        const local = clamp01((u - startAt) / 0.66);
        const e = easeInOutSine(local);
        const spring = easeSpring(local);            // 落位时轻轻顿一下、收住

        // 整颗心一边成形、一边从盒口往上浮起来
        const rise = easeInOutSine(u);
        const cy = HEART_Y - 2.6 * (1 - rise);
        const grow = 0.34 + 0.66 * easeOutCubic(u);
        heartAnchor(d, grow, cy, time, _heart);

        // 起点就是蓄光结束时它所在的盒内位置，衔接不会跳
        _from.copy(BOX_CENTER).addScaledVector(d.boxOff, 0.18);

        // 极坐标插值 + 各自不同的旋量：星尘是被"卷"上去的，不是被拽着走一条抛物线
        const r0 = Math.hypot(_from.x, _from.z) || 0.01;
        const a0 = Math.atan2(_from.z, _from.x);
        const r1 = Math.hypot(_heart.x, _heart.z);
        const a1 = Math.atan2(_heart.z, _heart.x);
        let da = a1 - a0;
        da = Math.atan2(Math.sin(da), Math.cos(da));

        const swirl = d.swirl * 0.42;
        const mid = Math.sin(Math.PI * e);
        const ang = a0 + da * spring + swirl * mid;
        const rad = THREE.MathUtils.lerp(r0, r1, spring) * (1 + 0.2 * mid);
        // 高度用"先快后慢"：星尘先从盒口窜出来（不然前半程全被盒身挡住），
        // 后半程再慢慢飘进心形轮廓，一串光丝才有被抽出来的感觉
        const y = THREE.MathUtils.lerp(_from.y, _heart.y, easeOutCubic(local));

        out.set(Math.cos(ang) * rad, y, Math.sin(ang) * rad);

        // 星尘的毛边：飞行中各自抖，快落位时收干净
        const fuzz = Math.sin(Math.PI * local) * (0.16 + 0.26 * d.sway);
        out.x += Math.cos(time * 6.4 + d.phase * 3) * fuzz;
        out.y += Math.sin(time * 5.7 + d.phase * 2) * fuzz;
        out.z += Math.cos(time * 5.2 + d.phase * 5) * fuzz * 1.3;
        return out;
    }

    // 3) 炸开：中心一闪之后，整颗心迅速炸开、摊平、落下
    if (t <= PHASES.burst[1]) {
        const u = clamp01((t - PHASES.burst[0]) / CONFIG.intro.burst);
        const e = easeOutCubic(u);
        heartAnchor(d, 1, HEART_Y, time, _heart);

        // 落点：盘面上方一点，剩下的交给星盘阶段慢慢铺平
        _liftEnd.set(
            Math.cos(d.discAngle) * d.discR * 0.86,
            GALAXY_Y + 1.7 + d.discJitter,
            Math.sin(d.discAngle) * d.discR * 0.86
        );

        out.lerpVectors(_heart, _liftEnd, e);

        // 炸开的那一下先向外推一把、扬起来，再落下
        const bloom = Math.sin(Math.PI * u);
        out.x += bloom * Math.cos(d.discAngle) * 2.8;
        out.z += bloom * Math.sin(d.discAngle) * 2.8;
        out.y += bloom * 2.6;
        return out;
    }

    // 4) 慢慢铺成粉色银河星盘：星尘自己滑进旋臂，不再是被甩下去的
    if (t <= PHASES.galaxy[1]) {
        const u = clamp01((t - PHASES.galaxy[0]) / CONFIG.intro.galaxy);
        const e = easeInOutSine(u);

        _liftEnd.set(
            Math.cos(d.discAngle) * d.discR * 0.86,
            GALAXY_Y + 1.7 + d.discJitter,
            Math.sin(d.discAngle) * d.discR * 0.86
        );
        _disc.set(
            Math.cos(d.discAngle) * d.discR,
            GALAXY_Y + d.discJitter,
            Math.sin(d.discAngle) * d.discR
        );

        out.lerpVectors(_liftEnd, _disc, e);
        // 落进盘面时轻轻荡一下
        out.y += Math.sin(Math.PI * u) * 0.45;
        return out;
    }

    // 6) 星盘：躺平在树底，慢慢积成粉色银河
    if (t <= PHASES.spiral[0]) {
        out.set(
            Math.cos(d.discAngle) * d.discR,
            GALAXY_Y + d.discJitter,
            Math.sin(d.discAngle) * d.discR
        );
        return out;
    }

    // 6) 螺旋向上：粒子从星盘那一圈被卷起来，一边绕轴转、一边收进自己在树上的枝位。
    //    半径和高度都直接插值到 p.posTree，所以树是一路"长"上去的，
    //    不再先收成一根细腰、再撒开往下落 —— 那股"升起又掉下来"的别扭感就是那么来的。
    if (t <= PHASES.spiral[1]) {
        const u = clamp01((t - PHASES.spiral[0]) / CONFIG.intro.spiral);
        // 越低的枝位越先出发：树从星盘往上长，看起来才是"生长"而不是整体平移
        const wait = Math.min(0.42, d.hNorm * 0.34 + d.spread * 0.08);
        const up = clamp01((u - wait) / Math.max(0.12, 1 - wait));

        const rTree = Math.hypot(p.posTree.x, p.posTree.z);
        const aTree = Math.atan2(p.posTree.z, p.posTree.x);
        let da = aTree - d.discAngle;
        da = Math.atan2(Math.sin(da), Math.cos(da)); // 取最短转向

        // 前段靠自转给出"螺旋上升"，最后一段把角度收拢到自己枝位，落定时不会跳
        const angle = d.discAngle + d.spin * Math.PI * 2 * up + da * easeInCubic(up);
        const e = easeInOutSine(up);
        // 中途往外稍微鼓一下，光带才有弧度；半径与高度同步插值，轨迹始终贴着锥面
        const radius = THREE.MathUtils.lerp(d.discR, rTree, e) + Math.sin(Math.PI * up) * 0.9;
        const y = THREE.MathUtils.lerp(GALAXY_Y, p.posTree.y, e);

        out.set(Math.cos(angle) * radius, y, Math.sin(angle) * radius);
        return out;
    }

    // 7) 落定：螺旋结束时粒子已经在自己枝位上，这一段只是让树静静呼吸一下
    if (t <= PHASES.converge[1]) {
        out.copy(p.posTree);
        return out;
    }

    // 8) 归位
    out.copy(p.posTree);
    return out;
}

/** 开场期间粒子的缩放：盒内是微光，成心时越来越亮，之后长回原尺寸。 */
export function introScale(p) {
    const d = pathFor(p);
    const t = localTime(d);
    const base = p.baseScale;

    // 小苹果在开场里先当普通星尘用，
    // 等树成形的那一刻才长回真实大小 —— 否则几颗果子会糊住整段分镜。
    const isDecor = DECOR_TYPES.has(p.type);

    let s;
    if (t <= PHASES.charge[1]) {
        s = base * 0.3;
    } else if (t <= PHASES.heartForm[1]) {
        // 亮度攀升：粒子一边飘上去一边长大，各自再轻轻一闪一闪
        const k = easeOutCubic(clamp01((t - PHASES.heartForm[0]) / CONFIG.intro.heartForm));
        const twinkle = 0.84 + 0.16 * Math.sin(time * 3.4 + d.phase * 2.3);
        s = base * (0.3 + 0.68 * k) * twinkle;
    } else if (t <= PHASES.burst[1]) {
        // 炸开的那一下整体亮一档，然后回到常态
        const u = clamp01((t - PHASES.burst[0]) / CONFIG.intro.burst);
        const twinkle = 0.86 + 0.14 * Math.sin(time * 3.4 + d.phase * 2.3);
        s = base * (1 + Math.sin(Math.PI * u) * 0.4) * twinkle;
    } else s = base;

    if (isDecor) {
        const grow = clamp01((t - PHASES.converge[0]) / Math.max(0.6, CONFIG.intro.converge * 0.85));
        s *= 0.16 + 0.84 * easeOutCubic(grow);
    }

    // 照片相框是很大一片平面，开场里先收成一点光，
    // 等树快成形了再长出来，不然会像一堆白纸飘在星尘里。
    if (p.type === 'PHOTO') {
        const g = clamp01((t - (PHASES.converge[0] + CONFIG.intro.converge * 0.55)) / 0.9);
        s *= 0.02 + 0.98 * easeOutCubic(g);
    }

    return s;
}

export function updateIntro(dt) {
    if (finished || !started) return;

    time += dt;

    animateBox();
    animateHeartGlow();
    animateStar();

    if (time >= PHASES.total) finish();
}

function finish() {
    finished = true;
    STATE.introPlaying = false;
    STATE.mode = 'TREE';

    if (boxGroup) boxGroup.visible = false;
    if (heartGlow) heartGlow.visible = false;
    if (starTrail) starTrail.visible = false;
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

    // 盒盖单独一份材质：掀开之后要化成光尘淡掉，不能跟着盒身一起走
    const lidRoseMat = roseMat.clone();
    const lidGoldMat = goldMat.clone();
    lidMats = [lidRoseMat, lidGoldMat];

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
    const lidSlab = new THREE.Mesh(new THREE.BoxGeometry(2.9, 0.42, 2.9), lidRoseMat);
    lid.add(lidSlab);
    const lidRibbonA = new THREE.Mesh(new THREE.BoxGeometry(0.36, 0.46, 2.94), lidGoldMat);
    const lidRibbonB = new THREE.Mesh(new THREE.BoxGeometry(2.94, 0.46, 0.36), lidGoldMat);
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
        boxGroup.scale.setScalar((0.25 + 0.75 * e) * boxScale());
        boxGroup.position.y = BOX_Y - 1.4 * (1 - e);
        boxGroup.rotation.y = 0.42 + (1 - e) * 0.9;
    }

    // 掀盖：盖子抬起、向后仰，盒内光透出来；
    // 光丝被抽出去之后，盖子就化成光尘淡掉，把盒口整个让给那颗心。
    const openU = clamp01((t - PHASES.open[0]) / (CONFIG.intro.open + 0.25));
    if (openU > 0 && lid) {
        const e = easeOutCubic(openU);
        lid.position.y = 1.9 + e * 1.9;
        lid.rotation.x = -e * 0.62;
        lid.rotation.z = e * 0.12;

        const fade = clamp01((t - PHASES.charge[0]) / (CONFIG.intro.charge + CONFIG.intro.heartForm * 0.7));
        lidMats.forEach((m) => { m.opacity = 1 - fade; });
        lid.position.y += fade * 0.7;
        lid.visible = fade < 0.995;
    }

    // 蓄光：光晕越来越亮，点光把盒子内部照亮，盒身自己也透出光；
    // 星尘飘出去那一段整盒继续往上加亮（光丝是被"抽"出去的）；
    // 炸开的一瞬间闪一下，然后礼盒退场。
    const chargeU = clamp01((t - PHASES.charge[0]) / (CONFIG.intro.charge + 0.15));
    const heartU = clamp01((t - PHASES.heartForm[0]) / CONFIG.intro.heartForm);
    const burstU = t >= PHASES.burst[0] ? clamp01((t - PHASES.burst[0]) / 0.5) : 0;

    boxMats.forEach((m) => {
        m.emissiveIntensity = 0.35 + chargeU * 1.15 + heartU * 0.9 + burstU * 1.8;
    });

    if (innerGlow) {
        innerGlow.material.opacity = Math.min(1, openU * 0.5 + chargeU * 0.9);
        innerGlow.scale.setScalar(0.6 + chargeU * 1.5 + heartU * 1.3 + burstU * 1.9);
    }
    if (innerLight) {
        innerLight.intensity = chargeU * 24 + heartU * 12 + burstU * 46;
    }
    if (burstGlow) {
        // 炸开瞬间闪一下随即收掉：紧一点的一团光，别糊成一个大白球
        burstGlow.material.opacity = burstU > 0 ? Math.max(0, 1 - burstU) * 0.8 : 0;
        burstGlow.scale.setScalar(0.4 + burstU * 4.6);
    }

    // 心一成形，礼盒就散：一边往下沉、一边缩、透明度归零，
    // 等星尘炸开时画面里只剩那颗心和星盘，盒子不再挡在下面
    if (t >= PHASES.heartForm[1]) {
        const k = clamp01((t - PHASES.heartForm[1]) / 0.6);
        boxGroup.position.y = BOX_Y - k * 3.2;
        boxGroup.scale.setScalar((1 - k * 0.38) * boxScale());
        boxMats.forEach((m) => { m.opacity = 1 - k; });
        if (innerGlow) innerGlow.material.opacity *= 1 - k;
        if (innerLight) innerLight.intensity *= 1 - k;
        if (k >= 1) boxGroup.visible = false;
    }
}

/**
 * 爱心中心的光晕。
 *
 * 成心阶段它是"亮度攀升"的底光，跟着心一起往上浮；
 * 心成形的那一刻（中心一闪）亮到最盛，接着炸开、光散去。
 */
function animateHeartGlow() {
    if (!heartGlow) return;

    const from = PHASES.heartForm[0];
    if (time < from || time > PHASES.burst[1] + 0.35) {
        heartGlow.visible = false;
        return;
    }

    heartGlow.visible = true;

    const formU = clamp01((time - from) / CONFIG.intro.heartForm);
    const burstU = clamp01((time - PHASES.burst[0]) / 0.5);
    const fade = time >= PHASES.burst[0] ? Math.max(0, 1 - burstU) : 1;
    const pulse = 1 + 0.12 * Math.sin(time * 4.6);

    // 成心那一刻：中心闪一下，把整颗心"点亮"
    const born = Math.max(0, 1 - Math.abs(time - PHASES.heartForm[1]) / 0.42);
    const bornFlash = born * born;

    heartGlow.material.opacity =
        ((0.08 + 0.24 * formU) * pulse + bornFlash * 0.85) * fade;
    heartGlow.scale.setScalar(
        (2.1 + formU * 1.9) * pulse + bornFlash * 3.4 + burstU * 3.2
    );

    // 心还在往上浮，光晕跟着一起抬
    const rise = 2.6 * (1 - easeInOutSine(formU));
    heartGlow.position.y = HEART_Y - rise + Math.sin(time * 1.6) * 0.12;
}

function animateStar() {
    if (!starMesh) return;

    // 星星从星盘外圈起飞，绕着正在长出来的树顺时针盘上去
    const flyFrom = PHASES.spiral[0];
    const flyTo = PHASES.spiral[1];
    const [igniteFrom, igniteTo] = PHASES.star;

    if (time < flyFrom) return;

    if (time < flyTo) {
        // 俯视顺时针 = 角度递减；半径一路收向树顶，高度跟着树的生长爬升
        const u = clamp01((time - flyFrom) / (flyTo - flyFrom));
        starMesh.visible = true;
        starMesh.position.copy(starPathAt(u, _starPos));
        starMesh.scale.setScalar(0.45);
        starMesh.material.emissiveIntensity = 2.1;
        if (starHalo) {
            starHalo.material.opacity = 0.5;
            starHalo.scale.setScalar(3.2);
        }
        updateStarTrail(u, 1);
        return;
    }

    // 到顶之后停住，尾巴再拖一小段就收干净
    starMesh.position.set(0, STAR_Y, 0);
    updateStarTrail(1, Math.max(0, 1 - (time - flyTo) / 0.25));

    if (time < igniteFrom) {
        starMesh.visible = true;
        starMesh.scale.setScalar(0.3 + 0.12 * Math.sin(time * 6));
        starMesh.material.emissiveIntensity = 2.1;
        if (starHalo) {
            starHalo.material.opacity = 0.5;
            starHalo.scale.setScalar(3);
        }
        return;
    }

    const u = clamp01((time - igniteFrom) / (igniteTo - igniteFrom));
    starMesh.visible = true;
    starMesh.scale.setScalar(0.34 + 0.66 * easeOutBack(u));
    if (starHalo) {
        starHalo.material.opacity = 0.75 + 0.2 * Math.max(0, 1 - u * 2);
        starHalo.scale.setScalar(3 + 4.5 * easeOutCubic(u));
    }

    // 刚点亮时先闪一下，再落回常态呼吸
    const flash = Math.max(0, 1 - u * 2.2);
    starMesh.material.emissiveIntensity = 1 + flash * 3.2;
}
