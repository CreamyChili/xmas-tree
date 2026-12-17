/**
 * 树底的粉色银河星盘：几层旋臂星尘 + 一层柔光，缓慢自转、轻轻起伏。
 *
 * 全部用一个 Points 画完（顶点色区分粉 / 金 / 白），加一张躺平的径向光晕托底，
 * 整个星盘只有 2 个 draw call，不跟树抢 GPU。
 */
import * as THREE from 'three';
import { CONFIG } from './config.js?v=10';
import { scene, clock } from './scene.js?v=10';
import { createGlowTexture } from './utils.js?v=10';

let points = null;
let disc = null;
let targetOpacity = 0.9;

export function createGalaxy() {
    const { count, radius, y } = CONFIG.galaxy;

    const positions = new Float32Array(count * 3);
    const colors = new Float32Array(count * 3);
    const sizes = new Float32Array(count);

    const pink = new THREE.Color(CONFIG.colors.pinkDream);
    const rose = new THREE.Color(CONFIG.colors.roseDeep);
    const gold = new THREE.Color(CONFIG.colors.champagneGold);
    const cream = new THREE.Color(CONFIG.colors.cream);
    const tmp = new THREE.Color();

    const ARMS = 3;

    for (let i = 0; i < count; i++) {
        // 半径分布偏外侧，中心留出树根的位置
        const t = Math.pow(Math.random(), 0.65);
        const r = 3.5 + t * radius;

        // 旋臂：角度随半径线性扭过去，再叠一点弥散的散点
        const arm = i % ARMS;
        const armAngle = (arm / ARMS) * Math.PI * 2 + r * 0.26;
        const scatter = (Math.random() - 0.5) * (0.35 + t * 0.9);
        const angle = armAngle + scatter;

        const jitterR = r * (0.94 + Math.random() * 0.12);
        positions[i * 3] = Math.cos(angle) * jitterR;
        positions[i * 3 + 1] = y + (Math.random() - 0.5) * (0.5 + t * 1.6);
        positions[i * 3 + 2] = Math.sin(angle) * jitterR;

        // 内圈偏粉、外圈偏金，撒一点奶油白提亮
        const mix = Math.random();
        if (mix < 0.55) tmp.copy(pink).lerp(rose, Math.random() * 0.6);
        else if (mix < 0.88) tmp.copy(pink).lerp(gold, 0.35 + Math.random() * 0.5);
        else tmp.copy(cream);

        const dim = 0.55 + Math.random() * 0.45;
        colors[i * 3] = tmp.r * dim;
        colors[i * 3 + 1] = tmp.g * dim;
        colors[i * 3 + 2] = tmp.b * dim;

        sizes[i] = 0.35 + Math.random() * 0.75;
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    geometry.setAttribute('aSize', new THREE.BufferAttribute(sizes, 1));

    const material = new THREE.PointsMaterial({
        size: 0.7,
        map: createGlowTexture(),
        vertexColors: true,
        transparent: true,
        opacity: 0,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        sizeAttenuation: true,
    });

    points = new THREE.Points(geometry, material);
    points.frustumCulled = false;
    scene.add(points);

    // 躺平的一层柔光，当作星盘的底辉
    disc = new THREE.Mesh(
        new THREE.CircleGeometry(radius * 1.15, 64),
        new THREE.MeshBasicMaterial({
            map: createGlowTexture(),
            color: 0xff9ed2,
            transparent: true,
            opacity: 0,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
            side: THREE.DoubleSide,
        })
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = y - 0.4;
    scene.add(disc);
}

/** @param {number} reveal 0→1，开场收束阶段淡入 */
export function updateGalaxy(dt, reveal) {
    if (!points) return;

    targetOpacity = 0.9 * reveal;

    points.rotation.y += CONFIG.galaxy.spin * dt;
    disc.rotation.z += CONFIG.galaxy.spin * 0.5 * dt;

    const wave = 0.5 + 0.5 * Math.sin(clock.elapsedTime * 0.55);
    points.material.opacity += (targetOpacity * (0.82 + wave * 0.18) - points.material.opacity) * 0.08;
    points.material.size = 0.78 + wave * 0.2;

    // 底辉压暗一点，否则旋臂会被一团粉雾糊住，看不出「星盘」
    disc.material.opacity += (targetOpacity * (0.16 + wave * 0.08) - disc.material.opacity) * 0.08;
}
