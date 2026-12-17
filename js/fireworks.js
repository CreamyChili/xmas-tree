/**
 * 远景氛围：两团缓慢胀缩的光晕 + 远处不时绽放的小烟花。
 *
 * 烟花用一池固定顶点（每个「弹」48 颗）轮流复用，位置和顶点色每帧写回，
 * 因此不管放多少朵都还是 1 个 draw call。速度刻意放慢，只做背景，不抢主体。
 */
import * as THREE from 'three';
import { scene, clock } from './scene.js?v=13';
import { createGlowTexture } from './utils.js?v=13';

const SHELLS = 4;
const SHELL_POINTS = 120;
const TOTAL = SHELLS * SHELL_POINTS;

const PALETTE = [
    [1.0, 0.62, 0.82],   // 粉
    [1.0, 0.82, 0.52],   // 香槟金
    [1.0, 0.94, 0.86],   // 奶油白
    [0.92, 0.55, 0.78],  // 玫红
];

let points = null;
let positions = null;
let colors = null;
let shells = [];
let spawnTimer = 2.2;

let glowNear = null;
let glowFar = null;

export function createBackdrop() {
    // 远景光晕：两团很暗的粉光，胀缩周期错开，制造「呼吸」的纵深
    const tex = createGlowTexture();

    glowFar = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: tex,
            color: 0x7a2350,
            transparent: true,
            opacity: 0.55,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            // 这团远景光晕故意让雾把它吃掉大半，才是一层薄纱而不是一块粉墙
        })
    );
    glowFar.position.set(0, 6, -140);
    glowFar.scale.setScalar(190);
    scene.add(glowFar);

    glowNear = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: tex,
            color: 0xff6fa8,
            transparent: true,
            opacity: 0.16,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        })
    );
    glowNear.position.set(0, 2, -70);
    glowNear.scale.setScalar(110);
    scene.add(glowNear);

    positions = new Float32Array(TOTAL * 3);
    colors = new Float32Array(TOTAL * 3);

    for (let s = 0; s < SHELLS; s++) {
        shells.push({ active: false, t: 0, life: 3.2, origin: new THREE.Vector3(), color: PALETTE[0], radius: 8 });
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));

    const material = new THREE.PointsMaterial({
        size: 1.5,
        map: tex,
        vertexColors: true,
        transparent: true,
        opacity: 1,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true,
        // 场景里有 FogExp2，远景烟花在 100+ 距离上会被雾吃掉九成，必须关掉
        fog: false,
    });

    points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    scene.add(points);
}

export function updateBackdrop(dt) {
    if (!points) return;

    const t = clock.elapsedTime;

    if (glowNear) glowNear.material.opacity = 0.12 + 0.07 * Math.sin(t * 0.42);
    if (glowFar) glowFar.material.opacity = 0.45 + 0.12 * Math.sin(t * 0.29 + 1.4);

    spawnTimer -= dt;
    if (spawnTimer <= 0) {
        spawnTimer = 1.8 + Math.random() * 2.8;
        launch();
    }

    for (let s = 0; s < SHELLS; s++) {
        const shell = shells[s];
        const base = s * SHELL_POINTS;

        if (!shell.active) {
            // 没在用就把顶点藏在画面外，省得在原点糊成一团
            for (let i = 0; i < SHELL_POINTS; i++) {
                positions[(base + i) * 3 + 1] = -9999;
            }
            continue;
        }

        shell.t += dt;
        const u = shell.t / shell.life;
        if (u >= 1) {
            shell.active = false;
            continue;
        }

        // 先炸开、再慢慢停住，最后整体淡出
        const spread = shell.radius * (1 - Math.pow(1 - Math.min(1, u * 1.6), 2));
        const fade = Math.pow(1 - u, 1.8) * 0.95;

        for (let i = 0; i < SHELL_POINTS; i++) {
            const a = (i / SHELL_POINTS) * Math.PI * 2 + s;
            const tilt = Math.sin(i * 2.399) * 0.5;
            // 半径各自散开一点，否则 120 个点会排成一个整整齐齐的圆环
            const rr = spread * (0.45 + ((i * 37) % 19) / 22 + Math.sin(i * 1.7) * 0.08);

            positions[(base + i) * 3] = shell.origin.x + Math.cos(a) * rr;
            positions[(base + i) * 3 + 1] = shell.origin.y + Math.sin(a) * rr * 0.72 + tilt * 2 - u * 1.2;
            positions[(base + i) * 3 + 2] = shell.origin.z + Math.sin(a * 1.7) * rr * 0.5;

            colors[(base + i) * 3] = shell.color[0] * fade;
            colors[(base + i) * 3 + 1] = shell.color[1] * fade;
            colors[(base + i) * 3 + 2] = shell.color[2] * fade;
        }
    }

    points.geometry.attributes.position.needsUpdate = true;
    points.geometry.attributes.color.needsUpdate = true;
}

function launch() {
    const shell = shells.find((s) => !s.active);
    if (!shell) return;

    shell.active = true;
    shell.t = 0;
    shell.life = 2.8 + Math.random() * 1.6;
    shell.radius = 3.5 + Math.random() * 4.5;
    shell.color = PALETTE[Math.floor(Math.random() * PALETTE.length)];
    // 一律放在画面上方两侧的夜空里：正中会糊在树上，右上压着信
    shell.origin.set(
        (Math.random() < 0.5 ? -1 : 1) * (11 + Math.random() * 17),
        12 + Math.random() * 13,
        -55 - Math.random() * 24
    );
}
