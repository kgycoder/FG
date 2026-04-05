'use strict';

// ═══════════════════════════════════════════════════════════
//  SECTOR-7  |  Valorant-inspired FPS  |  Three.js r134
//  설계 원칙:
//  1) Pointer Lock API 완전 활용 — 마우스 탈출 없음
//  2) 물리: 가속/감속/점프/중력 완전 구현
//  3) 히트스캔: 레이캐스트 + 헤드샷 판정
//  4) Enemy AI: FSM (Idle→Patrol→Alert→Chase→Shoot→Dead)
//  5) 무기 시스템: 연사/단발/저격 3종
// ═══════════════════════════════════════════════════════════

/* ─────────────────────────────────────────────────────────
   RENDERER + SCENE
───────────────────────────────────────────────────────── */
const canvas = document.getElementById('c');
const renderer = new THREE.WebGLRenderer({
  canvas, antialias: true, powerPreference: 'high-performance'
});
renderer.setPixelRatio(Math.min(window.devicePixelRatio, 2));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.0;

const scene = new THREE.Scene();
scene.background = new THREE.Color(0x0a0c10);
scene.fog = new THREE.FogExp2(0x0a0c10, 0.025);

// 카메라 (플레이어 눈 역할)
const camera = new THREE.PerspectiveCamera(80, window.innerWidth / window.innerHeight, 0.05, 200);
// 카메라는 yawObject 안에 넣어 pitch만 담당
const yawObject  = new THREE.Object3D(); // Y축 회전 (좌우)
const pitchObject = new THREE.Object3D(); // X축 회전 (상하)
yawObject.add(pitchObject);
pitchObject.add(camera);
scene.add(yawObject);

// 총기 모델 (카메라에 부착)
const gunGroup = new THREE.Group();
camera.add(gunGroup);

window.addEventListener('resize', () => {
  renderer.setSize(window.innerWidth, window.innerHeight);
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
});

/* ─────────────────────────────────────────────────────────
   INPUT MANAGER
   - 키보드 / 마우스 버튼 / 마우스 이동 통합 관리
───────────────────────────────────────────────────────── */
const Input = {
  keys: {},
  mouse: { x: 0, y: 0, leftDown: false, rightDown: false },
  mouseDelta: { x: 0, y: 0 },
  locked: false,

  init() {
    // 키보드
    window.addEventListener('keydown', e => {
      this.keys[e.code] = true;
      // 재장전
      if (e.code === 'KeyR' && GameState.phase === 'playing') Weapon.startReload();
    });
    window.addEventListener('keyup', e => { this.keys[e.code] = false; });

    // Pointer Lock
    document.addEventListener('pointerlockchange', () => {
      this.locked = document.pointerLockElement === canvas;
    });
    document.addEventListener('pointerlockerror', () => {
      console.warn('Pointer lock failed');
    });

    // 마우스 이동 — pointerlocked 상태에서만 누적
    document.addEventListener('mousemove', e => {
      if (!this.locked) return;
      this.mouseDelta.x += e.movementX;
      this.mouseDelta.y += e.movementY;
    });

    // 마우스 버튼
    canvas.addEventListener('mousedown', e => {
      if (e.button === 0) this.mouse.leftDown  = true;
      if (e.button === 2) this.mouse.rightDown = true;
      if (!this.locked && GameState.phase === 'playing') canvas.requestPointerLock();
    });
    document.addEventListener('mouseup', e => {
      if (e.button === 0) this.mouse.leftDown  = false;
      if (e.button === 2) this.mouse.rightDown = false;
    });

    // 우클릭 컨텍스트 메뉴 방지
    canvas.addEventListener('contextmenu', e => e.preventDefault());
  },

  // 매 프레임 끝에 델타 초기화
  flush() {
    this.mouseDelta.x = 0;
    this.mouseDelta.y = 0;
  },

  isPressed(code) { return !!this.keys[code]; },
};

/* ─────────────────────────────────────────────────────────
   GAME STATE
───────────────────────────────────────────────────────── */
const GameState = {
  phase: 'menu',    // menu | playing | dead | clear
  wave: 1,
  kills: 0,
  totalKills: 0,
};

/* ─────────────────────────────────────────────────────────
   PLAYER — 물리 기반 이동
───────────────────────────────────────────────────────── */
const Player = {
  hp: 100,
  maxHp: 100,
  shield: 0,
  maxShield: 50,

  // 물리
  velocity: new THREE.Vector3(),
  onGround: false,
  height: 1.75,        // 서있을 때 눈 높이
  crouchHeight: 1.1,   // 웅크릴 때
  currentHeight: 1.75,
  radius: 0.4,

  // 이동 파라미터
  walkSpeed:   5.5,
  runSpeed:    9.0,
  crouchSpeed: 2.5,
  jumpForce:   7.0,
  gravity:     20.0,
  groundFriction: 12.0,
  airFriction:    2.0,
  accel:       40.0,   // 지면 가속도
  airAccel:    8.0,    // 공중 가속도

  // 감도
  sensitivity: 0.0015,

  // 상태
  isCrouching: false,
  isRunning: false,
  isShooting: false,

  // 착지/발소리 타이머
  stepTimer: 0,

  // 카메라 보정 (bob, tilt)
  bobTimer: 0,
  bobAmount: 0,
  tiltTarget: 0,
  tiltCurrent: 0,

  init() {
    yawObject.position.set(0, this.height, 5);
  },

  reset() {
    this.hp = 100;
    this.shield = 0;
    yawObject.position.set(0, this.height, 5);
    this.velocity.set(0, 0, 0);
    this.onGround = false;
    this.currentHeight = this.height;
    this.isCrouching = false;
    HUD.updateHp();
    HUD.updateShield();
  },

  takeDamage(amount, fromPos) {
    // 쉴드 우선 흡수
    if (this.shield > 0) {
      const absorbed = Math.min(this.shield, amount);
      this.shield -= absorbed;
      amount -= absorbed;
      HUD.updateShield();
    }
    if (amount > 0) {
      this.hp = Math.max(0, this.hp - amount);
      HUD.updateHp();
      // 피격 방향에 따라 비네트 표시
      HUD.showDamageVignette();
      // 카메라 충격
      pitchObject.rotation.x += 0.04;
    }
    if (this.hp <= 0) Game.die();
  },

  update(dt) {
    if (GameState.phase !== 'playing') return;

    // ── 마우스룩 ──
    const sens = this.sensitivity;
    yawObject.rotation.y   -= Input.mouseDelta.x * sens;
    pitchObject.rotation.x -= Input.mouseDelta.y * sens;
    // Pitch 클램프 (-85° ~ +85°)
    pitchObject.rotation.x = Math.max(
      -Math.PI * 0.47,
      Math.min(Math.PI * 0.47, pitchObject.rotation.x)
    );

    // ── 이동 입력 ──
    const isCrouch = Input.isPressed('ControlLeft') || Input.isPressed('ControlRight');
    const isRun    = (Input.isPressed('ShiftLeft') || Input.isPressed('ShiftRight')) && !isCrouch;
    this.isCrouching = isCrouch;
    this.isRunning   = isRun;

    // 목표 속도
    let targetSpeed = this.walkSpeed;
    if (isRun)    targetSpeed = this.runSpeed;
    if (isCrouch) targetSpeed = this.crouchSpeed;
    // 조준 중 감속
    if (Weapon.isAiming) targetSpeed *= 0.55;

    // 이동 방향 (yaw 기준)
    const moveDir = new THREE.Vector3();
    if (Input.isPressed('KeyW')) moveDir.z -= 1;
    if (Input.isPressed('KeyS')) moveDir.z += 1;
    if (Input.isPressed('KeyA')) moveDir.x -= 1;
    if (Input.isPressed('KeyD')) moveDir.x += 1;

    const moving = moveDir.lengthSq() > 0;
    if (moving) moveDir.normalize();

    // yaw 방향으로 회전
    moveDir.applyEuler(new THREE.Euler(0, yawObject.rotation.y, 0));

    // 가속도 적용
    const accel = this.onGround ? this.accel : this.airAccel;
    if (moving) {
      this.velocity.x += moveDir.x * accel * dt;
      this.velocity.z += moveDir.z * accel * dt;
    }

    // 마찰 (수평만)
    const friction = this.onGround ? this.groundFriction : this.airFriction;
    const horizVel = new THREE.Vector2(this.velocity.x, this.velocity.z);
    const speed    = horizVel.length();
    if (speed > 0) {
      const drop = Math.min(speed, friction * dt);
      const scale = (speed - drop) / speed;
      this.velocity.x *= scale;
      this.velocity.z *= scale;
    }

    // 최대 수평속도 클램프
    const horizSpeed = Math.sqrt(this.velocity.x**2 + this.velocity.z**2);
    if (horizSpeed > targetSpeed) {
      const s = targetSpeed / horizSpeed;
      this.velocity.x *= s;
      this.velocity.z *= s;
    }

    // ── 점프 ──
    if (Input.isPressed('Space') && this.onGround) {
      this.velocity.y = this.jumpForce;
      this.onGround = false;
    }

    // ── 중력 ──
    if (!this.onGround) {
      this.velocity.y -= this.gravity * dt;
    }

    // ── 이동 적용 ──
    const displacement = this.velocity.clone().multiplyScalar(dt);
    yawObject.position.add(displacement);

    // ── 웅크리기 높이 보간 ──
    const targetH = isCrouch ? this.crouchHeight : this.height;
    this.currentHeight += (targetH - this.currentHeight) * 12 * dt;
    yawObject.position.y = this.currentHeight;

    // ── 바닥 충돌 ──
    const groundY = Map.getGroundY(yawObject.position.x, yawObject.position.z);
    if (yawObject.position.y <= groundY + this.currentHeight) {
      yawObject.position.y = groundY + this.currentHeight;
      if (this.velocity.y < 0) this.velocity.y = 0;
      this.onGround = true;
    } else {
      this.onGround = false;
    }

    // ── 벽 충돌 ──
    Map.resolveWalls(yawObject.position, this.radius);

    // ── 카메라 Bob ──
    if (moving && this.onGround) {
      const spd = Math.min(horizSpeed / this.walkSpeed, 1.4);
      this.bobTimer += dt * spd * 8;
      this.bobAmount = spd * 0.02;
    } else {
      this.bobAmount *= 0.9;
    }
    camera.position.y = Math.sin(this.bobTimer) * this.bobAmount;
    camera.position.x = Math.sin(this.bobTimer * 0.5) * this.bobAmount * 0.5;

    // ── 이동 방향 카메라 틸트 ──
    const sideInput = (Input.isPressed('KeyD') ? 1 : 0) - (Input.isPressed('KeyA') ? 1 : 0);
    this.tiltTarget  = -sideInput * 0.025;
    this.tiltCurrent += (this.tiltTarget - this.tiltCurrent) * 8 * dt;
    camera.rotation.z = this.tiltCurrent;

    // ── 피치 자동 복귀 (충격 후) ──
    pitchObject.rotation.x *= 0.85;
  },
};

/* ─────────────────────────────────────────────────────────
   WEAPONS SYSTEM
   Vandal (라이플), Operator (저격), Shorty (샷건)
───────────────────────────────────────────────────────── */
const WEAPON_DATA = {
  vandal: {
    name: 'VANDAL',
    ammo: 25, maxAmmo: 25, reserve: 100,
    damage: 40, headDamage: 160,
    fireRate: 0.115,   // 초
    reloadTime: 2.5,
    automatic: true,
    spread: 0.008,
    aimSpread: 0.001,
    recoilX: 0.012, recoilY: 0.025,
    aimFov: 70,
    buildModel(g) {
      // 총신
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(0.04, 0.05, 0.35),
        new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.4, metalness: 0.8 })
      );
      body.position.set(0.12, -0.1, -0.25);
      g.add(body);
      // 손잡이
      const grip = new THREE.Mesh(
        new THREE.BoxGeometry(0.035, 0.1, 0.04),
        new THREE.MeshStandardMaterial({ color: 0x222222, roughness: 0.8 })
      );
      grip.position.set(0.12, -0.16, -0.15);
      g.add(grip);
      // 총구
      const barrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.008, 0.008, 0.06, 8),
        new THREE.MeshStandardMaterial({ color: 0x333333, metalness: 0.9 })
      );
      barrel.rotation.x = Math.PI / 2;
      barrel.position.set(0.12, -0.1, -0.45);
      g.add(barrel);
      // 조준경 레일
      const rail = new THREE.Mesh(
        new THREE.BoxGeometry(0.015, 0.01, 0.2),
        new THREE.MeshStandardMaterial({ color: 0x444444, metalness: 0.9 })
      );
      rail.position.set(0.12, -0.07, -0.25);
      g.add(rail);
      // 탄창
      const mag = new THREE.Mesh(
        new THREE.BoxGeometry(0.025, 0.07, 0.035),
        new THREE.MeshStandardMaterial({ color: 0x111111, roughness: 0.6 })
      );
      mag.position.set(0.12, -0.2, -0.2);
      g.add(mag);
    }
  },
  operator: {
    name: 'OPERATOR',
    ammo: 5, maxAmmo: 5, reserve: 25,
    damage: 200, headDamage: 300,
    fireRate: 1.5,
    reloadTime: 3.8,
    automatic: false,
    spread: 0.001,
    aimSpread: 0.0001,
    recoilX: 0.0, recoilY: 0.06,
    aimFov: 30,
    buildModel(g) {
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(0.05, 0.055, 0.55),
        new THREE.MeshStandardMaterial({ color: 0x2a2010, roughness: 0.5, metalness: 0.3 })
      );
      body.position.set(0.12, -0.1, -0.35);
      g.add(body);
      const scope = new THREE.Mesh(
        new THREE.CylinderGeometry(0.018, 0.018, 0.18, 12),
        new THREE.MeshStandardMaterial({ color: 0x111111, metalness: 0.8 })
      );
      scope.rotation.z = Math.PI / 2;
      scope.position.set(0.12, -0.073, -0.3);
      g.add(scope);
      const barrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.01, 0.01, 0.1, 8),
        new THREE.MeshStandardMaterial({ color: 0x444444, metalness: 0.9 })
      );
      barrel.rotation.x = Math.PI / 2;
      barrel.position.set(0.12, -0.1, -0.65);
      g.add(barrel);
    }
  },
  shorty: {
    name: 'SHORTY',
    ammo: 2, maxAmmo: 2, reserve: 14,
    damage: 12, headDamage: 24,
    fireRate: 0.9,
    reloadTime: 1.8,
    automatic: false,
    spread: 0.08,
    aimSpread: 0.04,
    pellets: 7,         // 산탄 수
    recoilX: 0.0, recoilY: 0.055,
    aimFov: 65,
    buildModel(g) {
      const body = new THREE.Mesh(
        new THREE.BoxGeometry(0.04, 0.055, 0.22),
        new THREE.MeshStandardMaterial({ color: 0x3a2a10, roughness: 0.6, metalness: 0.4 })
      );
      body.position.set(0.12, -0.1, -0.18);
      g.add(body);
      const barrel = new THREE.Mesh(
        new THREE.CylinderGeometry(0.012, 0.012, 0.05, 8),
        new THREE.MeshStandardMaterial({ color: 0x333333, metalness: 0.7 })
      );
      barrel.rotation.x = Math.PI / 2;
      barrel.position.set(0.12, -0.1, -0.31);
      g.add(barrel);
      const grip = new THREE.Mesh(
        new THREE.BoxGeometry(0.03, 0.09, 0.035),
        new THREE.MeshStandardMaterial({ color: 0x1a1a1a, roughness: 0.9 })
      );
      grip.position.set(0.12, -0.16, -0.12);
      g.add(grip);
    }
  }
};

const Weapon = {
  current: 'vandal',
  ammo: 25,
  reserve: 100,
  reloading: false,
  reloadTimer: 0,
  lastFireTime: 0,
  isAiming: false,
  scopeActive: false,
  recoilX: 0, recoilY: 0,   // 누적 반동
  recoilRecoverX: 0,
  recoilRecoverY: 0,
  fired: false,  // 이 프레임 발사 여부

  // 총기 전환
  weapons: ['vandal', 'operator', 'shorty'],
  weaponIdx: 0,

  // 머즐 플래시 메시
  muzzleFlash: null,
  muzzleTimer: 0,

  init() {
    this.equip('vandal');
    // 스크롤로 무기 변경
    window.addEventListener('wheel', e => {
      if (GameState.phase !== 'playing') return;
      if (this.reloading) return;
      this.weaponIdx = (this.weaponIdx + (e.deltaY > 0 ? 1 : -1) + 3) % 3;
      this.equip(this.weapons[this.weaponIdx]);
    });
    // 숫자키
    window.addEventListener('keydown', e => {
      if (GameState.phase !== 'playing') return;
      if (e.code === 'Digit1') this.equip('vandal');
      if (e.code === 'Digit2') this.equip('operator');
      if (e.code === 'Digit3') this.equip('shorty');
    });

    // 머즐 플래시 (작은 빛)
    this.muzzleLight = new THREE.PointLight(0xffaa44, 0, 3);
    camera.add(this.muzzleLight);
    this.muzzleLight.position.set(0.12, -0.1, -0.6);
  },

  equip(name) {
    if (this.reloading) this.cancelReload();
    this.current = name;
    const data = WEAPON_DATA[name];
    this.ammo    = data.ammo;
    this.reserve = data.reserve;

    // 총기 모델 재구성
    while (gunGroup.children.length > 0) gunGroup.remove(gunGroup.children[0]);
    data.buildModel(gunGroup);
    gunGroup.position.set(0, 0, 0);

    HUD.updateAmmo();
    HUD.showNotify(data.name);
  },

  getData() { return WEAPON_DATA[this.current]; },

  startReload() {
    const d = this.getData();
    if (this.reloading) return;
    if (this.ammo >= d.maxAmmo) return;
    if (this.reserve <= 0) { HUD.showNotify('NO AMMO'); return; }
    this.reloading   = true;
    this.reloadTimer = d.reloadTime;
    // 애니메이션
    HUD.startReloadBar(d.reloadTime);
    // 총기 틸트
    this._doReloadAnim();
  },

  _doReloadAnim() {
    const start = gunGroup.rotation.x;
    const t0 = performance.now();
    const dur = this.getData().reloadTime * 500; // 절반 시점에 올렸다 내림
    const anim = () => {
      if (!this.reloading) return;
      const t = (performance.now() - t0) / dur;
      if (t < 1) {
        gunGroup.rotation.x = Math.sin(t * Math.PI) * 0.4;
        requestAnimationFrame(anim);
      } else {
        gunGroup.rotation.x = 0;
      }
    };
    requestAnimationFrame(anim);
  },

  cancelReload() {
    this.reloading = false;
    HUD.endReloadBar();
  },

  tryFire(now) {
    const d = this.getData();
    if (this.reloading) return;
    if (this.ammo <= 0) { this.startReload(); return; }
    if ((now - this.lastFireTime) < d.fireRate * 1000) return;
    if (!d.automatic && this.fired) return;  // 단발: 재클릭 필요

    this.fire(now);
  },

  fire(now) {
    const d = this.getData();
    this.lastFireTime = now;
    this.ammo--;
    this.fired = true;
    HUD.updateAmmo();

    // ── 반동 ──
    const rx = (Math.random() - 0.5) * d.recoilX * 2;
    const ry = d.recoilY;
    pitchObject.rotation.x -= ry;
    yawObject.rotation.y   += rx;
    this.recoilRecoverX = -rx * 0.6;
    this.recoilRecoverY = ry * 0.6;

    // ── 머즐 플래시 ──
    this.muzzleLight.intensity = 3;
    this.muzzleTimer = 0.06;
    const mfEl = document.getElementById('muzzle-overlay');
    mfEl.classList.remove('flash');
    void mfEl.offsetWidth;
    mfEl.classList.add('flash');

    // ── 총기 킥백 애니메이션 ──
    gunGroup.position.z = 0.04;

    // ── 히트스캔 ──
    const spread = this.isAiming ? d.aimSpread : d.spread;
    const pellets = d.pellets || 1;
    let hitEnemy = null;
    let headshot = false;

    for (let p = 0; p < pellets; p++) {
      const sx = (Math.random() - 0.5) * spread * 2;
      const sy = (Math.random() - 0.5) * spread * 2;

      const dir = new THREE.Vector3(sx, sy, -1)
        .applyQuaternion(camera.getWorldQuaternion(new THREE.Quaternion()))
        .normalize();

      const origin = new THREE.Vector3();
      camera.getWorldPosition(origin);

      const ray = new THREE.Raycaster(origin, dir, 0.1, 200);

      // 적 메시만 검사
      const enemyMeshes = EnemyManager.enemies
        .filter(e => e.alive)
        .map(e => e.hitboxes).flat();

      const hits = ray.intersectObjects(enemyMeshes, false);
      if (hits.length > 0) {
        const hit = hits[0];
        const enemy = EnemyManager.enemies.find(e =>
          e.hitboxes.includes(hit.object)
        );
        if (enemy) {
          const isHead = hit.object === enemy.headHitbox;
          const dmg = isHead ? d.headDamage : d.damage;
          if (!hitEnemy) { hitEnemy = enemy; headshot = isHead; }
          Combat.damageEnemy(enemy, dmg, isHead, hit.point);
        }
      }
    }

    if (hitEnemy) {
      HUD.showHitmarker(headshot || hitEnemy.hp <= 0);
      if (!hitEnemy.alive) {
        HUD.addKillfeed('ENEMY KILLED' + (headshot ? ' [HS]' : ''));
      }
    }
  },

  update(dt, now) {
    // 재장전 타이머
    if (this.reloading) {
      this.reloadTimer -= dt;
      if (this.reloadTimer <= 0) {
        const d = this.getData();
        const needed = d.maxAmmo - this.ammo;
        const take   = Math.min(needed, this.reserve);
        this.ammo    += take;
        this.reserve -= take;
        this.reloading = false;
        HUD.endReloadBar();
        HUD.updateAmmo();
      }
    }

    // 자동소총 연사
    if (Input.mouse.leftDown && GameState.phase === 'playing') {
      const d = this.getData();
      if (d.automatic) {
        this.tryFire(now);
      } else if (!this.fired) {
        this.tryFire(now);
      }
    }
    // 단발 재클릭 허용
    if (!Input.mouse.leftDown) this.fired = false;

    // 조준 (우클릭)
    const wasAiming = this.isAiming;
    this.isAiming = Input.mouse.rightDown;
    if (this.isAiming !== wasAiming) {
      const d = this.getData();
      const targetFov = this.isAiming ? d.aimFov : 80;
      this._animateFov(targetFov);
      // Operator 스코프
      if (this.current === 'operator') {
        const scopeEl = document.getElementById('scope-overlay');
        this.scopeActive = this.isAiming;
        scopeEl.classList.toggle('active', this.isAiming);
        document.getElementById('crosshair').style.display = this.isAiming ? 'none' : 'block';
      }
    }

    // 반동 회복
    const recover = 8 * dt;
    pitchObject.rotation.x += this.recoilRecoverY * recover;
    yawObject.rotation.y   += this.recoilRecoverX * recover;
    this.recoilRecoverY *= (1 - recover);
    this.recoilRecoverX *= (1 - recover);

    // 총기 킥백 복귀
    gunGroup.position.z *= 0.7;

    // 머즐 플래시 꺼짐
    if (this.muzzleTimer > 0) {
      this.muzzleTimer -= dt;
      if (this.muzzleTimer <= 0) this.muzzleLight.intensity = 0;
    }

    // 총기 Sway (걷기 흔들림)
    const t = performance.now() / 1000;
    const sway = Player.isRunning ? 0.006 : 0.002;
    gunGroup.position.x  = Math.sin(t * 2.4) * sway;
    gunGroup.position.y += (Math.cos(t * 4.8) * sway * 0.5 - gunGroup.position.y) * 0.1;
  },

  _fovAnim: null,
  _animateFov(target) {
    const start = camera.fov;
    const t0    = performance.now();
    const dur   = 120;
    const anim  = () => {
      const p = Math.min((performance.now() - t0) / dur, 1);
      const ease = 1 - (1 - p) ** 2;
      camera.fov = start + (target - start) * ease;
      camera.updateProjectionMatrix();
      if (p < 1) requestAnimationFrame(anim);
    };
    requestAnimationFrame(anim);
  },
};

/* ─────────────────────────────────────────────────────────
   MAP — 아레나 생성 + 충돌 시스템
───────────────────────────────────────────────────────── */
const Map = (() => {
  // AABB 장애물 목록
  const obstacles = [];  // {minX,maxX,minZ,maxZ,minY,maxY}
  const meshes    = [];

  // 바닥 높이 맵 (단순화: 모두 Y=0)
  function getGroundY(x, z) { return 0; }

  // 머티리얼 팔레트
  const mats = {
    floor:  new THREE.MeshStandardMaterial({ color: 0x1c1f26, roughness: 0.9, metalness: 0.0 }),
    wall:   new THREE.MeshStandardMaterial({ color: 0x23272e, roughness: 0.8, metalness: 0.1 }),
    cover:  new THREE.MeshStandardMaterial({ color: 0x2c3040, roughness: 0.7, metalness: 0.2 }),
    accent: new THREE.MeshStandardMaterial({ color: 0xff4655, roughness: 0.3, emissive: 0xff4655, emissiveIntensity: 0.3 }),
    metal:  new THREE.MeshStandardMaterial({ color: 0x3a3f4a, roughness: 0.3, metalness: 0.8 }),
    trim:   new THREE.MeshStandardMaterial({ color: 0x404550, roughness: 0.5, metalness: 0.5 }),
  };

  function addBox(w, h, d, x, y, z, mat, collidable = true) {
    const mesh = new THREE.Mesh(new THREE.BoxGeometry(w, h, d), mat);
    mesh.position.set(x, y, z);
    mesh.castShadow    = true;
    mesh.receiveShadow = true;
    scene.add(mesh);
    meshes.push(mesh);
    if (collidable) {
      obstacles.push({
        minX: x - w/2, maxX: x + w/2,
        minY: y - h/2, maxY: y + h/2,
        minZ: z - d/2, maxZ: z + d/2,
      });
    }
    return mesh;
  }

  function resolveWalls(pos, radius) {
    for (const ob of obstacles) {
      // AABB vs 원 (XZ 평면)
      const cx = Math.max(ob.minX, Math.min(ob.maxX, pos.x));
      const cz = Math.max(ob.minZ, Math.min(ob.maxZ, pos.z));
      const dx = pos.x - cx;
      const dz = pos.z - cz;
      const dist2 = dx*dx + dz*dz;

      // 높이 범위 체크
      if (pos.y - Player.currentHeight > ob.maxY) continue;
      if (pos.y < ob.minY) continue;

      if (dist2 < radius * radius && dist2 > 0) {
        const dist = Math.sqrt(dist2);
        const pen  = radius - dist;
        pos.x += (dx / dist) * pen;
        pos.z += (dz / dist) * pen;
      }
    }

    // 아레나 경계
    const bound = 28;
    pos.x = Math.max(-bound, Math.min(bound, pos.x));
    pos.z = Math.max(-bound, Math.min(bound, pos.z));
  }

  // 스폰 포인트 (적 전용)
  const spawnPoints = [
    new THREE.Vector3(-22, 0, -22),
    new THREE.Vector3( 22, 0, -22),
    new THREE.Vector3(-22, 0,  22),
    new THREE.Vector3( 22, 0,  22),
    new THREE.Vector3(  0, 0, -25),
    new THREE.Vector3(  0, 0,  25),
    new THREE.Vector3(-25, 0,   0),
    new THREE.Vector3( 25, 0,   0),
  ];

  function init() {
    // ── 바닥 ──
    const floor = new THREE.Mesh(
      new THREE.PlaneGeometry(60, 60, 8, 8),
      mats.floor
    );
    floor.rotation.x = -Math.PI / 2;
    floor.receiveShadow = true;
    scene.add(floor);

    // 바닥 격자 텍스처 느낌 — 선 오버레이
    const gridMat = new THREE.MeshBasicMaterial({
      color: 0xffffff, transparent: true, opacity: 0.03, wireframe: true
    });
    const grid = new THREE.Mesh(new THREE.PlaneGeometry(60, 60, 30, 30), gridMat);
    grid.rotation.x = -Math.PI / 2;
    grid.position.y = 0.001;
    scene.add(grid);

    // ── 외벽 ──
    const WH = 6, WT = 1;
    addBox(62, WH, WT,   0,  WH/2, -30, mats.wall);   // 북
    addBox(62, WH, WT,   0,  WH/2,  30, mats.wall);   // 남
    addBox(WT, WH, 62, -30,  WH/2,   0, mats.wall);   // 서
    addBox(WT, WH, 62,  30,  WH/2,   0, mats.wall);   // 동

    // 외벽 Accent 스트라이프
    for (let i = -24; i <= 24; i += 12) {
      addBox(0.15, WH, WT*1.01, i, WH/2, -30, mats.accent, false);
      addBox(0.15, WH, WT*1.01, i, WH/2,  30, mats.accent, false);
      addBox(WT*1.01, WH, 0.15, -30, WH/2, i, mats.accent, false);
      addBox(WT*1.01, WH, 0.15,  30, WH/2, i, mats.accent, false);
    }

    // ── 중앙 구조물 ──
    // 중앙 육각형 기둥
    addBox(3, 4, 3,   0, 2,   0, mats.metal);
    // 중앙 기둥 상단 trim
    addBox(3.4, 0.2, 3.4, 0, 4.1, 0, mats.trim, false);

    // ── A 사이트 (북쪽) ──
    addBox(8, 1.8, 1.2,   0, 0.9, -16, mats.cover);   // 긴 엄폐물
    addBox(1.2, 3.0, 6,  -6, 1.5, -14, mats.cover);   // 왼쪽 기둥
    addBox(1.2, 3.0, 6,   6, 1.5, -14, mats.cover);   // 오른쪽 기둥
    addBox(3, 2.5, 1.2,  -11, 1.25, -20, mats.metal); // 구석 박스
    addBox(3, 2.5, 1.2,   11, 1.25, -20, mats.metal);
    addBox(1.2, 2.5, 3,  -18, 1.25, -16, mats.cover); // 측면 커버
    addBox(1.2, 2.5, 3,   18, 1.25, -16, mats.cover);

    // ── B 사이트 (남쪽) ──
    addBox(8, 1.8, 1.2,   0, 0.9,  16, mats.cover);
    addBox(1.2, 3.0, 6,  -6, 1.5,  14, mats.cover);
    addBox(1.2, 3.0, 6,   6, 1.5,  14, mats.cover);
    addBox(3, 2.5, 1.2,  -11, 1.25, 20, mats.metal);
    addBox(3, 2.5, 1.2,   11, 1.25, 20, mats.metal);
    addBox(1.2, 2.5, 3,  -18, 1.25, 16, mats.cover);
    addBox(1.2, 2.5, 3,   18, 1.25, 16, mats.cover);

    // ── 측면 통로 장애물 ──
    addBox(1.2, 2, 4,  -14, 1, -6, mats.cover);
    addBox(1.2, 2, 4,  -14, 1,  6, mats.cover);
    addBox(1.2, 2, 4,   14, 1, -6, mats.cover);
    addBox(1.2, 2, 4,   14, 1,  6, mats.cover);
    addBox(4, 1.5, 1.2, -8, 0.75, -8, mats.metal);
    addBox(4, 1.5, 1.2,  8, 0.75,  8, mats.metal);
    addBox(4, 1.5, 1.2, -8, 0.75,  8, mats.metal);
    addBox(4, 1.5, 1.2,  8, 0.75, -8, mats.metal);

    // ── 램프 (높은 플랫폼) ──
    addBox(6, 0.3, 6,   0, 1.0,  0, mats.trim, false); // 중앙 주변 낮은 단

    // ── 장식 기둥 (4모서리) ──
    const corners = [[-20,-20],[20,-20],[-20,20],[20,20]];
    corners.forEach(([x,z]) => {
      addBox(1.5, 5, 1.5, x, 2.5, z, mats.metal);
      // 기둥 상단 라이트
      const pl = new THREE.PointLight(0xff4655, 0.8, 12);
      pl.position.set(x, 5, z);
      scene.add(pl);
    });

    // ── 조명 ──
    // 주변광
    const ambient = new THREE.AmbientLight(0x8899bb, 0.4);
    scene.add(ambient);

    // 주 방향광 (그림자)
    const sun = new THREE.DirectionalLight(0xffffff, 0.6);
    sun.position.set(10, 20, 15);
    sun.castShadow = true;
    sun.shadow.mapSize.set(2048, 2048);
    sun.shadow.camera.near = 0.5;
    sun.shadow.camera.far  = 100;
    [-30, 30].forEach(v => {
      sun.shadow.camera.left   = v < 0 ? v : -30;
      sun.shadow.camera.right  = v > 0 ? v : 30;
    });
    sun.shadow.camera.left   = -35;
    sun.shadow.camera.right  =  35;
    sun.shadow.camera.top    =  35;
    sun.shadow.camera.bottom = -35;
    scene.add(sun);

    // 보조 포인트 라이트
    const lights = [
      [0, 5, 0,    0x6688ff, 1.0, 30],
      [0, 4, -20,  0xff8844, 0.6, 15],
      [0, 4,  20,  0xff8844, 0.6, 15],
      [-20,4, 0,   0x4488ff, 0.5, 15],
      [ 20,4, 0,   0x4488ff, 0.5, 15],
    ];
    lights.forEach(([x,y,z,c,i,d]) => {
      const l = new THREE.PointLight(c, i, d);
      l.position.set(x, y, z);
      scene.add(l);
    });

    // 천장 느낌의 헤미스피어
    const hemi = new THREE.HemisphereLight(0x2244aa, 0x112200, 0.4);
    scene.add(hemi);
  }

  return { init, getGroundY, resolveWalls, obstacles, spawnPoints };
})();

/* ─────────────────────────────────────────────────────────
   ENEMY AI
   FSM: idle → patrol → alert → chase → shoot → dead
───────────────────────────────────────────────────────── */
const EnemyManager = (() => {
  const enemies = [];
  let enemyIdCounter = 0;

  // 적 설정
  const CONFIG = {
    hp: 100,
    walkSpeed: 2.5,
    runSpeed:  4.8,
    detectRange: 22,
    loseRange: 28,
    attackRange: 18,
    meleeRange: 2.0,
    attackRate: 1.2,   // 초
    attackDamage: 12,
    headDamage: 28,
    accuracy: 0.88,    // 0~1, 발사 정확도
    turnSpeed: 4.0,
    patrolRadius: 8,
  };

  // 적 머티리얼
  const mats = {
    body:   new THREE.MeshStandardMaterial({ color: 0x8b1a1a, roughness: 0.7, metalness: 0.3 }),
    armor:  new THREE.MeshStandardMaterial({ color: 0x1a2030, roughness: 0.5, metalness: 0.6 }),
    head:   new THREE.MeshStandardMaterial({ color: 0x8b1a1a, roughness: 0.7 }),
    helmet: new THREE.MeshStandardMaterial({ color: 0x0a0f18, roughness: 0.4, metalness: 0.7 }),
    eye:    new THREE.MeshStandardMaterial({ color: 0xff3300, emissive: 0xff2200, emissiveIntensity: 1 }),
    dead:   new THREE.MeshStandardMaterial({ color: 0x2a0808, roughness: 1.0 }),
  };

  function buildEnemy() {
    const root = new THREE.Group();

    // 몸통
    const torso = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 0.8, 0.4), mats.body
    );
    torso.position.y = 1.3;
    torso.castShadow = true;
    root.add(torso);

    // 아머
    const armor = new THREE.Mesh(
      new THREE.BoxGeometry(0.75, 0.82, 0.42), mats.armor
    );
    armor.position.y = 1.3;
    armor.castShadow = true;
    root.add(armor);

    // 머리
    const head = new THREE.Mesh(
      new THREE.BoxGeometry(0.45, 0.45, 0.42), mats.head
    );
    head.position.y = 1.9;
    head.castShadow = true;
    root.add(head);

    // 헬멧
    const helmet = new THREE.Mesh(
      new THREE.BoxGeometry(0.50, 0.28, 0.46), mats.helmet
    );
    helmet.position.y = 2.05;
    helmet.castShadow = true;
    root.add(helmet);

    // 눈 (발광)
    const eyeL = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.05, 0.01), mats.eye);
    const eyeR = new THREE.Mesh(new THREE.BoxGeometry(0.08, 0.05, 0.01), mats.eye);
    eyeL.position.set(-0.12, 1.9, 0.22);
    eyeR.position.set( 0.12, 1.9, 0.22);
    root.add(eyeL); root.add(eyeR);

    // 팔
    const armMat = mats.armor;
    const armGeo = new THREE.BoxGeometry(0.22, 0.7, 0.22);
    const armL = new THREE.Mesh(armGeo, armMat); armL.position.set(-0.46, 1.2, 0); armL.castShadow=true;
    const armR = new THREE.Mesh(armGeo, armMat); armR.position.set( 0.46, 1.2, 0); armR.castShadow=true;
    root.add(armL); root.add(armR);

    // 다리
    const legGeo = new THREE.BoxGeometry(0.28, 0.8, 0.28);
    const legL = new THREE.Mesh(legGeo, mats.body); legL.position.set(-0.2, 0.45, 0); legL.castShadow=true;
    const legR = new THREE.Mesh(legGeo, mats.body); legR.position.set( 0.2, 0.45, 0); legR.castShadow=true;
    root.add(legL); root.add(legR);

    // 총기
    const gun = new THREE.Mesh(
      new THREE.BoxGeometry(0.06, 0.06, 0.35),
      new THREE.MeshStandardMaterial({ color: 0x111111, metalness: 0.8 })
    );
    gun.position.set(0.5, 1.25, -0.2);
    root.add(gun);

    return { root, torso, head, armL, armR, legL, legR, helmet };
  }

  function createEnemy(pos) {
    const parts  = buildEnemy();
    const mesh   = parts.root;
    mesh.position.copy(pos);
    mesh.position.y = 0;
    scene.add(mesh);

    // 히트박스 (충돌 전용 메시)
    const bodyHitbox = new THREE.Mesh(
      new THREE.BoxGeometry(0.7, 1.4, 0.4),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    bodyHitbox.position.y = 1.2;
    mesh.add(bodyHitbox);

    const headHitbox = new THREE.Mesh(
      new THREE.BoxGeometry(0.5, 0.5, 0.5),
      new THREE.MeshBasicMaterial({ visible: false })
    );
    headHitbox.position.y = 1.9;
    mesh.add(headHitbox);

    // 패트롤 목적지
    const patrolTarget = pos.clone();

    const enemy = {
      id:      enemyIdCounter++,
      mesh,
      parts,
      bodyHitbox,
      headHitbox,
      hitboxes: [bodyHitbox, headHitbox],
      hp:     CONFIG.hp,
      maxHp:  CONFIG.hp,
      alive:  true,
      state:  'patrol',   // patrol | alert | chase | shoot | dead
      stateTimer: 0,
      attackTimer: Math.random() * CONFIG.attackRate,
      patrolTarget,
      patrolTimer: 3 + Math.random() * 4,
      velocity: new THREE.Vector3(),
      facingAngle: 0,
      legTimer: 0,
      alertPos: null,
      lastSeenPos: null,
    };
    enemies.push(enemy);
    return enemy;
  }

  function spawnWave(count) {
    // 기존 적 정리
    enemies.forEach(e => { if (e.mesh) scene.remove(e.mesh); });
    enemies.length = 0;

    const pts = [...Map.spawnPoints].sort(() => Math.random() - 0.5);
    for (let i = 0; i < Math.min(count, pts.length); i++) {
      createEnemy(pts[i]);
    }
    GameState.kills = 0;
    HUD.updateEnemyCount();
  }

  // ── AI 업데이트 ──
  function update(dt) {
    const pPos = yawObject.position.clone();
    pPos.y = Player.currentHeight / 2; // 플레이어 몸 중심

    enemies.forEach(e => {
      if (!e.alive) return;

      const ePos    = e.mesh.position.clone();
      ePos.y       += 1.5; // 적 눈 높이
      const toPl    = pPos.clone().sub(ePos);
      const distXZ  = new THREE.Vector2(toPl.x, toPl.z).length();
      const canSee  = _canSeePlayer(ePos, distXZ);

      // ── 상태 전환 ──
      switch(e.state) {
        case 'patrol':
          if (canSee && distXZ < CONFIG.detectRange) {
            e.state = 'chase'; e.stateTimer = 0;
          }
          break;
        case 'alert':
          e.stateTimer -= dt;
          if (canSee) { e.state = 'chase'; break; }
          if (e.stateTimer <= 0) e.state = 'patrol';
          break;
        case 'chase':
          if (!canSee && distXZ > CONFIG.loseRange) {
            e.state = 'alert'; e.stateTimer = 3.0;
            e.lastSeenPos = yawObject.position.clone();
          } else if (canSee && distXZ < CONFIG.attackRange) {
            e.state = 'shoot';
          }
          break;
        case 'shoot':
          if (distXZ > CONFIG.attackRange * 1.2 || !canSee) {
            e.state = 'chase';
          }
          break;
      }

      // ── 행동 ──
      switch(e.state) {
        case 'patrol': _doPatrol(e, dt); break;
        case 'alert':  _doAlert(e, dt);  break;
        case 'chase':  _doChase(e, pPos, dt); break;
        case 'shoot':  _doShoot(e, pPos, dt); break;
      }

      // ── 다리 애니메이션 ──
      const moving = e.velocity.lengthSq() > 0.01;
      if (moving) e.legTimer += dt * 5;
      e.parts.legL.rotation.x =  Math.sin(e.legTimer) * 0.5;
      e.parts.legR.rotation.x = -Math.sin(e.legTimer) * 0.5;
      e.parts.armL.rotation.x =  Math.sin(e.legTimer) * 0.3;
      e.parts.armR.rotation.x = -Math.sin(e.legTimer) * 0.3;

      // ── 벽 충돌 ──
      Map.resolveWalls(e.mesh.position, 0.4);
      e.mesh.position.y = 0;
    });
  }

  function _canSeePlayer(fromPos, dist) {
    if (dist > CONFIG.detectRange * 1.5) return false;
    // 간이 시야각 체크 (앞 180도)
    return true; // 간소화: 거리만 체크
  }

  function _doPatrol(e, dt) {
    e.patrolTimer -= dt;
    if (e.patrolTimer <= 0 || e.mesh.position.distanceTo(e.patrolTarget) < 1.5) {
      // 새 목적지
      const angle = Math.random() * Math.PI * 2;
      const r     = 4 + Math.random() * CONFIG.patrolRadius;
      e.patrolTarget.set(
        Math.max(-26, Math.min(26, e.mesh.position.x + Math.cos(angle) * r)),
        0,
        Math.max(-26, Math.min(26, e.mesh.position.z + Math.sin(angle) * r))
      );
      e.patrolTimer = 3 + Math.random() * 4;
    }
    _moveTo(e, e.patrolTarget, CONFIG.walkSpeed, dt);
  }

  function _doAlert(e, dt) {
    // 마지막 본 위치로 이동
    if (e.lastSeenPos) _moveTo(e, e.lastSeenPos, CONFIG.walkSpeed, dt);
    _turnTo(e, e.lastSeenPos || e.patrolTarget, dt);
  }

  function _doChase(e, targetPos, dt) {
    _moveTo(e, targetPos, CONFIG.runSpeed, dt);
  }

  function _doShoot(e, targetPos, dt) {
    // 제자리에서 조준 + 발사
    _turnTo(e, targetPos, dt * 2);
    e.parts.armR.rotation.x = -0.8; // 사격 자세

    e.attackTimer -= dt;
    if (e.attackTimer <= 0) {
      e.attackTimer = CONFIG.attackRate + (Math.random() - 0.5) * 0.4;
      // 정확도 체크
      if (Math.random() < CONFIG.accuracy) {
        Player.takeDamage(CONFIG.attackDamage);
        HUD.addKillfeed('· INCOMING FIRE', true);
      }
    }

    // 짧은 스트래핑
    const strafe = Math.sin(performance.now() / 800) * CONFIG.walkSpeed * 0.6;
    const right  = new THREE.Vector3(Math.cos(e.facingAngle), 0, -Math.sin(e.facingAngle));
    e.mesh.position.addScaledVector(right, strafe * dt);
  }

  function _moveTo(e, target, speed, dt) {
    const dir = new THREE.Vector3().subVectors(target, e.mesh.position).setY(0);
    const dist = dir.length();
    if (dist < 0.5) { e.velocity.set(0,0,0); return; }
    dir.normalize();
    e.velocity.lerp(dir.clone().multiplyScalar(speed), 6 * dt);
    e.mesh.position.addScaledVector(e.velocity, dt);
    _turnTo(e, target, dt);
  }

  function _turnTo(e, target, dt) {
    const dx  = target.x - e.mesh.position.x;
    const dz  = target.z - e.mesh.position.z;
    const ang = Math.atan2(dx, dz);
    let diff  = ang - e.facingAngle;
    // 최단 회전
    while (diff >  Math.PI) diff -= Math.PI * 2;
    while (diff < -Math.PI) diff += Math.PI * 2;
    e.facingAngle += diff * Math.min(1, CONFIG.turnSpeed * dt);
    e.mesh.rotation.y = e.facingAngle;
  }

  function killEnemy(enemy) {
    enemy.alive = false;
    enemy.state = 'dead';
    // 사망 포즈
    enemy.mesh.rotation.x = Math.PI / 2;
    enemy.mesh.position.y = -0.3;
    // 색상 변경
    enemy.mesh.traverse(c => {
      if (c.isMesh && c.material.visible !== false) {
        c.material = mats.dead.clone();
      }
    });
    // 2초 후 제거
    setTimeout(() => {
      scene.remove(enemy.mesh);
      const idx = enemies.indexOf(enemy);
      if (idx >= 0) enemies.splice(idx, 1);
      HUD.updateEnemyCount();
      if (enemies.filter(e => e.alive).length === 0) {
        Game.waveClear();
      }
    }, 2000);

    GameState.kills++;
    GameState.totalKills++;
    HUD.updateKills();
    HUD.updateEnemyCount();
  }

  return { enemies, spawnWave, update, killEnemy };
})();

/* ─────────────────────────────────────────────────────────
   COMBAT
───────────────────────────────────────────────────────── */
const Combat = {
  damageEnemy(enemy, damage, isHeadshot, hitPoint) {
    if (!enemy.alive) return;
    enemy.hp -= damage;

    // 히트 임팩트 파티클
    _spawnHitParticles(hitPoint, isHeadshot);

    if (enemy.hp <= 0) {
      EnemyManager.killEnemy(enemy);
    } else {
      // 피격 반응 — 상태를 chase로 강제 전환
      if (enemy.state === 'patrol' || enemy.state === 'alert') {
        enemy.state = 'chase';
      }
    }
  }
};

function _spawnHitParticles(pos, isHead) {
  const count = isHead ? 12 : 6;
  const color = isHead ? 0xffdd00 : 0xff3300;
  for (let i = 0; i < count; i++) {
    const p = new THREE.Mesh(
      new THREE.SphereGeometry(0.025 + Math.random() * 0.03, 4, 4),
      new THREE.MeshBasicMaterial({ color })
    );
    p.position.copy(pos);
    scene.add(p);
    const vel = new THREE.Vector3(
      (Math.random() - 0.5) * 6,
      Math.random() * 5,
      (Math.random() - 0.5) * 6
    );
    let life = 0.4 + Math.random() * 0.3;
    const tick = (dt2) => {
      life -= dt2;
      p.position.addScaledVector(vel, dt2);
      vel.y -= 20 * dt2;
      p.scale.setScalar(Math.max(0, life / 0.4));
      if (life <= 0) { scene.remove(p); }
    };
    particleTicks.push(tick);
  }
}
const particleTicks = [];

/* ─────────────────────────────────────────────────────────
   HUD
───────────────────────────────────────────────────────── */
const HUD = {
  _hp:   document.getElementById('hp-bar'),
  _hpN:  document.getElementById('hp-num'),
  _shB:  document.getElementById('shield-bar'),
  _shN:  document.getElementById('shield-num'),
  _aC:   document.getElementById('ammo-cur'),
  _aR:   document.getElementById('ammo-res'),
  _gN:   document.getElementById('gun-name'),
  _rT:   document.getElementById('reload-txt'),
  _rFill:document.getElementById('reload-fill'),
  _rWrap:document.getElementById('reload-wrap'),
  _kf:   document.getElementById('killfeed'),
  _hm:   document.getElementById('hitmarker'),
  _dmg:  document.getElementById('damage-vignette'),
  _notif:document.getElementById('notify'),
  _wave: document.getElementById('wave-val'),
  _kill: document.getElementById('kill-val'),
  _enem: document.getElementById('enemy-val'),
  _mm:   document.getElementById('mm-canvas'),
  _mmCtx:null,

  _dmgTimer: 0,
  _notifTimer: 0,

  init() {
    this._mmCtx = this._mm.getContext('2d');
  },

  updateHp() {
    const pct = Player.hp / Player.maxHp * 100;
    this._hp.style.width = pct + '%';
    this._hpN.textContent = Player.hp;
    const col = Player.hp > 50 ? '#ff4655' : Player.hp > 25 ? '#ff8800' : '#ff2020';
    this._hp.style.background = col;
    this._hpN.style.color = col;
    this._hp.style.boxShadow = `0 0 8px ${col}60`;
  },

  updateShield() {
    const pct = Player.shield / Player.maxShield * 100;
    this._shB.style.width = pct + '%';
    this._shN.textContent = Player.shield;
  },

  updateAmmo() {
    const d = Weapon.getData();
    this._aC.textContent = Weapon.ammo;
    this._aR.textContent = Weapon.reserve;
    this._gN.textContent = d.name;
    this._aC.style.color = Weapon.ammo <= Math.floor(d.maxAmmo * 0.25) ? '#ff4655' : '#fff';
    this._rT.style.opacity = (Weapon.ammo === 0) ? '1' : '0';
  },

  startReloadBar(duration) {
    this._rWrap.style.display = 'block';
    this._rFill.style.transition = 'none';
    this._rFill.style.width = '0%';
    requestAnimationFrame(() => {
      this._rFill.style.transition = `width ${duration}s linear`;
      this._rFill.style.width = '100%';
    });
  },

  endReloadBar() {
    this._rWrap.style.display = 'none';
    this._rFill.style.width = '0%';
  },

  showHitmarker(kill) {
    this._hm.className = '';
    void this._hm.offsetWidth;
    this._hm.className = kill ? 'killed active' : 'active';
  },

  showDamageVignette() {
    this._dmgTimer = 0.35;
    this._dmg.style.opacity = '1';
  },

  addKillfeed(msg, isEnemy) {
    const el = document.createElement('div');
    el.className = 'kf-entry' + (isEnemy ? ' kf-hit' : '');
    el.textContent = msg;
    this._kf.appendChild(el);
    setTimeout(() => el.remove(), 2500);
  },

  showNotify(msg, dur = 2000) {
    this._notif.textContent = msg;
    this._notif.classList.add('show');
    clearTimeout(this._notifTO);
    this._notifTO = setTimeout(() => this._notif.classList.remove('show'), dur);
  },

  updateKills() {
    this._kill.textContent = GameState.totalKills;
  },

  updateEnemyCount() {
    const alive = EnemyManager.enemies.filter(e => e.alive).length;
    this._enem.textContent = alive;
  },

  updateWave() {
    this._wave.textContent = GameState.wave;
  },

  update(dt) {
    // 피격 비네트 페이드
    if (this._dmgTimer > 0) {
      this._dmgTimer -= dt;
      if (this._dmgTimer <= 0) this._dmg.style.opacity = '0';
    }
    // 크로스헤어 퍼짐 (이동 시)
    const moving = ['KeyW','KeyS','KeyA','KeyD'].some(k => Input.isPressed(k));
    const crosshair = document.getElementById('crosshair');
    crosshair.classList.toggle('spread', moving && !Weapon.isAiming);

    // 미니맵
    this._drawMinimap();
  },

  _drawMinimap() {
    const ctx  = this._mmCtx;
    const W = 120, H = 120;
    const scale = W / 62;  // 맵 60 → 120px

    ctx.clearRect(0, 0, W, H);
    ctx.fillStyle = 'rgba(0,0,0,0.7)';
    ctx.fillRect(0, 0, W, H);

    // 장애물
    ctx.fillStyle = '#2a3040';
    Map.obstacles.forEach(ob => {
      const x = (ob.minX + 31) * scale;
      const z = (ob.minZ + 31) * scale;
      const w = (ob.maxX - ob.minX) * scale;
      const h = (ob.maxZ - ob.minZ) * scale;
      ctx.fillRect(x, z, w, h);
    });

    // 적
    ctx.fillStyle = '#ff4655';
    EnemyManager.enemies.forEach(e => {
      if (!e.alive) return;
      const x = (e.mesh.position.x + 31) * scale;
      const z = (e.mesh.position.z + 31) * scale;
      ctx.beginPath();
      ctx.arc(x, z, 3, 0, Math.PI * 2);
      ctx.fill();
    });

    // 플레이어
    const px = (yawObject.position.x + 31) * scale;
    const pz = (yawObject.position.z + 31) * scale;
    ctx.fillStyle = '#00ff88';
    ctx.beginPath();
    ctx.arc(px, pz, 4, 0, Math.PI * 2);
    ctx.fill();
    // 시야 방향
    ctx.strokeStyle = '#00ff8880';
    ctx.lineWidth = 1.5;
    ctx.beginPath();
    ctx.moveTo(px, pz);
    ctx.lineTo(
      px - Math.sin(yawObject.rotation.y) * 12,
      pz - Math.cos(yawObject.rotation.y) * 12
    );
    ctx.stroke();
  },
};

/* ─────────────────────────────────────────────────────────
   GAME FLOW
───────────────────────────────────────────────────────── */
const Game = {
  init() {
    Input.init();
    Map.init();
    Player.init();
    Weapon.init();
    HUD.init();
    this._bindButtons();
    this._showScreen('screen-menu');
  },

  _bindButtons() {
    document.getElementById('btn-start').addEventListener('click', () => this.startGame());
    document.getElementById('btn-retry').addEventListener('click', () => this.startGame());
    document.getElementById('btn-next').addEventListener('click',  () => this.nextWave());
    document.getElementById('btn-menu-from-dead').addEventListener('click',  () => this._showScreen('screen-menu'));
    document.getElementById('btn-menu-from-clear').addEventListener('click', () => this._showScreen('screen-menu'));
  },

  _showScreen(id) {
    document.querySelectorAll('.screen').forEach(s => s.classList.add('hidden'));
    if (id) document.getElementById(id).classList.remove('hidden');
    if (id === null && GameState.phase === 'playing') {
      canvas.requestPointerLock();
    }
  },

  startGame() {
    GameState.wave = 1;
    GameState.totalKills = 0;
    this._beginWave();
  },

  nextWave() {
    GameState.wave++;
    this._beginWave();
  },

  _beginWave() {
    GameState.phase = 'playing';
    Player.reset();
    Weapon.equip('vandal');

    const count = 3 + (GameState.wave - 1) * 2;
    EnemyManager.spawnWave(Math.min(count, 12));

    HUD.updateWave();
    HUD.updateKills();
    HUD.updateEnemyCount();

    this._showScreen(null);
    canvas.requestPointerLock();
    HUD.showNotify(`WAVE ${GameState.wave} — ELIMINATE ALL`, 3000);
  },

  die() {
    if (GameState.phase !== 'playing') return;
    GameState.phase = 'dead';
    document.exitPointerLock();
    document.getElementById('dead-sub').textContent =
      `Survived ${GameState.totalKills} kills · Wave ${GameState.wave}`;
    this._showScreen('screen-dead');
  },

  waveClear() {
    if (GameState.phase !== 'playing') return;
    GameState.phase = 'clear';
    document.exitPointerLock();
    document.getElementById('clear-info').textContent = `WAVE ${GameState.wave} COMPLETE`;
    document.getElementById('clear-sub').textContent  =
      `${GameState.kills} enemies eliminated`;
    this._showScreen('screen-clear');
  },
};

/* ─────────────────────────────────────────────────────────
   MAIN LOOP
───────────────────────────────────────────────────────── */
let lastTs = 0;

function mainLoop(ts) {
  requestAnimationFrame(mainLoop);
  const dt = Math.min((ts - lastTs) / 1000, 0.05);
  lastTs   = ts;

  if (GameState.phase === 'playing') {
    Player.update(dt);
    Weapon.update(dt, ts);
    EnemyManager.update(dt);
    HUD.update(dt);

    // 파티클 업데이트
    for (let i = particleTicks.length - 1; i >= 0; i--) {
      particleTicks[i](dt);
      // 수명 끝나면 제거 (tick 내부에서 scene.remove 후 여기서 배열에서 뺌)
      // 간략화: 배열 정리는 자동으로
    }
    // 사용 완료된 tick 정리
    for (let i = particleTicks.length - 1; i >= 0; i--) {
      // tick이 이미 끝났으면 제거 — 수명을 클로저 안에서 관리하므로 배열 비우기만
    }
    if (particleTicks.length > 200) particleTicks.splice(0, 50);
  }

  Input.flush();
  renderer.render(scene, camera);
}

// 시작
Game.init();
requestAnimationFrame(mainLoop);
