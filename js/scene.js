/**
 * Three.js 场景搭建：渲染器、相机、灯光、环境贴图、Bloom 后期、鼠标轨道控制。
 *
 * 这里导出的 scene / camera / mainGroup 等是 ES Module 的 live binding，
 * 其他模块 import 后拿到的始终是 initScene() 赋值之后的实例。
 */
import * as THREE from 'three';
import { OrbitControls } from 'three/addons/controls/OrbitControls.js';
import { EffectComposer } from 'three/addons/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/addons/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/addons/postprocessing/UnrealBloomPass.js';
import { RoomEnvironment } from 'three/addons/environments/RoomEnvironment.js';

import { CONFIG, STATE } from './config.js?v=10';

export let scene;
export let camera;
export let renderer;
export let composer;
export let controls;
/** 整棵树（装饰物 + 金尘 + 照片）都挂在这个 group 上，方便整体旋转。 */
export let mainGroup;

export const clock = new THREE.Clock();

export function initScene() {
    const container = document.getElementById('canvas-container');

    scene = new THREE.Scene();
    scene.background = null; // 透出 CSS 渐变背景
    scene.fog = new THREE.FogExp2(CONFIG.colors.fog, 0.015);

    camera = new THREE.PerspectiveCamera(42, window.innerWidth / window.innerHeight, 0.1, 1000);
    camera.position.set(0, 2, CONFIG.camera.z);

    renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, powerPreference: 'high-performance' });
    renderer.setSize(window.innerWidth, window.innerHeight);
    renderer.setPixelRatio(Math.min(window.devicePixelRatio, CONFIG.render.pixelRatio));
    renderer.toneMapping = THREE.ReinhardToneMapping;
    renderer.toneMappingExposure = 2.2;
    container.appendChild(renderer.domElement);

    mainGroup = new THREE.Group();
    scene.add(mainGroup);

    setupEnvironment();
    setupLights();
    setupControls();
    setupPostProcessing();

    // 等 controls 就位再取一次景，否则 target 会被 setupControls 覆盖掉
    framingNarrow = null;
    applyFraming();

    window.addEventListener('resize', onResize);
}

function setupEnvironment() {
    const pmrem = new THREE.PMREMGenerator(renderer);
    scene.environment = pmrem.fromScene(new RoomEnvironment(), 0.04).texture;
    pmrem.dispose();
}

function setupLights() {
    scene.add(new THREE.AmbientLight(0xffffff, 0.6));

    const innerLight = new THREE.PointLight(0xffaa00, 2, 20);
    innerLight.position.set(0, 5, 0);
    mainGroup.add(innerLight);

    const spotGold = new THREE.SpotLight(0xffcc66, 1200);
    spotGold.position.set(30, 40, 40);
    spotGold.angle = 0.5;
    spotGold.penumbra = 0.5;
    scene.add(spotGold);

    // 蓝色背光，营造月光感
    const spotBlue = new THREE.SpotLight(0xff6fa8, 800);
    spotBlue.position.set(-30, 20, -30);
    scene.add(spotBlue);

    const fill = new THREE.DirectionalLight(0xffeebb, 0.8);
    fill.position.set(0, 0, 50);
    scene.add(fill);
}

/**
 * 竖屏手机上画面又窄又高，树会顶满整个宽度，右上角那封留言只能压在树上。
 * 按屏幕比例把相机拉远、视线抬高，让树缩小并下移，右上角空出干净的夜空。
 * 距离必须跟着宽高比算：同样 390px 宽的手机，越高的型号可视宽度越窄，树会显得越大。
 * 只在「窄 / 宽」切换时重新取景 —— 手机浏览器地址栏收起也会触发 resize，
 * 每次都重设的话，用户自己缩放的视角会被不断重置。
 */
const TREE_HALF_WIDTH = 12;

function framingRatio() {
    // 矮胖屏（横屏、或带地址栏的矮窗口）树要收得更狠一点，右上角才腾得出位置；
    // 细长屏（竖着拿的手机）纵向有富余，可以放大回八成宽。
    const aspect = window.innerWidth / window.innerHeight;
    return THREE.MathUtils.clamp(0.59 + (0.72 - aspect) * 0.85, 0.59, 0.78);
}

function framingDistance() {
    const aspect = window.innerWidth / window.innerHeight;
    const halfFov = THREE.MathUtils.degToRad(camera.fov) / 2;
    const distance = TREE_HALF_WIDTH / framingRatio() / (Math.tan(halfFov) * aspect);
    return Math.min(CONFIG.camera.maxDistance - 8, Math.max(CONFIG.camera.z, distance));
}

let framingNarrow = null;
let framedDistance = null;

function applyFraming() {
    // 布局还没成形时（innerHeight 很小）算出来的距离是错的，先跳过
    if (window.innerHeight < 120) return;

    const narrow = window.innerWidth <= 720;

    if (framingNarrow !== narrow) {
        framingNarrow = narrow;
        if (narrow) setNarrowFraming();
        else setWideFraming();
        return;
    }

    if (!narrow) return;

    // 同一个档位里宽高比变了（手机地址栏收放、转屏）也要跟着重算；
    // 但只在用户没有自己缩放过的时候，否则会把他的视角抢回来。
    if (controls && framedDistance !== null) {
        const current = camera.position.distanceTo(controls.target);
        if (Math.abs(current - framedDistance) > framedDistance * 0.25) return;
    }
    setNarrowFraming();
}

function setNarrowFraming() {
    const distance = framingDistance();
    // 视线压到树的中段（y≈3.2）：滑到 6 会让树被顶到画面上半，树根埋进底部按钮里
    camera.position.set(0, 3.2, distance);
    if (controls) controls.target.set(0, 3.2, 0);
    framedDistance = distance;
}

function setWideFraming() {
    camera.position.set(0, 2, CONFIG.camera.z);
    if (controls) controls.target.set(0, 2, 0);
    framedDistance = null;
}

/**
 * 鼠标 / 触摸控制。
 * 之前的版本 import 了 OrbitControls 却从未实例化，所以没有摄像头时整个项目是不能交互的。
 */
function setupControls() {
    controls = new OrbitControls(camera, renderer.domElement);
    controls.enableDamping = true;
    controls.dampingFactor = 0.06;
    controls.enablePan = false;
    controls.minDistance = CONFIG.camera.minDistance;
    controls.maxDistance = CONFIG.camera.maxDistance;
    controls.target.set(0, framingNarrow ? 3.2 : 2, 0);

    // 用户拖拽时暂停树的自转，松手后恢复，避免两种旋转叠加导致晕眩。
    controls.addEventListener('start', () => { STATE.userControllingCamera = true; });
    controls.addEventListener('end', () => { STATE.userControllingCamera = false; });

    controls.update();
}

function setupPostProcessing() {
    // Bloom 在所有档位都保留：这套「香槟金辉光」是项目的整个视觉基调，
    // 关掉之后画面会立刻发灰发平。它的开销主要跟分辨率走，
    // 所以低配档是靠降 pixelRatio 和粒子数来省，而不是砍掉辉光。
    const bloomPass = new UnrealBloomPass(
        new THREE.Vector2(window.innerWidth, window.innerHeight),
        1.5, 0.4, 0.85
    );
    bloomPass.threshold = 0.65;
    bloomPass.strength = 0.5;
    bloomPass.radius = 0.4;

    composer = new EffectComposer(renderer);
    composer.addPass(new RenderPass(scene, camera));
    composer.addPass(bloomPass);
}

let resizeTimer = 0;

function onResize() {
    camera.aspect = window.innerWidth / window.innerHeight;
    camera.updateProjectionMatrix();
    renderer.setSize(window.innerWidth, window.innerHeight);
    composer.setSize(window.innerWidth, window.innerHeight);

    // 手机上地址栏收放会连着抛好几次 resize，中间那几次尺寸是过渡值，
    // 等它安静下来再取景，免得把相机锁在一个错的宽高比上
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(applyFraming, 260);
}
