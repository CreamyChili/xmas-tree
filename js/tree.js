/**
 * 树身：星尘粒子 + 节日小装饰（迷你礼盒 / 小苹果 / 蝴蝶结 / 曲奇 / 白胡子）+ 树顶星芒。
 *
 * 所有装饰走 InstancedMesh：同一种「几何体 + 材质」只提交一次 draw call。
 * 单颗都做得很小（星尘 0.16~0.34），靠数量堆出细碎、柔和、有景深的星尘感，
 * 而不是几块大颗粒拼在一起。
 */
import * as THREE from 'three';
import { mergeGeometries } from 'three/addons/utils/BufferGeometryUtils.js';
import { CONFIG } from './config.js';
import { mainGroup, camera, clock } from './scene.js';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js';
import { createGlowTexture } from './utils.js';

let star = null;
let starGlow = null;

export function createTree() {
    const geo = {
        spark: new THREE.SphereGeometry(0.5, 10, 8),
        gem: new THREE.IcosahedronGeometry(0.5, 0),
        gift: new THREE.BoxGeometry(0.52, 0.52, 0.52),
        apple: new THREE.SphereGeometry(0.45, 14, 12),
        bow: makeBowGeometry(),
        cookie: new THREE.CylinderGeometry(0.3, 0.3, 0.22, 16),
        beard: makeBeardGeometry(),
    };

    const mat = {
        pink: new THREE.MeshStandardMaterial({
            color: CONFIG.colors.pinkDream,
            emissive: 0xff4f9e, emissiveIntensity: 1.15,
            metalness: 0.15, roughness: 0.55,
        }),
        gold: new THREE.MeshStandardMaterial({
            color: CONFIG.colors.champagneGold,
            metalness: 1.0, roughness: 0.12,
            emissive: 0x8a5f16, emissiveIntensity: 0.75,
            envMapIntensity: 2.0,
        }),
        gem: new THREE.MeshStandardMaterial({
            color: 0xffd9ec,
            emissive: 0xff86bd, emissiveIntensity: 1.35,
            metalness: 0.4, roughness: 0.15,
        }),
        gift: new THREE.MeshPhysicalMaterial({
            color: 0xe0407a,
            emissive: 0x9a1236, emissiveIntensity: 0.95,
            metalness: 0.35, roughness: 0.28, clearcoat: 0.9,
        }),
        apple: new THREE.MeshPhysicalMaterial({
            color: CONFIG.colors.accentRed,
            metalness: 0.3, roughness: 0.16, clearcoat: 1.0,
            emissive: 0x6e0018, emissiveIntensity: 0.8,
        }),
        bow: new THREE.MeshStandardMaterial({
            color: 0xff9ec8,
            emissive: 0xff5f9e, emissiveIntensity: 0.85,
            metalness: 0.3, roughness: 0.35,
        }),
        cookie: new THREE.MeshStandardMaterial({
            color: 0xd99b5f,
            emissive: 0x8a4a18, emissiveIntensity: 0.6,
            metalness: 0.2, roughness: 0.6,
        }),
        beard: new THREE.MeshStandardMaterial({
            color: 0xfff7f2,
            emissive: 0xffe6f0, emissiveIntensity: 0.95,
            metalness: 0.1, roughness: 0.65,
        }),
    };

    // 权重：星尘占大头，装饰物点缀其间；scale 是每颗的尺寸区间。
    // 装饰物要"看得见"：在 26 个单位高的树上，直径 1.5~2 个单位才认得出形状，
    // 所以颗数压到 140 左右、单颗放大到星尘的六到八倍。
    const kinds = [
        { type: 'SPARK_PINK', geo: geo.spark, mat: mat.pink,  weight: 0.46, scale: [0.16, 0.33] },
        { type: 'SPARK_GOLD', geo: geo.spark, mat: mat.gold,  weight: 0.34, scale: [0.15, 0.3] },
        { type: 'GEM',        geo: geo.gem,   mat: mat.gem,   weight: 0.178, scale: [0.18, 0.34] },
        { type: 'GIFT',       geo: geo.gift,  mat: mat.gift,  weight: 0.006, scale: [1.4, 1.9] },
        { type: 'APPLE',      geo: geo.apple, mat: mat.apple, weight: 0.006, scale: [1.1, 1.5] },
        { type: 'BOW',        geo: geo.bow,   mat: mat.bow,   weight: 0.005, scale: [1.2, 1.7] },
        { type: 'COOKIE',     geo: geo.cookie,mat: mat.cookie,weight: 0.003, scale: [1.1, 1.4] },
        { type: 'BEARD',      geo: geo.beard, mat: mat.beard, weight: 0.002, scale: [1.1, 1.4] },
    ];

    // InstancedMesh 的容量必须提前确定，所以先掷骰子决定每种各有几个
    const assignments = rollKinds(kinds, CONFIG.particles.count);

    kinds.forEach((kind, k) => {
        const total = assignments[k];
        if (!total) return;

        const instanced = makeInstancedMesh(kind.geo, kind.mat, total);
        const [minScale, maxScale] = kind.scale;

        for (let i = 0; i < total; i++) {
            const holder = new THREE.Object3D();
            holder.scale.setScalar(minScale + Math.random() * (maxScale - minScale));
            holder.rotation.set(Math.random() * 6, Math.random() * 6, Math.random() * 6);
            particleSystem.push(new Particle(holder, kind.type, false, { mesh: instanced, index: i }));
        }
    });

    star = createStar();
    mainGroup.add(star);
}

/**
 * 蝴蝶结：两个扁圆环当花瓣，中间一个结，下面两条飘带。
 * 原来的 TorusGeometry 只有一个开口环，放大以后看着像一圈珠子，认不出是蝴蝶结。
 */
function makeBowGeometry() {
    const loop = () => new THREE.TorusGeometry(0.25, 0.07, 8, 20);

    const left = loop();
    left.scale(1.12, 0.82, 1);
    left.rotateZ(0.5);
    left.translate(-0.2, 0.03, 0);

    const right = loop();
    right.scale(1.12, 0.82, 1);
    right.rotateZ(-0.5);
    right.translate(0.2, 0.03, 0);

    const knot = new THREE.BoxGeometry(0.15, 0.16, 0.14);

    const tailL = new THREE.BoxGeometry(0.08, 0.28, 0.05);
    tailL.rotateZ(0.3);
    tailL.translate(-0.1, -0.25, 0);

    const tailR = new THREE.BoxGeometry(0.08, 0.28, 0.05);
    tailR.rotateZ(-0.3);
    tailR.translate(0.1, -0.25, 0);

    return mergeGeometries([left, right, knot, tailL, tailR], false);
}

/** 圣诞老人的白胡子：一个朝下的圆锥加两撇上翘的胡须 */
function makeBeardGeometry() {
    const beard = new THREE.ConeGeometry(0.32, 0.52, 16, 1);
    beard.rotateX(Math.PI);
    beard.translate(0, -0.04, 0);

    const curlL = new THREE.SphereGeometry(0.14, 10, 8);
    curlL.scale(1.3, 0.8, 0.9);
    curlL.translate(-0.15, 0.17, 0);

    const curlR = new THREE.SphereGeometry(0.14, 10, 8);
    curlR.scale(1.3, 0.8, 0.9);
    curlR.translate(0.15, 0.17, 0);

    return mergeGeometries([beard, curlL, curlR], false);
}

/** 按权重把 total 个名额分配给各种装饰物。 */
function rollKinds(kinds, total) {
    const counts = new Array(kinds.length).fill(0);

    for (let i = 0; i < total; i++) {
        let r = Math.random();
        let k = 0;
        while (k < kinds.length - 1 && (r -= kinds[k].weight) >= 0) k++;
        counts[k]++;
    }

    return counts;
}

function makeInstancedMesh(geometry, material, count) {
    const mesh = new THREE.InstancedMesh(geometry, material, count);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    // 粒子散开后会远超初始包围球，交给 GPU 画就好，不值得每帧重算
    mesh.frustumCulled = false;
    mainGroup.add(mesh);
    return registerInstancedMesh(mesh);
}

/**
 * 让星星始终正对镜头。
 *
 * 星星是一个沿 Z 轴挤出的扁平五角星，而整棵树是持续自转的 —— 每转过 90°
 * 就会看到它的侧面，变成一块没有形状的金片。做成 billboard 之后，
 * 无论树怎么转、用户怎么拖动视角，星星都保持完整的五角形。
 */
export function updateStar() {
    if (!star) return;

    star.lookAt(camera.position);

    // 轻微的明暗呼吸，让树顶不至于死板
    star.material.emissiveIntensity = 1.05 + 0.35 * Math.sin(clock.elapsedTime * 1.6);

    if (starGlow) {
        const pulse = 1 + 0.12 * Math.sin(clock.elapsedTime * 1.6 + 0.8);
        starGlow.scale.setScalar(pulse);
    }
}

export function getStar() {
    return star;
}

function createStar() {
    const shape = new THREE.Shape();
    const points = 5;
    const outerRadius = 1.5;
    const innerRadius = 0.7;

    for (let i = 0; i < points * 2; i++) {
        const angle = (i * Math.PI) / points + Math.PI / 2;
        const r = i % 2 === 0 ? outerRadius : innerRadius;
        const x = Math.cos(angle) * r;
        const y = Math.sin(angle) * r;
        if (i === 0) shape.moveTo(x, y);
        else shape.lineTo(x, y);
    }
    shape.closePath();

    const geometry = new THREE.ExtrudeGeometry(shape, {
        depth: 0.4,
        bevelEnabled: true,
        bevelThickness: 0.1,
        bevelSize: 0.1,
        bevelSegments: 2,
    });
    geometry.center();

    const material = new THREE.MeshStandardMaterial({
        color: 0xffe6a8,
        emissive: 0xffb43c, emissiveIntensity: 1.1,
        metalness: 0.85, roughness: 0.08,
    });

    const group = new THREE.Group();
    group.position.set(0, CONFIG.particles.treeHeight / 2 + 1.2, 0);

    const mesh = new THREE.Mesh(geometry, material);
    group.add(mesh);

    // 星芒外的一圈柔光，把「光冠」撑起来
    starGlow = new THREE.Sprite(
        new THREE.SpriteMaterial({
            map: createGlowTexture(),
            color: 0xffd9a0,
            transparent: true,
            opacity: 0.75,
            blending: THREE.AdditiveBlending,
            depthWrite: false,
        })
    );
    starGlow.scale.setScalar(7.5);
    group.add(starGlow);

    // 把材质挂到 group 上，方便 intro / updateStar 直接取用
    group.material = material;
    return group;
}

/** 悬浮的金色尘埃，只在「散开」状态下可见。 */
export function createDust() {
    const count = CONFIG.particles.dustCount;
    if (!count) return;

    const geometry = new THREE.SphereGeometry(0.5, 6, 6);
    const material = new THREE.MeshBasicMaterial({
        color: 0xffe9c9,
        transparent: true,
        opacity: 0.55,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
    });
    const instanced = makeInstancedMesh(geometry, material, count);

    for (let i = 0; i < count; i++) {
        const holder = new THREE.Object3D();
        holder.scale.setScalar(0.09 + Math.random() * 0.12);
        particleSystem.push(new Particle(holder, 'DUST', true, { mesh: instanced, index: i }));
    }
}
