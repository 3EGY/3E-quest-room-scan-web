// Core reconstruction logic for the Quest room-scan prototype.
// Points are [x, y, z] in metres, in a local-floor-like coordinate system:
// x/z are horizontal, y is up.

const EPS = 1e-9;

export function voxelDownsample(points, size = 0.045) {
  const cells = new Map();
  for (const p of points) {
    if (!p || !Number.isFinite(p[0]) || !Number.isFinite(p[1]) || !Number.isFinite(p[2])) continue;
    const key = `${Math.floor(p[0] / size)},${Math.floor(p[1] / size)},${Math.floor(p[2] / size)}`;
    const cell = cells.get(key);
    if (cell) {
      cell[0] += p[0]; cell[1] += p[1]; cell[2] += p[2]; cell[3] += 1;
    } else {
      cells.set(key, [p[0], p[1], p[2], 1]);
    }
  }
  return [...cells.values()].map(c => [c[0] / c[3], c[1] / c[3], c[2] / c[3]]);
}

function percentile(sorted, q) {
  if (!sorted.length) return 0;
  const i = Math.min(sorted.length - 1, Math.max(0, Math.floor(q * sorted.length)));
  return sorted[i];
}

function refinedMode(values, centre, radius = 0.18, bin = 0.03) {
  const bins = new Map();
  for (const v of values) {
    if (Math.abs(v - centre) > radius) continue;
    const k = Math.round(v / bin);
    bins.set(k, (bins.get(k) || 0) + 1);
  }
  let bestK = Math.round(centre / bin), bestN = -1;
  for (const [k, n] of bins) if (n > bestN) { bestN = n; bestK = k; }
  const near = values.filter(v => Math.abs(v - bestK * bin) < bin * 1.5);
  return near.length ? near.reduce((a, b) => a + b, 0) / near.length : centre;
}

export function estimateLevels(points) {
  const ys = points.map(p => p[1]).sort((a, b) => a - b);
  if (!ys.length) return { floorY: 0, ceilingY: 2.7, height: 2.7 };
  let floorY = refinedMode(ys, percentile(ys, 0.02));
  let ceilingY = refinedMode(ys, percentile(ys, 0.98));
  // local-floor normally puts the floor near y=0; keep that prior when plausible.
  if (Math.abs(floorY) < 0.35) floorY = 0;
  if (ceilingY - floorY < 1.8) ceilingY = floorY + 2.7;
  if (ceilingY - floorY > 6) ceilingY = floorY + 6;
  return { floorY, ceilingY, height: ceilingY - floorY };
}

function angleDiff180(a, b) {
  let d = Math.abs(a - b) % Math.PI;
  return Math.min(d, Math.PI - d);
}

function segmentOverlap(a, b) {
  // Project b endpoints onto a's direction and measure overlap with a.
  const dx = a.x2 - a.x1, dz = a.z2 - a.z1;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len, uz = dz / len;
  const t1 = (b.x1 - a.x1) * ux + (b.z1 - a.z1) * uz;
  const t2 = (b.x2 - a.x1) * ux + (b.z2 - a.z1) * uz;
  const lo = Math.max(0, Math.min(t1, t2));
  const hi = Math.min(len, Math.max(t1, t2));
  return Math.max(0, hi - lo);
}

function classifyGap(points, line, t0, t1, floorY, ceilingY) {
  const { nx, nz, rho, dx, dz } = line;
  let low = 0, mid = 0, high = 0, top = 0;
  for (const p of points) {
    const dist = Math.abs(p[0] * nx + p[2] * nz - rho);
    if (dist > 0.09) continue;
    const t = p[0] * dx + p[2] * dz;
    if (t < t0 + 0.05 || t > t1 - 0.05) continue;
    const y = p[1] - floorY;
    if (y >= 0 && y < 0.8) low++;
    else if (y >= 0.8 && y < 1.5) mid++;
    else if (y >= 1.5 && y < 2.15) high++;
    else if (y >= 2.15 && p[1] <= ceilingY + 0.05) top++;
  }
  const width = t1 - t0;
  if (low > 8 && mid < 5 && high < 8) {
    return { type: 'window', sillHeight: 0.9, headerHeight: 2.1, confidence: 0.62 };
  }
  if (low < 8 && mid < 8 && width >= 0.55 && width <= 1.6) {
    return { type: 'door', sillHeight: 0, headerHeight: 2.1, confidence: 0.66 };
  }
  return { type: 'opening', sillHeight: 0, headerHeight: Math.min(2.4, ceilingY - floorY), confidence: 0.45 };
}

export function detectWalls(points, floorY, ceilingY) {
  let candidates = points.filter(p => p[1] > floorY + 0.32 && p[1] < ceilingY - 0.22);
  // Bound Hough-transform work so returning from XR cannot freeze the page.
  if (candidates.length > 22000) {
    const stride = Math.ceil(candidates.length / 22000);
    candidates = candidates.filter((_, i) => i % stride === 0);
  }
  if (candidates.length < 80) return { walls: [], openings: [], candidateCount: candidates.length };

  // Hough transform over vertical planes projected to XZ.
  const thetaSteps = 90;
  const rhoBin = 0.05;
  const bins = new Map();
  const trig = [];
  for (let i = 0; i < thetaSteps; i++) {
    const theta = i * Math.PI / thetaSteps;
    trig.push([Math.cos(theta), Math.sin(theta)]);
  }
  for (const p of candidates) {
    for (let i = 0; i < thetaSteps; i++) {
      const rho = p[0] * trig[i][0] + p[2] * trig[i][1];
      const key = i * 100000 + Math.round(rho / rhoBin) + 50000;
      bins.set(key, (bins.get(key) || 0) + 1);
    }
  }
  const ranked = [...bins.entries()]
    .map(([key, count]) => {
      const thetaIndex = Math.floor(key / 100000);
      const rhoIndex = (key % 100000) - 50000;
      return { thetaIndex, theta: thetaIndex * Math.PI / thetaSteps, rho: rhoIndex * rhoBin, count };
    })
    .sort((a, b) => b.count - a.count);

  const minSupport = Math.max(45, candidates.length * 0.012);
  const peaks = [];
  for (const peak of ranked) {
    if (peak.count < minSupport || peaks.length >= 18) break;
    const suppressed = peaks.some(q => {
      const dTheta = angleDiff180(peak.theta, q.theta);
      if (dTheta > 0.07) return false;
      return Math.abs(peak.rho - q.rho) < 0.16;
    });
    if (!suppressed) peaks.push(peak);
  }

  const rawSegments = [];
  const openings = [];
  let wallId = 1, openingId = 1;

  for (const peak of peaks) {
    const nx = Math.cos(peak.theta), nz = Math.sin(peak.theta);
    const dx = -nz, dz = nx; // direction along wall
    const inliers = [];
    for (const p of candidates) {
      const dist = p[0] * nx + p[2] * nz - peak.rho;
      if (Math.abs(dist) <= 0.065) {
        inliers.push({ t: p[0] * dx + p[2] * dz, y: p[1] });
      }
    }
    if (inliers.length < minSupport) continue;
    inliers.sort((a, b) => a.t - b.t);

    // Split the line into occupied runs; gaps become candidate openings.
    const runs = [];
    let start = inliers[0].t, prev = inliers[0].t, run = [inliers[0]];
    for (let i = 1; i < inliers.length; i++) {
      const item = inliers[i];
      if (item.t - prev > 0.42) {
        runs.push({ t0: start, t1: prev, items: run });
        start = item.t; run = [];
      }
      run.push(item); prev = item.t;
    }
    runs.push({ t0: start, t1: prev, items: run });

    const usefulRuns = runs.filter(r => r.t1 - r.t0 >= 0.65 && r.items.length >= 25);
    const line = { nx, nz, dx, dz, rho: peak.rho };
    const baseX = nx * peak.rho, baseZ = nz * peak.rho;

    for (const r of usefulRuns) {
      const yBins = new Set(r.items.map(i => Math.floor((i.y - floorY) / 0.25)));
      const coverage = Math.min(1, yBins.size / Math.max(4, (ceilingY - floorY - 0.5) / 0.25));
      const length = r.t1 - r.t0;
      // A real wall is occupied along most of its length. This rejects
      // diagonal Hough lines that only clip two perpendicular walls.
      const tBins = new Map();
      for (const item of r.items) {
        const k = Math.floor((item.t - r.t0) / 0.12);
        tBins.set(k, (tBins.get(k) || 0) + 1);
      }
      const expectedBins = Math.max(1, Math.ceil(length / 0.12));
      const occupiedBins = [...tBins.values()].filter(n => n >= 5).length;
      const occupancy = occupiedBins / expectedBins;
      if (coverage < 0.4 || occupancy < 0.5) continue;
      const score = r.items.length * (0.35 + coverage) * occupancy * Math.min(2, length);
      rawSegments.push({
        id: `wall-${wallId++}`,
        type: 'wall',
        x1: baseX + dx * r.t0, z1: baseZ + dz * r.t0,
        x2: baseX + dx * r.t1, z2: baseZ + dz * r.t1,
        length,
        support: r.items.length,
        verticalCoverage: coverage,
        confidence: Math.min(0.96, 0.35 + coverage * 0.4 + Math.min(0.2, r.items.length / 2500)),
        score,
        angle: Math.atan2(dz, dx),
        deleted: false
      });
    }

    for (let i = 0; i + 1 < usefulRuns.length; i++) {
      const gap0 = usefulRuns[i].t1, gap1 = usefulRuns[i + 1].t0;
      const width = gap1 - gap0;
      if (width < 0.42 || width > 2.4) continue;
      const cls = classifyGap(points, line, gap0, gap1, floorY, ceilingY);
      const mid = (gap0 + gap1) / 2;
      openings.push({
        id: `opening-${openingId++}`,
        type: cls.type,
        x1: baseX + dx * gap0, z1: baseZ + dz * gap0,
        x2: baseX + dx * gap1, z2: baseZ + dz * gap1,
        centerX: baseX + dx * mid, centerZ: baseZ + dz * mid,
        width,
        sillHeight: cls.sillHeight,
        headerHeight: cls.headerHeight,
        confidence: cls.confidence,
        deleted: false
      });
    }

    // Windows do not split a wall run because sill and lintel points remain.
    // Detect them as a horizontal band with low/top wall but missing middle.
    if (usefulRuns.length) {
      const extent0 = Math.min(...usefulRuns.map(r => r.t0));
      const extent1 = Math.max(...usefulRuns.map(r => r.t1));
      const binSize = 0.1;
      const binCount = Math.ceil((extent1 - extent0) / binSize);
      const bands = Array.from({ length: binCount }, () => ({ low: 0, mid: 0, high: 0, top: 0 }));
      for (const p of points) {
        if (Math.abs(p[0] * nx + p[2] * nz - peak.rho) > 0.09) continue;
        const t = p[0] * dx + p[2] * dz;
        const idx = Math.floor((t - extent0) / binSize);
        if (idx < 0 || idx >= binCount) continue;
        const y = p[1] - floorY;
        if (y >= 0 && y < 0.8) bands[idx].low++;
        else if (y >= 0.8 && y < 1.5) bands[idx].mid++;
        else if (y >= 1.5 && y < 2.15) bands[idx].high++;
        else if (y >= 2.15 && p[1] <= ceilingY + 0.05) bands[idx].top++;
      }
      const binType = b => {
        if (b.low >= 2 && b.top >= 2 && b.mid <= 4 && b.high <= 4) return 'window';
        if (b.low <= 2 && b.mid <= 4 && b.high <= 4 && b.top >= 2) return 'door';
        return null;
      };
      let i = 0;
      while (i < binCount) {
        const type = binType(bands[i]);
        if (!type) { i++; continue; }
        let j = i;
        while (j + 1 < binCount && binType(bands[j + 1]) === type) j++;
        const t0 = extent0 + i * binSize;
        const t1 = extent0 + (j + 1) * binSize;
        const width = t1 - t0;
        const maxWidth = type === 'door' ? 1.9 : 2.8;
        if (width >= 0.45 && width <= maxWidth && i > 1 && j < binCount - 2) {
          const mid = (t0 + t1) / 2;
          openings.push({
            id: `opening-${openingId++}`,
            type,
            x1: baseX + dx * t0, z1: baseZ + dz * t0,
            x2: baseX + dx * t1, z2: baseZ + dz * t1,
            centerX: baseX + dx * mid, centerZ: baseZ + dz * mid,
            width,
            sillHeight: type === 'window' ? 0.9 : 0,
            headerHeight: 2.1,
            confidence: 0.68, deleted: false
          });
        }
        i = j + 1;
      }
    }
  }

  // Most buildings are dominated by two perpendicular wall directions.
  // Keep those, plus any long segment that may be a genuine angled wall.
  if (rawSegments.length > 4) {
    let bestAngle = rawSegments[0].angle, bestWeight = -1;
    for (let a = 0; a < Math.PI; a += Math.PI / 36) {
      let weight = 0;
      for (const seg of rawSegments) {
        const d = Math.min(angleDiff180(seg.angle, a), angleDiff180(seg.angle, a + Math.PI / 2));
        if (d < 0.18) weight += seg.length * seg.confidence;
      }
      if (weight > bestWeight) { bestWeight = weight; bestAngle = a; }
    }
    for (let i = rawSegments.length - 1; i >= 0; i--) {
      const seg = rawSegments[i];
      const d = Math.min(angleDiff180(seg.angle, bestAngle), angleDiff180(seg.angle, bestAngle + Math.PI / 2));
      if (d > 0.21 && seg.length < 1.8) rawSegments.splice(i, 1);
    }
  }

  // Remove duplicate/near-duplicate wall segments, keeping the best score.
  rawSegments.sort((a, b) => b.score - a.score);
  const walls = [];
  for (const seg of rawSegments) {
    const duplicate = walls.some(other => {
      if (angleDiff180(seg.angle, other.angle) > 0.22) return false;
      const mx = (seg.x1 + seg.x2) / 2, mz = (seg.z1 + seg.z2) / 2;
      const odx = other.x2 - other.x1, odz = other.z2 - other.z1;
      const olen = Math.hypot(odx, odz) || 1;
      const dist = Math.abs((mx - other.x1) * odz - (mz - other.z1) * odx) / olen;
      const overlap = segmentOverlap(other, seg);
      return dist < 0.18 && overlap > Math.min(seg.length, other.length) * 0.35;
    });
    if (!duplicate) walls.push(seg);
  }

  // Dedupe openings that were found from neighbouring Hough peaks.
  const uniqueOpenings = [];
  for (const op of openings.sort((a, b) => b.confidence - a.confidence)) {
    if (!uniqueOpenings.some(o => Math.hypot(o.centerX - op.centerX, o.centerZ - op.centerZ) < 0.35)) {
      uniqueOpenings.push(op);
    }
  }
  return { walls, openings: uniqueOpenings, candidateCount: candidates.length };
}

export function convexHull(points2d) {
  const pts = [...new Map(points2d.map(p => [`${p[0].toFixed(3)},${p[1].toFixed(3)}`, p])).values()]
    .sort((a, b) => a[0] - b[0] || a[1] - b[1]);
  if (pts.length < 3) return pts;
  const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
  const lower = [], upper = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= EPS) lower.pop();
    lower.push(p);
  }
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= EPS) upper.pop();
    upper.push(p);
  }
  lower.pop(); upper.pop();
  return lower.concat(upper);
}

export function polygonArea(poly) {
  let area = 0;
  for (let i = 0; i < poly.length; i++) {
    const [x1, z1] = poly[i];
    const [x2, z2] = poly[(i + 1) % poly.length];
    area += x1 * z2 - x2 * z1;
  }
  return Math.abs(area / 2);
}

export function reconstruct(rawPoints, options = {}) {
  const points = voxelDownsample(rawPoints, options.voxelSize || 0.045);
  const { floorY, ceilingY, height } = estimateLevels(points);
  const { walls, openings, candidateCount } = detectWalls(points, floorY, ceilingY);
  const floorPoints = points.filter(p => Math.abs(p[1] - floorY) < 0.12).map(p => [p[0], p[2]]);
  const wallEnds = walls.flatMap(w => [[w.x1, w.z1], [w.x2, w.z2]]);
  const floorPolygon = convexHull(wallEnds.length >= 4 ? wallEnds : floorPoints);
  const xs = points.map(p => p[0]), zs = points.map(p => p[2]);
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    units: 'metres',
    floorY, ceilingY, height,
    walls, openings, floorPolygon,
    floorArea: polygonArea(floorPolygon),
    bounds: points.length ? {
      minX: Math.min(...xs), maxX: Math.max(...xs),
      minZ: Math.min(...zs), maxZ: Math.max(...zs)
    } : null,
    stats: { rawPointCount: rawPoints.length, voxelPointCount: points.length, wallCandidateCount: candidateCount }
  };
}

function active(model) {
  return {
    walls: model.walls.filter(w => !w.deleted),
    openings: model.openings.filter(o => !o.deleted)
  };
}

export function makeDXF(model) {
  const { walls, openings } = active(model);
  const lines = ['0', 'SECTION', '2', 'ENTITIES'];
  const addLine = (layer, x1, z1, x2, z2) => {
    lines.push('0', 'LINE', '8', layer,
      '10', x1.toFixed(4), '20', (-z1).toFixed(4), '30', '0.0',
      '11', x2.toFixed(4), '21', (-z2).toFixed(4), '31', '0.0');
  };
  for (const w of walls) addLine('WALL', w.x1, w.z1, w.x2, w.z2);
  for (const o of openings) addLine(o.type.toUpperCase(), o.x1, o.z1, o.x2, o.z2);
  const poly = model.floorPolygon || [];
  for (let i = 0; i < poly.length; i++) {
    const a = poly[i], b = poly[(i + 1) % poly.length];
    addLine('FLOOR_OUTLINE', a[0], a[1], b[0], b[1]);
  }
  lines.push('0', 'ENDSEC', '0', 'EOF');
  return lines.join('\n') + '\n';
}

export function makeSVG(model, points = []) {
  const { walls, openings } = active(model);
  const all = [
    ...walls.flatMap(w => [[w.x1, w.z1], [w.x2, w.z2]]),
    ...(model.floorPolygon || [])
  ];
  if (!all.length) return '<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600"></svg>';
  const minX = Math.min(...all.map(p => p[0])) - 0.5, maxX = Math.max(...all.map(p => p[0])) + 0.5;
  const minZ = Math.min(...all.map(p => p[1])) - 0.5, maxZ = Math.max(...all.map(p => p[1])) + 0.5;
  const scale = Math.min(760 / (maxX - minX), 560 / (maxZ - minZ));
  const X = x => 20 + (x - minX) * scale;
  const Y = z => 20 + (z - minZ) * scale;
  const esc = s => String(s).replace(/[<>&"]/g, '');
  let out = `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="600" viewBox="0 0 800 600">`;
  out += '<rect width="800" height="600" fill="white"/>';
  for (const p of points.slice(0, 4000)) {
    out += `<circle cx="${X(p[0]).toFixed(1)}" cy="${Y(p[2]).toFixed(1)}" r="1" fill="#cbd5e1"/>`;
  }
  for (const w of walls) {
    out += `<line x1="${X(w.x1)}" y1="${Y(w.z1)}" x2="${X(w.x2)}" y2="${Y(w.z2)}" stroke="#111827" stroke-width="5" stroke-linecap="round"/>`;
    out += `<text x="${X((w.x1 + w.x2) / 2)}" y="${Y((w.z1 + w.z2) / 2) - 6}" font-family="Arial" font-size="12" text-anchor="middle">${esc(w.length.toFixed(2))} m</text>`;
  }
  const colours = { door: '#dc2626', window: '#0284c7', opening: '#d97706' };
  for (const o of openings) {
    out += `<line x1="${X(o.x1)}" y1="${Y(o.z1)}" x2="${X(o.x2)}" y2="${Y(o.z2)}" stroke="${colours[o.type] || '#d97706'}" stroke-width="4" stroke-dasharray="7 4"/>`;
    out += `<text x="${X(o.centerX)}" y="${Y(o.centerZ) + 16}" font-family="Arial" font-size="11" fill="${colours[o.type] || '#d97706'}" text-anchor="middle">${esc(o.type)} ${esc(o.width.toFixed(2))} m</text>`;
  }
  out += '</svg>';
  return out;
}

export function makePLY(points) {
  let out = `ply\nformat ascii 1.0\nelement vertex ${points.length}\nproperty float x\nproperty float y\nproperty float z\nend_header\n`;
  for (const p of points) out += `${p[0].toFixed(4)} ${p[1].toFixed(4)} ${p[2].toFixed(4)}\n`;
  return out;
}

function addBox(vertices, faces, x1, z1, x2, z2, y0, y1, thickness = 0.12) {
  const dx = x2 - x1, dz = z2 - z1;
  const len = Math.hypot(dx, dz) || 1;
  const nx = -dz / len * thickness / 2, nz = dx / len * thickness / 2;
  const base = vertices.length;
  const corners = [
    [x1 + nx, y0, z1 + nz], [x2 + nx, y0, z2 + nz], [x2 - nx, y0, z2 - nz], [x1 - nx, y0, z1 - nz],
    [x1 + nx, y1, z1 + nz], [x2 + nx, y1, z2 + nz], [x2 - nx, y1, z2 - nz], [x1 - nx, y1, z1 - nz]
  ];
  vertices.push(...corners);
  const quads = [[0,1,2,3],[4,7,6,5],[0,4,5,1],[1,5,6,2],[2,6,7,3],[3,7,4,0]];
  for (const q of quads) faces.push([base + q[0], base + q[1], base + q[2]], [base + q[0], base + q[2], base + q[3]]);
}

export function makeOBJ(model) {
  const { walls, openings } = active(model);
  const vertices = [], faces = [];
  for (const w of walls) addBox(vertices, faces, w.x1, w.z1, w.x2, w.z2, model.floorY, model.ceilingY);
  for (const o of openings) {
    if (o.sillHeight > 0.05) {
      addBox(vertices, faces, o.x1, o.z1, o.x2, o.z2, model.floorY, model.floorY + o.sillHeight);
    }
    if (model.floorY + o.headerHeight < model.ceilingY - 0.03) {
      addBox(vertices, faces, o.x1, o.z1, o.x2, o.z2, model.floorY + o.headerHeight, model.ceilingY);
    }
  }
  // Floor and ceiling as triangle fans.
  const poly = model.floorPolygon || [];
  if (poly.length >= 3) {
    for (const y of [model.floorY, model.ceilingY]) {
      const base = vertices.length;
      for (const [x, z] of poly) vertices.push([x, y, z]);
      for (let i = 1; i + 1 < poly.length; i++) faces.push([base, base + i, base + i + 1]);
    }
  }
  let out = '# Quest room scan architectural model\n# Units: metres\n';
  for (const v of vertices) out += `v ${v[0].toFixed(4)} ${v[1].toFixed(4)} ${v[2].toFixed(4)}\n`;
  for (const f of faces) out += `f ${f[0] + 1} ${f[1] + 1} ${f[2] + 1}\n`;
  return out;
}

// Deterministic synthetic room used to test the pipeline without a headset.
export function syntheticRoom() {
  let seed = 1234567;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
  const jitter = (amount = 0.012) => (rand() - 0.5) * 2 * amount;
  const points = [];
  const W = 5, D = 4, H = 2.8;
  const addWallX = (z, gaps = []) => {
    for (let x = -W / 2; x <= W / 2; x += 0.075) {
      for (let y = 0.04; y <= H; y += 0.075) {
        if (gaps.some(g => x > g.x0 && x < g.x1 && y > g.y0 && y < g.y1)) continue;
        points.push([x + jitter(), y + jitter(), z + jitter()]);
      }
    }
  };
  const addWallZ = (x) => {
    for (let z = -D / 2; z <= D / 2; z += 0.075) {
      for (let y = 0.04; y <= H; y += 0.075) points.push([x + jitter(), y + jitter(), z + jitter()]);
    }
  };
  addWallX(-D / 2, [{ x0: -1.2, x1: 0.1, y0: 0.9, y1: 2.1 }]); // window
  addWallX(D / 2, [{ x0: 0.65, x1: 1.55, y0: 0, y1: 2.1 }]);   // door
  addWallZ(-W / 2); addWallZ(W / 2);
  for (let x = -W / 2; x <= W / 2; x += 0.14) {
    for (let z = -D / 2; z <= D / 2; z += 0.14) {
      points.push([x + jitter(), jitter(0.008), z + jitter()]);
      points.push([x + jitter(), H + jitter(0.008), z + jitter()]);
    }
  }
  // A sofa-like block: should not become a main wall.
  for (let x = -1.8; x <= -0.4; x += 0.09) {
    for (let y = 0.1; y <= 0.85; y += 0.09) points.push([x, y, 1.25 + jitter()]);
  }
  return points;
}
