export interface GlassShard {
  x: number;
  y: number;
  vx: number;
  vy: number;
  rot: number;
  vRot: number;
  r1: number;
  r2: number;
  r3: number;
  color: string;
  alpha: number;
}

export function createScreenShatterShards(
  w: number,
  h: number,
  accentColor: string,
  count = 28
): GlassShard[] {
  const shards: GlassShard[] = [];
  const cx = w * 0.5;
  const cy = h * 0.42;
  for (let i = 0; i < count; i++) {
    const ang = (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.3;
    const dist = Math.random() * Math.min(w, h) * 0.22;
    const speed = 6 + Math.random() * 12;
    shards.push({
      x: cx + Math.cos(ang) * dist,
      y: cy + Math.sin(ang) * dist,
      vx: Math.cos(ang) * speed,
      vy: Math.sin(ang) * speed - 1.5,
      rot: Math.random() * Math.PI * 2,
      vRot: (Math.random() - 0.5) * 0.25,
      r1: 12 + Math.random() * 26,
      r2: 10 + Math.random() * 22,
      r3: 10 + Math.random() * 24,
      color: i % 3 === 0 ? '#ffffff' : i % 2 === 0 ? '#00e5ff' : accentColor,
      alpha: 0.9,
    });
  }
  return shards;
}

export function updateAndDrawGlassShards(
  ctx: CanvasRenderingContext2D,
  shards: GlassShard[],
  dt: number
): void {
  for (let i = shards.length - 1; i >= 0; i--) {
    const s = shards[i];
    s.x += s.vx;
    s.y += s.vy;
    s.vy += 0.22;
    s.rot += s.vRot;
    s.alpha -= dt * 2.1;
    if (s.alpha <= 0) {
      shards.splice(i, 1);
      continue;
    }
    ctx.save();
    ctx.globalAlpha = Math.max(0, s.alpha * 0.45);
    ctx.translate(s.x, s.y);
    ctx.rotate(s.rot);
    ctx.fillStyle = s.color;
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 1.2;
    ctx.beginPath();
    ctx.moveTo(0, -s.r1);
    ctx.lineTo(s.r2, s.r3 * 0.6);
    ctx.lineTo(-s.r3, s.r2 * 0.5);
    ctx.closePath();
    ctx.fill();
    ctx.stroke();
    ctx.restore();
  }
}

/** Ambient clockwork gears + rising Dark Hour motes (spin faster with combo). */
export function drawTartarusClockworkBg(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  nowPerf: number,
  combo: number,
  accentColor: string,
  isFever: boolean
): void {
  const speedMul = 1 + Math.min(3, combo * 0.03) + (isFever ? 2 : 0);
  const rot = nowPerf * 0.00025 * speedMul;

  const drawGear = (gx: number, gy: number, radius: number, teeth: number, dir: number) => {
    ctx.save();
    ctx.translate(gx, gy);
    ctx.rotate(rot * dir);
    ctx.strokeStyle = isFever ? 'rgba(255, 224, 71, 0.16)' : 'rgba(0, 229, 255, 0.1)';
    ctx.lineWidth = 2;
    ctx.beginPath();
    ctx.arc(0, 0, radius * 0.76, 0, Math.PI * 2);
    ctx.stroke();
    ctx.beginPath();
    for (let i = 0; i < teeth; i++) {
      const a0 = (i / teeth) * Math.PI * 2;
      const a1 = ((i + 0.45) / teeth) * Math.PI * 2;
      ctx.moveTo(Math.cos(a0) * radius * 0.78, Math.sin(a0) * radius * 0.78);
      ctx.lineTo(Math.cos(a0) * radius, Math.sin(a0) * radius);
      ctx.lineTo(Math.cos(a1) * radius, Math.sin(a1) * radius);
      ctx.lineTo(Math.cos(a1) * radius * 0.78, Math.sin(a1) * radius * 0.78);
    }
    ctx.stroke();
    for (let s = 0; s < 4; s++) {
      const sa = (s / 4) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(0, 0);
      ctx.lineTo(Math.cos(sa) * radius * 0.75, Math.sin(sa) * radius * 0.75);
      ctx.stroke();
    }
    ctx.restore();
  };

  drawGear(w * 0.1, h * 0.6, Math.min(w, h) * 0.28, 16, 1);
  drawGear(w * 0.9, h * 0.68, Math.min(w, h) * 0.22, 12, -1.3);

  ctx.save();
  for (let i = 0; i < 14; i++) {
    const seed = i * 97.31;
    const px = (seed * 37) % w;
    const py = h - (((nowPerf * 0.035 * speedMul + seed * 19) % (h + 40)) - 20);
    ctx.fillStyle = i % 2 === 0 ? '#84ff9f' : accentColor;
    ctx.globalAlpha = 0.26;
    ctx.beginPath();
    ctx.arc(px, py, 1.8 + (i % 3) * 1.3, 0, Math.PI * 2);
    ctx.fill();
  }
  ctx.restore();
}

/** Original crescent-moon emblem used in banners. */
function drawMoonEmblem(ctx: CanvasRenderingContext2D, x: number, y: number, r: number, color: string) {
  ctx.save();
  ctx.translate(x, y);
  ctx.fillStyle = color;
  ctx.beginPath();
  ctx.arc(0, 0, r, 0, Math.PI * 2);
  ctx.fill();
  ctx.fillStyle = '#04102e';
  ctx.beginPath();
  ctx.arc(r * 0.38, -r * 0.2, r * 0.8, 0, Math.PI * 2);
  ctx.fill();
  ctx.strokeStyle = '#ffffff';
  ctx.lineWidth = 2;
  ctx.beginPath();
  ctx.arc(0, 0, r + 5, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
}

/** Diagonal kinetic banner (drawn behind the highway so notes stay readable). */
export function drawCutInBanner(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  title: string,
  subtitle: string,
  color: string,
  timer: number,
  maxTimer: number,
  nowPerf: number,
  big: boolean
): void {
  const enterProg = Math.min(1, (maxTimer - timer) / 0.14);
  const exitAlpha = Math.min(1, timer / 0.22);
  const slideOffset = (1 - enterProg) * w * 0.6;

  ctx.save();
  ctx.globalAlpha = exitAlpha * 0.94;
  ctx.translate(w * 0.5 + slideOffset, h * 0.24);
  ctx.rotate(-0.085);

  const stripH = big ? 78 : 62;
  const halfH = stripH * 0.5;

  // Layered zero-allocation fill (avoids creating a CanvasGradient every frame during gameplay)
  ctx.fillStyle = '#030d24';
  ctx.fillRect(-w, -halfH, w * 2, stripH);
  ctx.fillStyle = '#08204d';
  ctx.fillRect(-w * 0.35, -halfH, w * 1.35, stripH);
  ctx.save();
  ctx.globalAlpha = exitAlpha * 0.22;
  ctx.fillStyle = color;
  ctx.fillRect(w * 0.08, -halfH, w * 0.92, stripH);
  ctx.restore();

  ctx.strokeStyle = 'rgba(255,255,255,0.14)';
  ctx.lineWidth = 1.5;
  for (let i = 0; i < 8; i++) {
    const ly = -halfH + 8 + ((i * 11) % (stripH - 12));
    const lx = -w * 0.6 + ((nowPerf * 1.8 + i * 190) % (w * 1.2));
    ctx.beginPath();
    ctx.moveTo(lx, ly);
    ctx.lineTo(lx + 140, ly);
    ctx.stroke();
  }

  drawMoonEmblem(ctx, -w * 0.2, 0, big ? 22 : 17, color);

  ctx.fillStyle = '#ffffff';
  ctx.fillRect(-w, -halfH - 3, w * 2, 3);
  ctx.fillStyle = color;
  ctx.fillRect(-w, -halfH, w * 2, 4);
  ctx.fillRect(-w, halfH - 4, w * 2, 5);

  ctx.textAlign = 'left';
  ctx.font = `italic 900 ${big ? 26 : 22}px "Anton", sans-serif`;
  ctx.fillStyle = '#020617';
  ctx.fillText(title, -w * 0.13 + 2, -1);
  ctx.fillStyle = color;
  ctx.fillText(title, -w * 0.13, -3);
  ctx.font = 'italic 700 12px "Chakra Petch", sans-serif';
  ctx.fillStyle = '#ffffff';
  ctx.fillText(subtitle, -w * 0.13, 17);
  ctx.restore();
}

/** End-of-song finisher (slashes, then CLEAR card). */
export function drawAllOutAttackFinale(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  rank: string,
  progress01: number
): void {
  ctx.save();
  const isCardPhase = progress01 >= 0.36;

  const bg = ctx.createLinearGradient(0, 0, w, h);
  if (!isCardPhase) {
    bg.addColorStop(0, '#020617');
    bg.addColorStop(0.5, '#0b2559');
    bg.addColorStop(1, '#be123c');
  } else {
    bg.addColorStop(0, '#e11d48');
    bg.addColorStop(0.48, '#04102e');
    bg.addColorStop(1, '#00b4d8');
  }
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, w, h);

  ctx.fillStyle = 'rgba(255,255,255,0.12)';
  ctx.beginPath();
  ctx.moveTo(0, h * 0.18);
  ctx.lineTo(w, 0);
  ctx.lineTo(w, h * 0.42);
  ctx.closePath();
  ctx.fill();

  ctx.textAlign = 'center';
  if (!isCardPhase) {
    const slashCount = Math.min(9, Math.floor((progress01 / 0.36) * 10) + 1);
    for (let i = 0; i < slashCount; i++) {
      const y0 = (i * 73) % h;
      const y1 = h - ((i * 91) % h);
      ctx.strokeStyle = i % 2 === 0 ? '#ffffff' : '#00e5ff';
      ctx.lineWidth = 6 + (i % 3) * 4;
      ctx.beginPath();
      ctx.moveTo(-20, y0);
      ctx.lineTo(w + 20, y1);
      ctx.stroke();
    }
    ctx.font = 'italic 900 44px "Anton", sans-serif';
    ctx.fillStyle = '#ffffff';
    ctx.fillText('ALL-OUT ATTACK!!', w * 0.5, h * 0.52);
  } else {
    const p2 = Math.min(1, (progress01 - 0.36) / 0.18);
    const scale = 1.25 - 0.25 * p2;
    ctx.save();
    ctx.translate(w * 0.5, h * 0.44);
    ctx.scale(scale, scale);
    drawMoonEmblem(ctx, 0, -46, 30, '#84ff9f');
    ctx.rotate(-0.05);
    ctx.fillStyle = '#020617';
    ctx.strokeStyle = '#ffffff';
    ctx.lineWidth = 4;
    ctx.fillRect(-230, 4, 460, 78);
    ctx.strokeRect(-230, 4, 460, 78);
    ctx.fillStyle = '#00e5ff';
    ctx.font = 'italic 900 36px "Anton", sans-serif';
    ctx.fillText('DARK HOUR CLEAR!', 0, 46);
    ctx.fillStyle = '#ffe047';
    ctx.font = 'italic 800 15px "Chakra Petch", sans-serif';
    ctx.fillText(`RANK ${rank}`, 0, 70);
    ctx.restore();

    ctx.fillStyle = 'rgba(255,255,255,0.75)';
    ctx.font = '700 12px "Chakra Petch", sans-serif';
    ctx.fillText('TOQUE OU APERTE QUALQUER TECLA PARA VER O RESULTADO', w * 0.5, h - 18);
  }
  ctx.restore();
}
