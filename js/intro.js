/**
 * 开场长镜头：
 *   礼盒浮现 → 掀盖透光 → 盒内光点向中心聚拢、亮度攀升 →
 *   光丝被拉出盒口、聚成一颗活的粒子爱心 → 心跳一拍 →
 *   光束与星尘向上冲出、带一下爆闪 → 光柱向外绽开落成树底粉色银河星盘 →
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

/** 爱心的中心高度与大小：整颗心悬在盒口正上方，和礼盒是同一组光 */
const HEART_Y = 7.0;
const HEART_SCALE = 0.17;

/** 星盘躺平的高度，比 galaxy.js 那层光稍微高一点，粒子落地时才不会被它盖住 */
const GALAXY_Y = CONFIG.galaxy.y + 0.7;

/** 螺旋收口的高度：树顶稍下方，之后由收束阶段撒成树冠 */
const APEX_Y = 11.2;

/** 礼盒整体放大一点，才能在一整屏里当主角 */
const BOX_SCALE = 3.6;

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
    PHASES.heartForm = step(T.heartForm);
    PHASES.heartBeat = step(T.heartBeat);
    PHASES.lift = step(T.lift);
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

    // 出盒时的横向散角：光丝从盒口被拉出来，各自走得偏一点
    const dirAngle = rnd() * Math.PI * 2;
    const data = {
        boxOff,
        // 爱心：沿心形曲线排一圈，厚薄和前后错开一点，才有体积感
        heartT: rnd() * Math.PI * 2,
        heartThick: 0.9 + rnd() * 0.16,
        heartZ: (rnd() - 0.5) * 0.55,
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
    const start = PHASES.lift[0] + 0.15;
    const span = PHASES.galaxy[1] - start + 1.2;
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
function heartAnchor(d, s, tNow, out) {
    if (s <= 0.0001) {
        out.set(0, HEART_Y, 0);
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
    const breathe = 1 + 0.045 * Math.sin(tNow * 2.3 + d.phase * 1.7);
    const k = HEART_SCALE * d.heartThick * s * breathe;

    // 整颗心的轻摆与微转（幅度都很小，只在余光里看得出来）
    const sway = Math.sin(tNow * 1.1 + d.phase * 0.25) * 0.16 * s;
    const turn = Math.sin(tNow * 0.75) * 0.16;

    const x0 = hx * k + sway;
    const y0 = hy * k + Math.sin(tNow * 1.6 + d.phase * 0.4) * 0.12 * s;
    const z0 = d.heartZ * s * 3.2 + Math.cos(tNow * 1.25 + d.phase) * 0.09 * s;

    const cos = Math.cos(turn);
    const sin = Math.sin(turn);

    out.set(
        x0 * cos + z0 * sin,
        HEART_Y + y0,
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

    // 1) 盒内蓄光：光点在盒里越收越紧，一边收一边抖，亮度一路往上走
    if (t <= PHASES.charge[1]) {
        const k = clamp01((t - PHASES.charge[0]) / CONFIG.intro.charge);
        out.copy(BOX_CENTER).addScaledVector(d.boxOff, 1 - 0.82 * easeInCubic(k));
        out.y += Math.sin(time * 3.1 + d.phase) * 0.07 * (1 - k);
        return out;
    }

    // 2) 聚成爱心：盒口的光丝被一把拉出来，各自沿一条弧线贴到心形上；
    //    整颗心同时由小长大、越来越亮 —— 是"从盒里长出来"，不是"凭空变出来"。
    if (t <= PHASES.heartForm[1]) {
        const u = clamp01((t - PHASES.heartForm[0]) / CONFIG.intro.heartForm);
        const phi = d.heartT / (Math.PI * 2);       // 0~1，决定它排在心形的哪一段

        // 沿心形曲线的顺序依次出发，再各自抖一点时间差，边缘才不是一条整齐的推进线
        const startAt = phi * 0.4 + d.sway * 0.12;
        const local = clamp01((u - startAt) / 0.5);
        const e = easeSpring(local);                 // 被吸过去、冲过头、回弹收住

        // 心从盒口一小团慢慢长到满尺寸
        const grow = 0.32 + 0.68 * easeOutCubic(u);
        heartAnchor(d, grow, time, _heart);

        // 起点就是蓄光结束时它所在的位置（盒内那团光的边缘），
        // 这样从"盒里"接到"飞出来"不会有一下跳。
        _from.copy(BOX_CENTER).addScaledVector(d.boxOff, 0.18);

        // 弧线：每颗粒子抬升高度、侧偏方向都不同，几千条略有差异的弧叠起来才是一片活的丝带
        arcControl(_from, _heart, _ctrl);
        _ctrl.y += d.arcLift * (1 - local * 0.6);
        bezier(out, _from, _ctrl, _heart, e);

        if (local > 0 && local < 1) {
            const bow = Math.sin(Math.PI * local);
            const dx = _heart.x - _from.x;
            const dz = _heart.z - _from.z;
            const len = Math.hypot(dx, dz) || 1;
            const k = bow * d.swirl;
            out.x += (-dz / len) * k;
            out.z += (dx / len) * k;
            // 一边飞一边轻摆，落位时收干净，才不抖
            const wobble = bow * (1 - local);
            out.x += Math.cos(d.phase + local * 5.2) * wobble * 0.5;
            out.y += Math.sin(d.phase + local * 4.4) * wobble * 0.42;
        }
        return out;
    }

    // 3) 心跳：停一拍，整颗心轻轻跳两下、微微摆动，星尘像游丝一样抖
    if (t <= PHASES.heartBeat[1]) {
        const u = clamp01((t - PHASES.heartBeat[0]) / CONFIG.intro.heartBeat);
        // 两下心跳，幅度递减；用 sin 的绝对值，收缩是"一下"而不是"一摆"
        const beat = Math.abs(Math.sin(u * Math.PI * 2.1)) * (1 - u * 0.5);
        heartAnchor(d, 1 + beat * 0.075, time, out);
        return out;
    }

    // 4) 向上冲出：整颗心被抽成一道向上的光，越往上越细，同时爆闪一下
    if (t <= PHASES.lift[1]) {
        const u = clamp01((t - PHASES.lift[0]) / CONFIG.intro.lift);
        const e = u * u * (1.7 - 0.7 * u);            // 先蓄一下、再猛地拔起来
        heartAnchor(d, 1, time, _heart);
        // 整颗心被抽细成一道光柱：横向收得越狠，越像一束光而不是一团烟
        const squeeze = 1 - 0.76 * e;
        out.set(_heart.x * squeeze, _heart.y + e * 4.6, _heart.z * squeeze);
        return out;
    }

    // 5) 光柱向外绽开、落成星盘：先炸出一圈光再摊平，是"绽"不是"飘下去"
    if (t <= PHASES.galaxy[1]) {
        const u = clamp01((t - PHASES.galaxy[0]) / CONFIG.intro.galaxy);
        const e = easeOutCubic(u);

        heartAnchor(d, 1, time, _heart);
        _liftEnd.set(_heart.x * 0.42, _heart.y + 4.6, _heart.z * 0.42);
        _disc.set(
            Math.cos(d.discAngle) * d.discR,
            GALAXY_Y + d.discJitter,
            Math.sin(d.discAngle) * d.discR
        );

        out.lerpVectors(_liftEnd, _disc, e);

        // 绽开的一圈：先向外推、再收下来铺成盘
        const bloom = Math.sin(Math.PI * Math.min(1, u * 1.12));
        out.x += bloom * Math.cos(d.discAngle) * 2.4;
        out.z += bloom * Math.sin(d.discAngle) * 2.4;
        out.y += bloom * 1.2;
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
        // 亮度攀升：粒子一边归位一边长大
        const k = easeOutCubic(clamp01((t - PHASES.heartForm[0]) / CONFIG.intro.heartForm));
        s = base * (0.3 + 0.68 * k);
    } else if (t <= PHASES.heartBeat[1]) {
        // 心跳时整颗心跟着一胀一缩
        const u = clamp01((t - PHASES.heartBeat[0]) / CONFIG.intro.heartBeat);
        const beat = Math.abs(Math.sin(u * Math.PI * 2.1)) * (1 - u * 0.5);
        s = base * (1 + beat * 0.22);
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
        boxGroup.scale.setScalar((0.25 + 0.75 * e) * BOX_SCALE);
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
    // 成心那一段整盒继续往上加亮（光丝是"被抽"出去的）；
    // 最后一刻（lift）闪一下爆光，然后礼盒退场。
    const chargeU = clamp01((t - PHASES.charge[0]) / (CONFIG.intro.charge + 0.15));
    const heartU = clamp01((t - PHASES.heartForm[0]) / (CONFIG.intro.heartForm + CONFIG.intro.heartBeat));
    const liftU = t >= PHASES.lift[0] ? clamp01((t - PHASES.lift[0]) / 0.5) : 0;

    boxMats.forEach((m) => {
        m.emissiveIntensity = 0.35 + chargeU * 1.15 + heartU * 0.85 + liftU * 1.8;
    });

    if (innerGlow) {
        innerGlow.material.opacity = Math.min(1, openU * 0.5 + chargeU * 0.9);
        innerGlow.scale.setScalar(0.6 + chargeU * 1.5 + heartU * 1.3 + liftU * 1.9);
    }
    if (innerLight) {
        innerLight.intensity = chargeU * 24 + heartU * 12 + liftU * 46;
    }
    if (burstGlow) {
        // 上冲瞬间闪一下随即收掉：紧一点的一团光，别糊成一个大白球
        burstGlow.material.opacity = liftU > 0 ? Math.max(0, 1 - liftU) * 0.8 : 0;
        burstGlow.scale.setScalar(0.4 + liftU * 4.6);
    }

    // 上冲之后礼盒沉回树根并淡出，把舞台让给树和星盘
    if (t > PHASES.lift[1]) {
        const k = clamp01((t - PHASES.lift[1]) / 1.6);
        boxGroup.position.y = BOX_Y - k * 8.2;
        boxGroup.scale.setScalar((1 - k * 0.55) * BOX_SCALE);
        boxMats.forEach((m) => { m.opacity = 1 - k; });
        if (innerGlow) innerGlow.material.opacity *= 1 - k;
        if (innerLight) innerLight.intensity *= 1 - k;
        if (k >= 1) boxGroup.visible = false;
    }
}

/**
 * 爱心中心的光晕。
 *
 * 成心那一段它是"亮度攀升"的底光（跟着心跳一起起伏），
 * 上冲的一瞬间炸成一下爆闪 —— 爆闪归爆闪，是柔的一下，不是刺眼的白。
 */
function animateHeartGlow() {
    if (!heartGlow) return;

    const from = PHASES.heartForm[0];
    if (time < from || time > PHASES.lift[1] + 0.55) {
        heartGlow.visible = false;
        return;
    }

    heartGlow.visible = true;

    const formU = clamp01((time - from) / (CONFIG.intro.heartForm + CONFIG.intro.heartBeat));
    const liftU = clamp01((time - PHASES.lift[0]) / 0.55);
    const flash = time >= PHASES.lift[0] ? Math.max(0, 1 - liftU) : 0;
    const pulse = 1 + 0.12 * Math.sin(time * 4.6);

    heartGlow.material.opacity = (0.12 + 0.32 * formU) * pulse + flash * 0.55;
    heartGlow.scale.setScalar((2.4 + formU * 2.2) * pulse + flash * 4.4);
    heartGlow.position.y = HEART_Y + Math.sin(time * 1.6) * 0.14 + liftU * liftU * 5.2;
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
