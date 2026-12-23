/* 原生滚动负责定位，场景只在可见时绘制。 */
(() => {
  'use strict';

  /** @param {string} selector */
  const element = (selector) => /** @type {HTMLElement} */ (document.querySelector(selector));
  const root = document.documentElement;
  const motion = element('#motion');
  const preference = matchMedia('(prefers-reduced-motion: reduce)');
  const hero = element('.hero');
  const swarm = element('.crew');
  const crew = Array.from(hero.querySelectorAll('i'));
  const shot = element('#shot');
  const reel = element('.reel-pin');
  const track = element('.reel-track');
  const ribbon = element('.ribbon');
  const reelCopy = element('.reel-copy');
  const path = element('.ribbon path');
  const nodes = element('#nodes');
  const nodeList = element('#node-list');
  const tiles = Array.from(nodeList.querySelectorAll('.node-card'), el => /** @type {HTMLElement} */ (el));
  const [prev, next] = Array.from(document.querySelectorAll('.node-controls button'))
    .map(button => /** @type {HTMLButtonElement} */ (button));
  function syncArrows() {
    prev.disabled = nodeList.scrollLeft < 2;
    next.disabled = nodeList.scrollWidth - nodeList.clientWidth - nodeList.scrollLeft < 2;
  }
  for (const [i,button] of [prev, next].entries()) {
    button.addEventListener('click', () => {
      const step = tiles[2].offsetLeft - tiles[0].offsetLeft;
      const count = Math.max(1, Math.floor(.9 * nodeList.clientWidth / step));
      nodeList.scrollBy({left: (i ? 1 : -1) * count * step, behavior: still ? 'instant' : 'smooth'});
    });
  }
  nodeList.addEventListener('scroll', syncArrows, { passive:true });
  new ResizeObserver(syncArrows).observe(nodeList);
  // Observe each tile only until its first reveal, including horizontal paging.
  const reveal = new IntersectionObserver(entries => {
    let order = 0;
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      const tile = /** @type {HTMLElement} */ (entry.target);
      reveal.unobserve(tile);
      tile.classList.remove('awaiting-entry');
      if (still) continue;
      tile.style.setProperty('--lag', Math.min(7, order++) * 48 + 'ms');
      tile.classList.add('arriving');
    }
  });
  for (const tile of tiles) {
    tile.classList.add('awaiting-entry');
    reveal.observe(tile);
  }
  nodeList.addEventListener('animationend', event => {
    if (event.target instanceof HTMLParagraphElement) {
      event.target.closest('.node-card')?.classList.remove('arriving');
    }
  });
  const flightText = element('.flight-type');
  const farewell = element('.flight-end');
  let inReel = false;
  let reelScroll = 0;
  const cards = [element('.cast'), element('.film')];
  for (const card of cards) {
    const title = card.parentElement?.querySelector('h3')?.firstChild;
    if (title?.nodeType === Node.TEXT_NODE && title.textContent) {
      const letters = document.createElement('span');
      letters.className = 'letters';
      for (const [i, letter] of Array.from(title.textContent.trim()).entries()) {
        const cell = document.createElement('span');
        cell.textContent = letter;
        cell.style.transitionDelay = Math.round(105 * (1 - Math.sin(Math.PI*i/title.textContent.trim().length))) + i * 14 + 'ms';
        letters.appendChild(cell);
      }
      title.replaceWith(letters);
    }
    card.addEventListener('pointermove', (event) => {
      if (still || event.pointerType !== 'mouse') return;
      const box = card.getBoundingClientRect();
      const u = (event.clientX - box.left) / box.width - .5;
      const v = (event.clientY - box.top) / box.height - .5;
      card.style.rotate = -v + ' ' + u + ' 0 ' + Math.hypot(u,v) * 12 + 'deg';
    });
    card.addEventListener('pointerleave', () => { card.style.rotate = ''; });
  }
  const agent = element('#agent');
  const director = element('#director');
  const stage = element('.stage');
  // The same symbols the visitor saw in the node rail drift past at the end.
  const stickers = document.createElement('div');
  stickers.className = 'souvenirs';
  stickers.setAttribute('aria-hidden', 'true');
  const anchors = [[4,24,-22],[32,14,12],[55,23,-29],[88,28,17],[98,53,-13],
    [91,84,18],[55,85,32],[9,91,-8],[2,56,-19],[36,94,8],[83,6,-23],[13,12,27],[99,13,-16]];
  nodeList.querySelectorAll('.node-art').forEach((icon, i) => {
    if (!anchors[i]) return;
    const [x, y, tilt] = anchors[i];
    const item = /** @type {HTMLElement} */ (icon.cloneNode(true));
    item.className = 'souvenir';
    item.style.left = x + '%';
    item.style.top = y + '%';
    item.style.setProperty('--angle',tilt + 'deg');
    item.style.animationDelay = (-i * 1.36) + 's';
    stickers.append(item);
  });
  stage.append(stickers);
  const monitor = element('.monitor');
  const astronaut = element('.astronaut');
  const copy = element('.stage .section-copy');
  const curtain = /** @type {HTMLCanvasElement} */ (element('#agent canvas'));
  const shards = /** @type {HTMLCanvasElement} */ (element('.shards'));
  const sky = curtain.getContext('2d');
  const glass = shards.getContext('2d');
  let still = preference.matches;
  let frame = 0;
  let scrollChanged = true;
  let inHero = false;
  let inSky = false;
  let inNodes = false;
  let inStage = false;
  let heroScroll = 0;
  let stageScroll = 0;
  let stageTarget = 0, reelTarget = 0, lastTick = 0;
  const cardScroll = [-1, -1];
  /** @type {ReturnType<typeof import('./scene.js').createScenes>} */
  let paint = null;
  /** @type {typeof import('./tunnel.js').syncMovies | undefined} */
  let syncMovies;
  let requested = false;
  function startScenes() {
    if (requested || still || !window.WebGL2RenderingContext) return;
    requested = true;
    Promise.all([import('./scene.js'), import('./tunnel.js')]).then(([{ createScenes }, tunnel]) => {
      paint = createScenes(swarm, stage, agent, cards);
      if (paint) syncMovies = tunnel.syncMovies;
      root.toggleAttribute('data-webgl', !!paint && !still);
      refresh();
    }).catch((error) => {
      console.warn('Three.js 场景未加载，使用简化动效。', error);
    });
  }
  let skyScroll = 0;
  let lastPaint = -100;
  let mouseX = 0, mouseY = 0, x = 0, y = 0;

  /** @param {number} n */
  const clamp = (n) => Math.max(0, Math.min(1, n));
  /** @param {number} n @param {number} start @param {number} end */
  function smooth(n, start, end) {
    const t = clamp((n - start) / (end - start));
    return t * t * (3 - 2 * t);
  }

  /** @param {number} time */
  function drift(time) {
    x += (mouseX - x) * .085;
    y += (mouseY - y) * .085;
    crew.forEach((orb, i) => {
      const near = i >= 6 ? 1 : -.55;
      const phase = i * 2.4 + time * (.53 + (i % 3) * .09);
      const dx = Math.sin(phase) * 1.1 + x * near * 2;
      const dy = Math.cos(phase * .83) * 1.7 + y * near * 1.9;
      orb.style.translate = dx.toFixed(2) + 'vmin ' + dy.toFixed(2) + 'vmin';
      orb.style.rotate = (Math.sin(phase) * 5 + x * near * 6).toFixed(2) + 'deg';
    });
  }
  hero.addEventListener('pointermove', (event) => {
    if (event.pointerType !== 'mouse' || still) return;
    const rect = hero.getBoundingClientRect();
    mouseX = (event.clientX - rect.left) / rect.width * 2 - 1;
    mouseY = (event.clientY - rect.top) / rect.height * 2 - 1;
  });
  hero.addEventListener('pointerleave', () => { mouseX = mouseY = 0; });

  /* 远层星尘和光带预绘到两张纹理，近处粒子独立闪烁。 */
  const dust = document.createElement('canvas');
  const lights = document.createElement('canvas');
  const glints = Array.from({ length: 640 }, () => ({
    u: Math.random(), v: Math.random(), phase: Math.random() * 6.28
  }));

  /** @param {number} width @param {number} height */
  function prepareSky(width, height) {
    for (const layer of [dust, lights]) {
      layer.width = Math.floor(width * 1.2);
      layer.height = Math.floor(height * 1.2);
    }
    const stars = dust.getContext('2d');
    const beams = lights.getContext('2d');
    if (!stars || !beams) return;
    const w = dust.width, h = dust.height;
    const center = w * (w < h ? .58 : .64);
    const base = h * (w < h ? .52 : .77);
    const colors = ['#889dff', '#ddacff', '#698aff', '#fff4ff'];
    beams.globalCompositeOperation = 'lighter';
    for (let i = 0; i < 26; i++) {
      const u = (i - 12) / 12;
      const spread = .12 + .6 * Math.abs(u);
      const gradient = beams.createRadialGradient(0, 0, 0, 0, 0, 1);
      gradient.addColorStop(0, i % 4 === 0 ? '#ff97db' : '#9483ff');
      gradient.addColorStop(.4, '#643fa9');
      gradient.addColorStop(1, 'transparent');
      beams.save();
      beams.translate(center + u * w * .19, base - h * (.27 + .14 * Math.sin(i * 7)));
      beams.rotate(spread * u * .42 + .1);
      beams.scale(w * (.025 + .054 * Math.pow(Math.sin(i * 3.3), 2)), h * .58);
      beams.globalAlpha = .12 + .11 * Math.cos(i * 1.2);
      beams.fillStyle = gradient;
      beams.fillRect(-1, -1, 2, 2);
      beams.restore();
    }
    const count = Math.min(115000, Math.round(w * h * .054));
    for (let i = 0; i < count; i++) {
      const u = Math.random() * 2 - 1;
      const v = Math.random() * 2 - 1;
      const noise = (Math.random() + Math.random() + Math.random() - 1.5);
      let px = Math.random() * w, py = Math.random() * h;
      if (i % 3 === 0) {
        // 透视地平面，远处密集、近处散开。
        px = center + u * .55 * w;
        py = base + (v * .19 + noise * .09) * (Math.abs(u) + .18) * h - u * .085 * h;
      } else if (i % 3 === 1) {
        py = Math.random() * base;
        const lift = (base - py) / h;
        px = center + w * ((.1 + lift * .19) * Math.sin(u * 7) + noise * .12 - lift * .12);
      }
      stars.globalAlpha = (.09 + Math.random() ** 3 * .64) * (i % 3 === 2 ? .6 : 1);
      stars.fillStyle = colors[i % 4];
      const size = Math.random() ** 4 * 2 + .6;
      stars.fillRect(px, py, size, size);
    }
  }

  /** @param {number} time */
  function paintSky(time) {
    if (!sky) return;
    const w = curtain.width, h = curtain.height;
    if (!dust.width || dust.width !== Math.floor(w * 1.2) || dust.height !== Math.floor(h * 1.2)) prepareSky(w, h);
    const shift = (skyScroll - .5) * h;
    sky.clearRect(0, 0, w, h);
    sky.drawImage(lights, w * (-.1 + Math.sin(time * .28) * .055), -.1 * h + shift * .16);
    sky.drawImage(dust, w * (-.1 + Math.cos(time * .15) * .027), -.1 * h + shift * .12);
    sky.fillStyle = '#f5dfff';
    for (const spark of glints) {
      const t = spark.phase + time * .8;
      sky.globalAlpha = .8 * Math.sin(t) ** 4;
      sky.fillRect(spark.u * w + Math.sin(t * .37) * 23, (spark.v * h + h - time * 7 % h) % h, 2, 2);
    }
    sky.globalAlpha = 1;
  }

  /* 预设每块碎片的速度和转向。用同一滚动位置计算轨迹，回滚时可以原路收拢。 */
  const pieces = Array.from({ length: 112 }, (_, i) => ({
    angle: i * 2.4, velocity: .55 + Math.random() * .8, spin: Math.random() * 10 - 5,
    size: .008 + Math.random() ** 3 * .058, shade: ['#b6dbff', '#737eff', '#4556e3', '#dcdbfc'][i % 4]
  }));
  /** @param {number} t */
  function scatter(t) {
    if (!glass) return;
    const w = shards.width, h = shards.height;
    glass.clearRect(0, 0, w, h);
    if (t === 0) return;
    for (const piece of pieces) {
      const r = .12 + piece.velocity * t * .66;
      const size = piece.size * Math.min(w, h) * (1 + t);
      glass.save();
      glass.translate(w * (.5 + Math.cos(piece.angle) * r), h * (.48 + Math.sin(piece.angle) * r + .12 * t * t));
      glass.rotate(piece.angle + piece.spin * t);
      glass.scale(1, Math.cos(piece.spin * t * 2));
      glass.globalAlpha = (.5 + .34 * Math.sin(piece.angle)) * smooth(t, 0, .15);
      glass.fillStyle = piece.shade;
      glass.beginPath();
      glass.moveTo(-size, -size * .4);
      glass.lineTo(size * .85, size * .15);
      glass.lineTo(size * .25, size * .78);
      glass.fill();
      glass.restore();
    }
  }

  /** @param {number} p */
  function expand(p) {
    const small = innerWidth <= 820;
    const h = reel.clientHeight;
    const w = reel.clientWidth;
    const stretch = smooth(p, .17, .96);
    const start = Math.min(w * (small ? .68 : .42), h * (small ? .62 : .73));
    const end = Math.min(w * (small ? .94 : .9), h * 1.31);
    const left = small ? .39 : .26;
    const top = small ? .68 : .69;
    shot.style.setProperty('--width', start + (end - start) * stretch + 'px');
    shot.style.setProperty('--left', (left + (.5-left)*stretch)*100 + '%');
    shot.style.setProperty('--top', (top + (.54-top)*smooth(p,0,.74))*100 + '%');
    shot.style.setProperty('--type-in', String(smooth(p,.35,.54)));
    shot.style.setProperty('--lift', (1-smooth(p,.32,.58))*108 + '%');
    const fade = smooth(p, .03, .45);
    reelCopy.style.translate = '0 ' + (-fade * 42) + '%';
    reelCopy.style.opacity = String(1 - fade);
    path.style.strokeDashoffset = String(.87 - .87*smooth(p,-.07,.68));
    const clearance = small ? 0 : 32 * (1-smooth(p,.18,.5));
    ribbon.style.translate = '0 ' + (clearance-p*49) + '%';
  }

  /** @param {number} progress */
  function direct(progress) {
    const t = 7.5 + 21*progress;
    syncMovies?.(t);
    const leave = smooth(t,7.58,8.55);
    const wide = innerWidth > 820;
    if (!paint) {
      const move = smooth(progress, .05, .43);
      const fly = smooth(progress, .45, .93);
      const w = monitor.offsetWidth;
      const h = monitor.offsetHeight;
      const distance = wide ? (stage.clientWidth - w) / 2 - monitor.offsetLeft : 0;
      const rise = wide ? 0 : stage.clientHeight / 2 - monitor.offsetTop - h / 2;
      const scale = Math.min(innerWidth * .88 / w, stage.clientHeight * .79 / h);
      monitor.style.transform = 'perspective(120vw) translate(' + distance * move + 'px,' + rise * move +
        'px) rotateY(' + 9 * (1 - move) + 'deg) rotateZ(' + 5 * (1 - move) + 'deg) scale(' +
        (1 + (scale - 1) * move - .1 * fly) + ')';
      astronaut.style.transform = 'translate(-50%, -50%) rotate(' + (-10 + fly * 16) + 'deg) scale(' +
        (1 + fly * (wide ? .92 : 1.18)) + ')';
      scatter(smooth(progress, .47, 1));
    }
    copy.style.opacity = String(1 - leave);
    copy.style.visibility = leave === 1 ? 'hidden' : '';
    copy.style.translate = wide ? leave * 110 + '% 0' : '0 ' + leave * 70 + '%';
    stage.style.setProperty('--nightfall', String(smooth(t,8.05,8.91)));
    stage.style.setProperty('--landing', String(smooth(t,26.37,26.94)));
    stickers.hidden = t <= 27.03;
    if (!stickers.hidden) {
      const arrive = smooth(t,27.03,27.55);
      stickers.style.opacity = String(arrive);
      stickers.style.scale = String(.52 + arrive*.48);
    }
    stage.style.setProperty('--burst', String(smooth(progress, .5, .7)));
    const words = smooth(t,10.07,10.48) * (1-smooth(t,12.92,13.39));
    flightText.style.opacity = String(words);
    const pass = smooth(t,11.46,13.62);
    flightText.style.letterSpacing = (-.04 + pass*.65) + 'em';
    flightText.style.transform = 'scale(' + (1 / (1 - .96*pass)) + ')';
    const goodbye = smooth(t,27.25,27.9);
    farewell.style.opacity = String(goodbye);
    farewell.style.visibility = goodbye > .1 ? 'visible' : 'hidden';
    farewell.style.translate = '0 ' + (1-goodbye)*10 + 'vh';
  }

  /** @param {HTMLCanvasElement} canvas */
  function resizeCanvas(canvas) {
    const width = canvas.clientWidth, height = canvas.clientHeight;
    const ratio = Math.min(devicePixelRatio, 1.5, 1800 / Math.max(width, height));
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
  }

  const nav = element('#nav');
  function position() {
    const height = innerHeight;
    const head = nav.offsetHeight / 2;
    const heroBox = hero.getBoundingClientRect();
    const agentBox = agent.getBoundingClientRect();
    const rail = nodeList.getBoundingClientRect();
    inNodes = rail.top < height && rail.bottom > 0;
    const box = director.getBoundingClientRect();
    inHero = heroBox.bottom > 0 && heroBox.top < height;
    heroScroll = clamp(-heroBox.top / heroBox.height);
    inSky = agentBox.bottom > 0 && agentBox.top < height;
    skyScroll = clamp((height - agentBox.top) / (height + agentBox.height));
    const progress = clamp(-box.top / Math.max(1, box.height - stage.offsetHeight));
    stageTarget = progress;
    inStage = box.top < height && box.bottom > 0;
    if (!inStage) syncMovies?.();
    nav.classList.toggle('on-dark', (heroBox.top < head && heroBox.bottom > head) ||
      (agentBox.top < head && agentBox.bottom > head) || (!still && progress > .052 && box.bottom > head));
    nav.classList.toggle('floating', scrollY > head);
    if (still) return;
    const rb = track.getBoundingClientRect();
    inReel = rb.bottom > 0 && rb.top < height && !shot.classList.contains('is-demo');
    reelTarget = clamp(-rb.top / Math.max(1,rb.height - reel.offsetHeight));
    for (const [i, item] of cards.entries()) {
      const parent = item.parentElement;
      if (!parent) continue;
      const top = parent.getBoundingClientRect().top;
      cardScroll[i] = (height - top) / (height + item.offsetHeight);
      const behind = smooth(top / height, .4 - i*.045, 1);
      const side = i === 0 ? 1 : -1;
      item.style.transform = behind < .001 ? '' :
        'perspective(1350px) translateY(' + 3*behind + '%) rotateX(' + 18*behind +
        'deg) rotateY(' + side*behind*9 + 'deg) rotateZ(' + -side*behind*2.3 +
        'deg) scale(' + (1 - behind*.14) + ')';
      const labelTop = top + item.offsetHeight;
      parent.classList.toggle('revealed', labelTop < height*.99);
    }
    if (!inReel) reelScroll = reelTarget;
    if (!inStage) stageScroll = stageTarget;
  }

  function request() {
    if (!frame && !document.hidden) frame = requestAnimationFrame(tick);
  }
  function refresh() {
    scrollChanged = true;
    request();
  }
  /** @param {number} now */
  function tick(now) {
    frame = 0;
    const changed = scrollChanged;
    if (changed) {
      position();
      scrollChanged = false;
    }
    // Ease wheel notches without taking over page scroll, anchors or long seeks.
    const damping = 1 - Math.exp(-Math.min(50,now-lastTick)/76);
    lastTick = now;
    if (!still && inStage && (changed || stageScroll !== stageTarget)) {
      const d = stageTarget - stageScroll;
      stageScroll = !paint || Math.abs(d) > .06 || Math.abs(d) < .00005
        ? stageTarget : stageScroll + damping*d;
      direct(stageScroll);
    }
    if (!still && inReel && (changed || reelScroll !== reelTarget)) {
      const d = reelTarget - reelScroll;
      reelScroll = !paint || Math.abs(d) > .24 || Math.abs(d) < .0002
        ? reelTarget : reelScroll + damping*d;
      expand(reelScroll);
    }
    const time = now / 1000;
    let animate = false;
    if (!still && paint) {
      try {
        if (inHero) paint(swarm, time, heroScroll);
        if (inReel) paint(reel, time, reelScroll);
        if (inStage) paint(stage, time, stageScroll);
        if (inSky) paint(agent, time, skyScroll);
        if (inNodes) paint(nodes, time, 0);
        cardScroll.forEach((p, i) => {
          if (p > 0 && p < 1) {
            paint?.(cards[i], time, p);
            animate = true;
          }
        });
        animate ||= inStage || inReel || inNodes;
      } catch (error) {
        console.warn('Three.js 渲染中断，使用简化动效。', error);
        syncMovies?.();
        syncMovies = undefined;
        paint = null;
        root.removeAttribute('data-webgl');
        document.querySelectorAll('.is-3d').forEach((host) => host.classList.remove('is-3d'));
        refresh();
      }
    }
    if (!still && !paint && inHero) drift(time);
    if (inSky && (still || (!paint && now - lastPaint >= 32))) {
      paintSky(still ? 0 : time);
      lastPaint = now;
    }
    if (!still && (inHero || inSky || animate)) request();
  }

  function resize() {
    resizeCanvas(curtain);
    resizeCanvas(shards);
    refresh();
  }
  /** @param {boolean} paused */
  function setMotion(paused) {
    const before = director.getBoundingClientRect();
    const rb = track.getBoundingClientRect();
    still = paused;
    root.toggleAttribute('data-still', still);
    root.toggleAttribute('data-motion', !still);
    root.toggleAttribute('data-webgl', !!paint && !still);
    motion.setAttribute('aria-pressed', String(!still));
    motion.title = still ? '开启动效' : '暂停动效';
    if (still) {
      syncMovies?.();
      document.querySelectorAll('.is-3d').forEach((host) => host.classList.remove('is-3d'));
      for (const tile of tiles) tile.classList.remove('arriving');
      for (const el of [...crew, ...cards, shot, copy, stage, monitor, astronaut, reelCopy, ribbon, path, flightText, farewell]) el.removeAttribute('style');
      glass?.clearRect(0, 0, shards.width, shards.height);
    }
    // 切换动效时导演台变高或变矮，保持下方下载区在视口里的位置。
    if (before.bottom <= innerHeight) {
      scrollBy({ top: director.getBoundingClientRect().bottom - before.bottom, behavior: 'instant' });
    } else if (before.top <= 0) {
      director.scrollIntoView({ behavior: 'instant' });
    } else if (rb.bottom <= innerHeight) {
      scrollBy({ top: track.getBoundingClientRect().bottom - rb.bottom, behavior: 'instant' });
    } else if (rb.top < 0 && still) {
      track.scrollIntoView({ behavior: 'instant' });
    }
    resize();
    startScenes();
  }
  motion.hidden = false;
  motion.addEventListener('click', () => setMotion(!still));
  preference.addEventListener('change', () => setMotion(preference.matches));
  window.addEventListener('scroll', refresh, { passive: true });
  window.addEventListener('resize', resize);
  document.addEventListener('visibilitychange', () => {
    if (document.hidden) syncMovies?.();
    refresh();
  });
  new MutationObserver(() => {
    if (shot.classList.contains('is-demo')) {
      const box = track.getBoundingClientRect();
      if (box.top > 0 || box.bottom < reel.clientHeight) {
        scrollBy({top:box.top > 0 ? box.top : box.bottom - reel.clientHeight, behavior:'instant'});
      }
    }
    refresh();
  }).observe(shot, { attributes: true, attributeFilter: ['class'] });
  setMotion(still);
})();
