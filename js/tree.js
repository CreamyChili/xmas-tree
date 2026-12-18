/**
 * 树身：星尘粒子 + 枝头的几颗小苹果 + 树顶星芒。
 *
 * 所有装饰走 InstancedMesh：同一种「几何体 + 材质」只提交一次 draw call。
 * 单颗都做得很小（星尘 0.16~0.34），靠数量堆出细碎、柔和、有景深的星尘感，
 * 而不是几块大颗粒拼在一起。
 *
 * 想加回礼盒 / 蝴蝶结 / 曲奇之类的装饰：在 geo 和 mat 里各加一条，
 * 再往 kinds 里加一行（weight 是出现概率，别超过 0.01 太多）。
 */
import * as THREE from 'three';
import { CONFIG, STATE } from './config.js?v=28';
import { mainGroup, camera, clock } from './scene.js?v=28';
import { Particle, particleSystem, registerInstancedMesh } from './particle.js?v=28';
import { createGlowTexture } from './utils.js?v=28';

let star = null;
let starGlow = null;
let goldMat = null;
let appleMat = null;

export function createTree() {
    const geo = {
        spark: new THREE.SphereGeometry(0.5, 10, 8),
        gem: new THREE.IcosahedronGeometry(0.5, 0),
        apple: new THREE.SphereGeometry(0.45, 14, 12),
    };

    const mat = {
        pink: new THREE.MeshStandardMaterial({
            color: CONFIG.colors.pinkDream,
            emissive: 0xff5a30, emissiveIntensity: 1.15,
            metalness: 0.15, roughness: 0.55,
        }),
        gold: new THREE.MeshStandardMaterial({
            color: CONFIG.colors.champagneGold,
            metalness: 1.0, roughness: 0.1,
            // 金尘要"亮"但不能"发白"：自发光用饱和的琥珀金，
            // 强度控制在刚够擦过 Bloom 阈值的程度 —— 太高会被 Reinhard 色调映射推成奶白，
            // 满树金点就成了一层粉笔灰，反而失去金色
            emissive: 0xffc470, emissiveIntensity: 1.0,
            envMapIntensity: 2.2,
        }),
        gem: new THREE.MeshStandardMaterial({
            color: 0x9ff2b4,
            emissive: 0x2ec96b, emissiveIntensity: 1.35,
            metalness: 0.4, roughness: 0.15,
        }),
        apple: new THREE.MeshPhysicalMaterial({
            color: CONFIG.colors.accentRed,
            metalness: 0.3, roughness: 0.16, clearcoat: 1.0,
            emissive: 0x3d0a10, emissiveIntensity: 0.8,
        }),
    };

    goldMat = mat.gold;
    appleMat = mat.apple;

    // 权重：几乎全是星尘，只在枝头挂几颗小苹果点缀。
    // 装饰物再好看也是陪衬 —— 一多就把整棵树变成一堆果子，星尘的通透感全没了。
    const kinds = [
        { type: 'SPARK_PINK', geo: geo.spark, mat: mat.pink,  weight: 0.50, scale: [0.16, 0.33] },
        { type: 'SPARK_GOLD', geo: geo.spark, mat: mat.gold,  weight: 0.34, scale: [0.15, 0.3] },
        { type: 'GEM',        geo: geo.gem,   mat: mat.gem,   weight: 0.14, scale: [0.18, 0.34] },
        { type: 'APPLE',      geo: geo.apple, mat: mat.apple, weight: 0.006, scale: [0.6, 0.85] },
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
 * 按权重把 total 个名额分配给各种装饰物。
 */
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

    // 开场期间星星的亮度、光冠和位置都由 intro.js 的星轨镜头接管，
    // 这里只管让它始终正对镜头，别再拿常态呼吸去覆盖它
    if (STATE.introPlaying) return;

    // 轻微的明暗呼吸，让树顶不至于死板
    star.material.emissiveIntensity = 1.05 + 0.35 * Math.sin(clock.elapsedTime * 1.6);

    if (starGlow) {
        const pulse = 1 + 0.12 * Math.sin(clock.elapsedTime * 1.6 + 0.8);
        starGlow.scale.setScalar(pulse);
    }

    // 满树的香槟金尘慢慢呼吸：亮度在 0.9~1.2 之间来回，
    // 金光跟着一亮一暗，整棵树才是"活"的，而不是一片静止的金粉
    if (goldMat) {
        const shimmer = 0.5 + 0.5 * Math.sin(clock.elapsedTime * 1.15 + 1.2);
        goldMat.emissiveIntensity = 0.9 + 0.3 * shimmer;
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
        color: 0xfff1c9,
        emissive: 0xffc85f, emissiveIntensity: 1.1,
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
            color: 0xffdca0,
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
        color: 0xfff2dc,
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
