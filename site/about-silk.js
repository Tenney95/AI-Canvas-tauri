/* 与 about-horizon.webp 使用同一套 1860 × 846 坐标，只绘制白绸和水中的倒影。 */
(() => {
  'use strict';
  const hero = document.querySelector('.horizon');
  const canvas = hero.querySelector('canvas');
  const ctx = canvas.getContext('2d');
  const still = hero.querySelector('.silk-still');
  const toggle = document.getElementById('silk-toggle');
  const fabric = document.createElement('canvas');
  const surface = fabric.getContext('2d');
  if (!ctx || !surface) return;

  const { sin, cos, PI } = Math;
  const shoulderX = 932, shoulderY = 580, waterY = 651;
  const top = 330, width = 460, height = 300;
  const scale = 2;
  fabric.width = width * scale;
  fabric.height = height * scale;
  const silk = surface.createImageData(fabric.width, fabric.height);
  const pixels = silk.data;

  // 每一列有四组细褶。用相邻采样点间的固定转角递推，避免在像素循环里调用三角函数。
  const steps = 80;
  const waves = new Float64Array(16);
  function setWave(i, angle, arc) {
    waves[i] = sin(angle);
    waves[i + 1] = cos(angle);
    waves[i + 2] = sin(arc / steps);
    waves[i + 3] = cos(arc / steps);
  }

  // 沿布长逐列采样。根部的振幅为零，越靠近末梢，相位滞后与自由摆幅越大。
  function drawSilk(phase) {
    pixels.fill(0);
    const length = 425 + 8 * sin(phase - .3) + 4 * cos(2 * phase);
    for (let x = 0; x < length * scale; x++) {
      const u = x / (length * scale);
      const pin = Math.min(1, 16 * u);
      const arch = sin(PI * u);
      const wind = 8.5 * u - 2 * phase;
      const swell = sin(5 * u - phase + 1);
      const y = shoulderY - top - 105 * u - 28 * arch
        + u * (25 * swell + 24 * sin(wind + .7) + 7 * sin(16 * u - 3 * phase))
        + arch * (12 * sin(wind - .5) + 11 * sin(2 * PI * u + .5))
        + 12 * u ** 6 * sin(23 * u - 3 * phase + .4);
      const span = (5 * (1 - u) + 85 * arch ** .89 * (1.41 - 1.18 * u))
        * (1 + .16 * arch * sin(wind - 1) + .065 * pin * sin(17 * u - 3 * phase));
      const twist = .3 * pin * cos(wind - .6) + .64 * sin(5 * u + .8 * swell) * arch;
      const spread = cos(twist), depth = sin(twist);
      const fold = 7 * u + pin * (1.4 * sin(wind) + .8 * cos(12 * u - 3 * phase));
      const pleat = 5.1 * u + pin * (cos(6 * u - phase) - 1.3 * sin(wind));
      const bias = pin * sin(17 * u - 2 * phase);
      const fan = 10 * pin * cos(5 * u - phase);
      setWave(0, fold, 15);
      setWave(4, -pleat, 35 + fan);
      setWave(8, fold + bias, 67 - fan);
      setWave(12, 2 * pleat - fold, 112 + 2 * fan);
      let prevY, prevZ;

      // 横截面的纵深形成起伏的褶皱。由表面法线求明暗，交叠处累积透光率。
      for (let j = 0; j <= steps; j++) {
        const v = j / steps;
        const py = scale * (y + span * ((v - .5) * spread
          + .051 * waves[0] + .024 * waves[4] + .009 * waves[8] + .004 * waves[12]));
        const pz = scale * span * ((v - .5) * depth
          + .081 * waves[1] + .031 * waves[5] + .014 * waves[9] + .005 * waves[13]);
        if (j > 0) {
          const dy = py - prevY, dz = pz - prevZ;
          const normal = dz / Math.sqrt(dy * dy + dz * dz + .00001);
          const grazing = normal * normal * normal * normal;
          const hem = j === 1 || j === steps;
          const shade = hem ? 0 : Math.max(0, 28 - 18 * normal - 19 * grazing + 10 * waves[0] + 6 * waves[5]);
          const opacity = hem ? .96 : .78 + .15 * grazing + .065 * waves[5];
          const end = Math.ceil(Math.max(py, prevY) - .5);
          for (let row = Math.ceil(Math.min(py, prevY) - .5); row < end; row++) {
            const i = 4 * (row * fabric.width + x);
            const alpha = opacity + pixels[i + 3] / 255 * (1 - opacity);
            const mix = opacity / alpha;
            pixels[i] += mix * (255 - shade - pixels[i]);
            pixels[i + 1] += mix * (254 - .86 * shade - pixels[i + 1]);
            pixels[i + 2] += mix * (251 - .58 * shade - pixels[i + 2]);
            pixels[i + 3] = 255 * alpha;
          }
        }
        prevY = py;
        prevZ = pz;
        for (let k = 0; k < waves.length; k += 4) {
          const s = waves[k], c = waves[k + 1];
          waves[k] = s * waves[k + 3] + c * waves[k + 2];
          waves[k + 1] = c * waves[k + 3] - s * waves[k + 2];
        }
      }
    }
    surface.putImageData(silk, 0, 0);
    ctx.clearRect(shoulderX - 16, top, width + 32, canvas.height - top);
    ctx.drawImage(fabric, shoulderX, top, width, height);

    // 水线在脚下。逐行取倒置的布面，波纹只扰动倒影，不移动人物或地平线。
    for (let row = 0; row < canvas.height - waterY; row++) {
      const wave = sin(row * 1.9 - phase * 3) + .65 * sin(row * .47 + phase * 2);
      const offset = wave * Math.max(0, row - 72) * .062;
      const srcY = (waterY - row + 1.4 * wave - top) * scale;
      ctx.globalAlpha = (.39 + .15 * wave) * (1 - row / 430);
      ctx.drawImage(fabric, 0, srcY, fabric.width, scale, shoulderX + offset, waterY + row, width, 1);
    }
    ctx.globalAlpha = 1;
  }

  const reduced = matchMedia('(prefers-reduced-motion: reduce)');
  let visible = false;
  let paused = false;
  let frame = 0, previous = null, elapsed = 0;
  function showAnimation(show) {
    toggle.hidden = !show;
    canvas.hidden = !show;
    still.hidden = show;
  }
  function animate(now) {
    if (previous === null || now - previous >= 1000 / 30 - 1) {
      if (previous !== null) elapsed = (elapsed + now - previous) % 8000;
      previous = now;
      drawSilk(2 * PI * elapsed / 8000);
      // 首帧真正绘制后再替换静帧，避免图片与画布切换时白绸闪失。
      if (canvas.hidden) showAnimation(true);
    }
    frame = requestAnimationFrame(animate);
  }
  function sync() {
    cancelAnimationFrame(frame);
    previous = null;
    if (reduced.matches) showAnimation(false);
    else if (paused) showAnimation(true);
    if (!reduced.matches && visible && !document.hidden && !paused) frame = requestAnimationFrame(animate);
  }
  toggle.addEventListener('click', () => {
    paused = !paused;
    toggle.setAttribute('aria-label', paused ? '播放飘带动效' : '暂停飘带动效');
    toggle.classList.toggle('paused', paused);
    sync();
  });
  const observer = new IntersectionObserver(([entry]) => {
    // 跳到下一节时，两条边恰好相接仍然会被判定为 isIntersecting。
    visible = entry.intersectionRatio >= .001;
    sync();
  }, { threshold: .001 });
  observer.observe(hero);
  document.addEventListener('visibilitychange', sync);
  reduced.addEventListener('change', sync);
})();
