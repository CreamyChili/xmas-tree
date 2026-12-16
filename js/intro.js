/**
 * 开场长镜头：
 *   礼盒浮现 → 掀盖透光 → 蓄光 → 向上喷发＋爆闪 →
 *   星尘像飘带一样弯成一颗爱心 → 爱心炸开、摊平 → 落成树底的粉色银河星盘 →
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
import { CONFIG, STATE } from './config.js';
import { mainGroup } from './scene.js';
import { createGlowTexture } from './utils.js';

/** 礼盒停在树根的高度上，开场时略微偏上，让它在画面中下部而不是贴着屏幕底 */
const BOX_Y = -2.6;
const BOX_CENTER = new THREE.Vector3(0, BOX_Y + 0.3, 0);

/** 爱心的中心高度与大小 */
const HEART_Y = 4.2;
const HEART_SCALE = 0.4;

/** 星盘躺平的高度，比 galaxy.js 那层光稍微高一点，粒子落地时才不会被它盖住 */
const GALAXY_Y = CONFIG.galaxy.y + 0.7;

/** 螺旋收口的高度：树顶稍下方，之后由收束阶段撒成树冠 */
const APEX_Y = 11.2;

/** 礼盒整体放大一点，才能在一整屏里当主角 */
const BOX_SCALE = 3.6;

const DECOR_TYPES = new Set(['GIFT', 'APPLE', 'BOW', 'COOKIE', 'BEARD']);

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
let heartGlow = null;
let onFinish = null;
let finished = false;
let started = false;

const paths = new WeakMap();
const _v = new THREE.Vector3();
const _burstPoint = new THREE.Vector3();
const _helixEnd = new THREE.Vector3();
const _heart = new THREE.Vector3();
const _disc = new THREE.Vector3();
const _ctrl = new THREE.Vector3();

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
    PHASES.ribbon = step(T.ribbon);
    PHASES.heartHold = step(T.heartHold);
    PHASES.heartBurst = step(T.heartBurst);
    PHASES.galaxy = step(T.galaxy);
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
        burstLen: 1.9 + rnd() * 3.2,
        // 爱心：沿心形曲线排一圈，厚薄和前后错开一点，才有"飘带"的体积感
        heartT: rnd() * Math.PI * 2,
        heartThick: 0.78 + rnd() * 0.24,
        heartZ: (rnd() - 0.5) * 0.7,
        sway: rnd(),
        // 飘带：每颗粒子走一条自己独有的弧 —— 抬升高度、侧向扭劲、摆动相位都不同，
        // 几千条略有差异的弧叠一起，才是一片活的丝带，而不是一条被推着走的死线。
        arcLift: 0.4 + rnd() * 2.2,
        swirl: (rnd() - 0.5) * 2.4,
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
        // 螺旋阶段的出发先后：让粒子分布在整个锥面上，
        // 而不是同一时刻挤成一根细细的圆环往上滑
        spread: rnd(),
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
    }

    boxGroup = createGiftBox();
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

    STATE.introPlaying = true;
}

/** 真正开演。initIntro 只是把礼盒摆好，等首次引导关掉再从这里拨动时间轴 */
export function startIntro() {
    if (finished || started) return;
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

/** 树底星盘、背景光晕按这个进度淡入：从爱心炸开那一刻开始，跟着粒子一起落成星盘 */
export function revealProgress() {
    if (!PHASES.galaxy) return 1;
    const start = PHASES.heartBurst[0] + 0.25;
    const span = PHASES.galaxy[1] - start + 1.2;
    return clamp01((time - start) / span);
}

/** 跳过：直接把时间推到片尾，下一次 update 收尾 */
export function skipIntro() {
    if (finished) return;
    time = PHASES.total - 0.02;
}

/** 心形曲线上的一点（经典心形参数方程），乘以厚度系数做成有宽度的飘带 */
function heartPoint(d, out) {
    const t = d.heartT;
    const hx = 16 * Math.pow(Math.sin(t), 3);
    const hy =
        13 * Math.cos(t) -
        5 * Math.cos(2 * t) -
        2 * Math.cos(3 * t) -
        Math.cos(4 * t);
    out.set(
        hx * HEART_SCALE * d.heartThick,
        HEART_Y + hy * HEART_SCALE * d.heartThick,
        d.heartZ
    );
    return out;
}

/**
 * 每颗粒子的当地时间。
 *
 * 喷发阶段需要粒子之间错开一拍（不然所有粒子同时在同一高度，看着是一道扁环），
 * 但到了画心、落星盘，这种错峰会让画面糊成一团 —— 爱心还没成形，
 * 跑得快的粒子已经在下面铺星盘了。所以错峰只在喷发时生效，
 * 喷完之后压缩到原来的 15%，大家基本同步。
 */
function localTime(d) {
    const compress = clamp01((time - PHASES.burst[0]) / Math.max(0.2, CONFIG.intro.burst));
    return time - d.delay * (1 - 0.85 * compress);
}

/** 二次贝塞尔：给飘带一条真正弯的飞行路线 */
function bezier(out, p0, p1, p2, t) {
    const it = 1 - t;
    const a = it * it;
    const b = 2 * it * t;
    const c = t * t;
    out.set(
        a * p0.x + b * p1.x + c * p2.x,
        a * p0.y + b * p1.y + c * p2.y,
        a * p0.z + b * p1.z + c * p2.z
    );
    return out;
}

/**
 * 带阻尼的回弹缓动：起步快、飞到终点前轻微冲过头，再像弹簧一样收住。
 * 匀速、或者只有一段单调减速的曲线，就是"僵"的来源 —— 绸带被甩出去是会回弹的。
 */
function easeSpring(u) {
    if (u <= 0) return 0;
    if (u >= 1) return 1;
    const raw = 1 - Math.exp(-5.2 * u) * Math.cos(7 * u);
    return raw / (1 - Math.exp(-5.2) * Math.cos(7));
}

/**
 * 弧线的控制点：在起点到终点的水平连线旁侧鼓出去一段。
 * 所有粒子都朝同一侧鼓，整条飘带才像被同一股风卷过去，而不是四散乱飞。
 */
function arcControl(p0, p2, out) {
    const dx = p2.x - p0.x;
    const dz = p2.z - p0.z;
    const len = Math.hypot(dx, dz) || 1;
    const spread = Math.min(6, len * 0.45 + 1.2);

    out.set(
        (p0.x + p2.x) * 0.5 + (dz / len) * spread,
        (p0.y + p2.y) * 0.5 + 1.9,
        (p0.z + p2.z) * 0.5 - (dx / len) * spread
    );
    return out;
}

/** 给 particle.js 用：这颗粒子此刻的位置。 */
export function introTarget(p, out) {
    const d = pathFor(p);
    const t = localTime(d);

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

    // 喷发终点：爱心从这里被"画"出来
    _burstPoint.copy(BOX_CENTER).addScaledVector(d.dir, d.burstLen);
    _burstPoint.y += 1.2;

    heartPoint(d, _heart);

    // 3) 飘带成心：粒子顺着一条同向旋过去的弧线滑到心形上，途中带阻尼回弹、
    //    各自高度与侧向扭劲都不同，收尾再收干净。直线 + 匀速是所有"僵"的来源。
    if (t <= PHASES.ribbon[1]) {
        const u = clamp01((t - PHASES.ribbon[0]) / CONFIG.intro.ribbon);
        const phi = d.heartT / (Math.PI * 2);       // 0~1，决定它排在心形的哪一段

        // 依次出发，各自再抖一点时间差，边缘才不是一条整齐的推进线
        const startAt = phi * 0.42 + d.sway * 0.12;
        const local = clamp01((u - startAt) / 0.46);
        const e = easeSpring(local);                 // 甩出去、回弹、收住

        // 弧线中途抬起来一点，每颗粒子抬的高度不同 → 叠成有厚度的飘带
        arcControl(_burstPoint, _heart, _ctrl);
        _ctrl.y += d.arcLift;
        bezier(out, _burstPoint, _ctrl, _heart, e);

        // 侧向扭劲：飞行中段在弧线两侧各偏一点，走出轻微的 S 形
        if (local > 0 && local < 1) {
            const bow = Math.sin(Math.PI * local);
            const dx = _heart.x - _burstPoint.x;
            const dz = _heart.z - _burstPoint.z;
            const len = Math.hypot(dx, dz) || 1;
            const k = bow * d.swirl;
            out.x += (-dz / len) * k;
            out.z += (dx / len) * k;
            // 一边飞一边轻摆，靠近心形时收干净，落位才不抖
            const wobble = bow * (1 - local);
            out.x += Math.cos(d.phase + local * 5.2) * wobble * 0.55;
            out.y += Math.sin(d.phase + local * 4.4) * wobble * 0.45;
        }
        return out;
    }

    // 4) 成形后停一拍：整颗心缓缓转过一点角度、轻轻跳两下，星尘跟着游丝一样抖
    if (t <= PHASES.heartHold[1]) {
        const u = clamp01((t - PHASES.heartHold[0]) / CONFIG.intro.heartHold);
        // 两次心跳，幅度递减
        const beat = (1 - u) * Math.abs(Math.sin(u * Math.PI * 3));
        const pulse = 1 + beat * 0.1;
        // 极缓的偏转，让这颗心看着是立体的、在呼吸，而不是一张贴上去的图
        const turn = Math.sin(time * 0.85) * 0.1;
        const cos = Math.cos(turn);
        const sin = Math.sin(turn);

        out.set(
            _heart.x * pulse * cos - _heart.z * pulse * sin,
            HEART_Y + (_heart.y - HEART_Y) * pulse,
            _heart.x * pulse * sin + _heart.z * pulse * cos
        );
        out.x += Math.sin(time * 3.4 + d.heartT * 6) * 0.07;
        out.y += Math.cos(time * 2.9 + d.heartT * 5) * 0.07;
        return out;
    }

    // 5) 爱心炸开、摊平：向外撒开并落下去，是"炸"不是"平移"
    if (t <= PHASES.heartBurst[1]) {
        const u = clamp01((t - PHASES.heartBurst[0]) / CONFIG.intro.heartBurst);
        const e = easeOutCubic(u);
        _disc.set(
            Math.cos(d.discAngle) * d.discR,
            GALAXY_Y + d.discJitter,
            Math.sin(d.discAngle) * d.discR
        );

        out.lerpVectors(_heart, _disc, e);
        // 先微微扬起再落下去，炸开的弧线才不是一条直落
        out.y += Math.sin(Math.PI * u) * 1.8;
        out.x += Math.sin(Math.PI * u) * Math.cos(d.discAngle) * 1.2;
        out.z += Math.sin(Math.PI * u) * Math.sin(d.discAngle) * 1.2;
        return out;
    }

    // 5) 星盘：躺平在树底，慢慢积成粉色银河
    if (t <= PHASES.galaxy[1]) {
        out.set(
            Math.cos(d.discAngle) * d.discR,
            GALAXY_Y + d.discJitter,
            Math.sin(d.discAngle) * d.discR
        );
        return out;
    }

    // 6) 螺旋向上：整片星盘从外圈往里收，一边收紧一边升起，长成树的轮廓
    if (t <= PHASES.spiral[1]) {
        const u = clamp01((t - PHASES.spiral[0]) / CONFIG.intro.spiral);
        // 各自晚一点出发，整段螺旋才会同时有很多圈在转，像一条盘上去的光带
        const up = clamp01((u - d.spread * 0.42) / 0.58);
        const angle = d.discAngle + d.spin * Math.PI * 2 * up;

        // 半径和高度一起平滑地收紧，才是一圈圈绕上去的锥形；
        // 高度若用 easeOut 会先蹿上去、半径还摊在外面，看着像一个悬空的大圆盘。
        const radius = THREE.MathUtils.lerp(d.discR * 0.92, d.radiusEnd, up) +
            Math.sin(Math.PI * up) * 0.6;

        out.set(
            Math.cos(angle) * radius,
            THREE.MathUtils.lerp(GALAXY_Y, d.apexY, easeInOutSine(up)),
            Math.sin(angle) * radius
        );
        return out;
    }

    // 螺旋终点（u = 1 时的解析解），收束阶段从这里出发
    const angleEnd = d.discAngle + d.spin * Math.PI * 2;
    _helixEnd.set(Math.cos(angleEnd) * d.radiusEnd, d.apexY, Math.sin(angleEnd) * d.radiusEnd);

    // 7) 收束：绕轴转着撒开，从上往下落到各自的位置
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

    // 8) 归位
    out.copy(p.posTree);
    return out;
}

/** 开场期间粒子的缩放：盒内是微光，喷发后逐渐长回原尺寸。 */
export function introScale(p) {
    const d = pathFor(p);
    const t = localTime(d);
    const base = p.baseScale;

    // 装饰物（礼盒、苹果、蝴蝶结…）在开场里先当普通星尘用，
    // 等树成形的那一刻才长回真实大小 —— 否则一大坨果子会糊住整段分镜。
    const isDecor = DECOR_TYPES.has(p.type);

    let s;
    if (t <= PHASES.charge[1]) s = base * 0.32;
    else if (t <= PHASES.burst[1]) s = base * (0.32 + 0.62 * easeOutCubic(clamp01((t - PHASES.burst[0]) / CONFIG.intro.burst)));
    else s = base;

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

/** 爱心炸开的一瞬间：中心闪一下，然后向外铺成星盘 */
function animateHeartGlow() {
    if (!heartGlow) return;

    const from = PHASES.heartBurst[0];
    if (time < from) {
        heartGlow.visible = false;
        return;
    }

    const u = clamp01((time - from) / 0.42);
    if (u >= 1) {
        heartGlow.visible = false;
        return;
    }

    heartGlow.visible = true;
    heartGlow.material.opacity = Math.pow(1 - u, 1.5) * 0.75;
    heartGlow.scale.setScalar(1.6 + u * 9);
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
