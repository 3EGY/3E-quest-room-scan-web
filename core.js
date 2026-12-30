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

// Convert noisy Hough segments into a parametric architectural model.
// The prior is deliberately RoomPlan-like: most walls share two perpendicular
// directions, parallel duplicates are one wall, corners meet, and a wall does
// not pass through a stronger perpendicular wall.
function regularizeWalls(rawSegments) {
  if (rawSegments.length < 2) {
    return { walls: rawSegments, dominantAngle: rawSegments[0]?.angle || 0, rejected: 0 };
  }

  let dominantAngle = 0;
  let bestScore = -Infinity;
  for (let i = 0; i < 180; i++) {
    const a = i * Math.PI / 180;
    let score = 0;
    for (const seg of rawSegments) {
      const d = Math.min(angleDiff180(seg.angle, a), angleDiff180(seg.angle, a + Math.PI / 2));
      const weight = seg.length * (0.4 + seg.confidence) * Math.min(2, seg.support / 250);
      score += weight * Math.max(0, 1 - d / 0.28);
    }
    if (score > bestScore) { bestScore = score; dominantAngle = a; }
  }

  const ca = Math.cos(dominantAngle), sa = Math.sin(dominantAngle);
  const toRoom = (x, z) => [x * ca + z * sa, -x * sa + z * ca];
  const fromRoom = (u, v) => [u * ca - v * sa, u * sa + v * ca];

  const aligned = [];
  const angled = [];
  for (const seg of rawSegments) {
    const [u1, v1] = toRoom(seg.x1, seg.z1);
    const [u2, v2] = toRoom(seg.x2, seg.z2);
    const du = Math.abs(u2 - u1), dv = Math.abs(v2 - v1);
    const major = Math.max(du, dv), minor = Math.min(du, dv);
    if (major > 0 && minor / major <= 0.22) {
      const axis = du >= dv ? 'u' : 'v'; // u: runs along u, constant v. v: runs along v, constant u.
      aligned.push({
        axis,
        coord: axis === 'u' ? (v1 + v2) / 2 : (u1 + u2) / 2,
        t0: axis === 'u' ? Math.min(u1, u2) : Math.min(v1, v2),
        t1: axis === 'u' ? Math.max(u1, u2) : Math.max(v1, v2),
        support: seg.support,
        coverage: seg.verticalCoverage || 0.5,
        confidence: seg.confidence,
        score: seg.score
      });
    } else {
      angled.push(seg);
    }
  }

  // Cluster parallel duplicates. Depth noise and furniture fronts often make
  // two or three lines for one physical wall; they become one weighted line.
  aligned.sort((a, b) => a.axis.localeCompare(b.axis) || a.coord - b.coord);
  const clusters = [];
  for (const item of aligned) {
    const cluster = clusters[clusters.length - 1];
    if (cluster && cluster.axis === item.axis && Math.abs(item.coord - cluster.coord) <= 0.23) {
      const weight = Math.max(1, item.support) * Math.max(0.4, item.t1 - item.t0);
      cluster.coord = (cluster.coord * cluster.weight + item.coord * weight) / (cluster.weight + weight);
      cluster.weight += weight;
      cluster.items.push(item);
    } else {
      clusters.push({
        axis: item.axis,
        coord: item.coord,
        weight: Math.max(1, item.support) * Math.max(0.4, item.t1 - item.t0),
        items: [item]
      });
    }
  }

  // A cluster may contain collinear fragments. Bridge ordinary occlusion and
  // doorway-sized gaps, but split clearly separate collinear walls.
  let groups = [];
  for (const cluster of clusters) {
    const intervals = cluster.items
      .map(item => ({ ...item }))
      .sort((a, b) => a.t0 - b.t0);
    let current = null;
    for (const item of intervals) {
      if (!current || item.t0 - current.t1 > 1.45) {
        if (current) groups.push(current);
        current = {
          axis: cluster.axis, coord: cluster.coord,
          t0: item.t0, t1: item.t1,
          support: item.support,
          coverage: item.coverage,
          confidence: item.confidence,
          score: item.score,
          items: [item]
        };
      } else {
        current.t1 = Math.max(current.t1, item.t1);
        current.support += item.support;
        current.coverage = Math.max(current.coverage, item.coverage);
        current.confidence = Math.max(current.confidence, item.confidence);
        current.score += item.score;
        current.items.push(item);
      }
    }
    if (current) groups.push(current);
  }
  for (const group of groups) {
    group.length = group.t1 - group.t0;
    group.score *= (0.55 + group.coverage) * Math.min(1.8, Math.max(0.5, group.length));
  }
  groups = groups.filter(g => g.length >= 0.6);

  const bounds = {};
  for (const axis of ['u', 'v']) {
    const coords = groups.filter(g => g.axis === axis && g.length >= 0.9).map(g => g.coord);
    bounds[axis] = coords.length ? [Math.min(...coords), Math.max(...coords)] : [0, 0];
  }
  for (const group of groups) {
    const [lo, hi] = bounds[group.axis];
    group.boundary = Math.abs(group.coord - lo) <= 0.3 || Math.abs(group.coord - hi) <= 0.3;
  }

  const touchesPerpendicular = group => groups.some(other =>
    other.axis !== group.axis &&
    (Math.abs(other.coord - group.t0) <= 0.6 || Math.abs(other.coord - group.t1) <= 0.6) &&
    group.coord >= other.t0 - 0.6 && group.coord <= other.t1 + 0.6
  );

  const selected = [];
  let rejected = 0;
  for (const group of [...groups].sort((a, b) => b.score - a.score)) {
    const duplicate = selected.some(other => {
      if (other.axis !== group.axis || Math.abs(other.coord - group.coord) > 0.36) return false;
      const overlap = Math.max(0, Math.min(other.t1, group.t1) - Math.max(other.t0, group.t0));
      return overlap > Math.min(other.length, group.length) * 0.32;
    });
    if (duplicate) { rejected++; continue; }

    // Interior lines need stronger evidence than boundary walls. This is
    // where sofa backs, counters and depth shadows are usually rejected.
    if (!group.boundary) {
      const convincing = group.length >= 1.7 && group.coverage >= 0.5 && touchesPerpendicular(group);
      const veryLong = group.length >= 2.7 && group.coverage >= 0.45;
      if (!convincing && !veryLong) { rejected++; continue; }
    }
    selected.push(group);
  }

  // Complete corners and trim overshoot at perpendicular walls.
  for (let iteration = 0; iteration < 2; iteration++) {
    for (const group of selected) {
      const candidates = selected
        .filter(other => other.axis !== group.axis &&
          group.coord >= other.t0 - 0.5 && group.coord <= other.t1 + 0.5)
        .map(other => other.coord);
      for (const end of ['t0', 't1']) {
        let best = null;
        for (const candidate of candidates) {
          const delta = Math.abs(candidate - group[end]);
          if (delta <= 0.85 && (!best || delta < best.delta)) best = { candidate, delta };
        }
        if (best) {
          const old = group[end];
          group[end] = best.candidate;
          if (group.t1 - group.t0 < 0.6) group[end] = old;
        }
      }
      group.length = group.t1 - group.t0;
    }
  }

  // A weaker wall may meet a stronger wall, but should not cross through it.
  const kept = [];
  for (const group of [...selected].sort((a, b) => b.score - a.score)) {
    let discard = false;
    for (const other of kept) {
      if (other.axis === group.axis) continue;
      const crosses = group.axis === 'u'
        ? other.coord > group.t0 + 0.35 && other.coord < group.t1 - 0.35 &&
          group.coord > other.t0 + 0.35 && group.coord < other.t1 - 0.35
        : group.coord > other.t0 + 0.35 && group.coord < other.t1 - 0.35 &&
          other.coord > group.t0 + 0.35 && other.coord < group.t1 - 0.35;
      if (!crosses) continue;
      const bothStrongPartitions = !group.boundary && !other.boundary &&
        group.length > 2.5 && other.length > 2.5;
      if (bothStrongPartitions) continue;
      const crossingT = other.coord;
      const leftLength = crossingT - group.t0;
      const rightLength = group.t1 - crossingT;
      if (Math.max(leftLength, rightLength) < 0.85) {
        discard = true;
      } else if (leftLength >= rightLength) {
        group.t1 = crossingT;
      } else {
        group.t0 = crossingT;
      }
      group.length = group.t1 - group.t0;
    }
    if (discard || group.length < 0.6) rejected++;
    else kept.push(group);
  }

  const walls = kept
    .sort((a, b) => a.axis.localeCompare(b.axis) || a.coord - b.coord)
    .map((group, index) => {
      const [x1, z1] = group.axis === 'u' ? fromRoom(group.t0, group.coord) : fromRoom(group.coord, group.t0);
      const [x2, z2] = group.axis === 'u' ? fromRoom(group.t1, group.coord) : fromRoom(group.coord, group.t1);
      return {
        id: `wall-${index + 1}`,
        type: 'wall',
        x1, z1, x2, z2,
        length: group.length,
        support: group.support,
        verticalCoverage: group.coverage,
        confidence: Math.min(0.98, group.confidence + (group.boundary ? 0.05 : 0)),
        score: group.score,
        angle: Math.atan2(z2 - z1, x2 - x1),
        axis: group.axis,
        coord: group.coord,
        t0: group.t0,
        t1: group.t1,
        boundary: group.boundary,
        deleted: false
      };
    });

  // Keep a genuinely angled wall only when it is long, well supported and
  // connects to the orthogonal room shell at both ends.
  for (const seg of angled) {
    const nearWall = (x, z) => walls.some(w => {
      const dx = w.x2 - w.x1, dz = w.z2 - w.z1;
      const len2 = dx * dx + dz * dz || 1;
      const t = Math.max(0, Math.min(1, ((x - w.x1) * dx + (z - w.z1) * dz) / len2));
      return Math.hypot(x - (w.x1 + dx * t), z - (w.z1 + dz * t)) <= 0.38;
    });
    if (seg.length >= 2.2 && seg.confidence >= 0.75 && seg.verticalCoverage >= 0.62 &&
        nearWall(seg.x1, seg.z1) && nearWall(seg.x2, seg.z2)) {
      walls.push({ ...seg, id: `wall-${walls.length + 1}`, angled: true });
    } else {
      rejected++;
    }
  }

  return { walls, dominantAngle, rejected, rawCount: rawSegments.length };
}

function regularizeOpenings(rawOpenings, walls) {
  const snapped = [];
  for (const opening of rawOpenings) {
    let best = null;
    for (const wall of walls) {
      const dx = wall.x2 - wall.x1, dz = wall.z2 - wall.z1;
      const length = Math.hypot(dx, dz) || 1;
      const ux = dx / length, uz = dz / length;
      const cx = opening.centerX - wall.x1, cz = opening.centerZ - wall.z1;
      const t = cx * ux + cz * uz;
      const distance = Math.abs(cx * uz - cz * ux);
      if (distance > 0.24 || t < 0.15 || t > length - 0.15) continue;
      if (!best || distance < best.distance) best = { wall, ux, uz, t, distance, length };
    }
    if (!best) continue;
    const half = opening.width / 2;
    const t0 = Math.max(0.05, best.t - half);
    const t1 = Math.min(best.length - 0.05, best.t + half);
    if (t1 - t0 < 0.4 || t1 - t0 > best.length * 0.82) continue;
    snapped.push({
      ...opening,
      wallId: best.wall.id,
      x1: best.wall.x1 + best.ux * t0,
      z1: best.wall.z1 + best.uz * t0,
      x2: best.wall.x1 + best.ux * t1,
      z2: best.wall.z1 + best.uz * t1,
      centerX: best.wall.x1 + best.ux * ((t0 + t1) / 2),
      centerZ: best.wall.z1 + best.uz * ((t0 + t1) / 2),
      width: t1 - t0,
      wallT0: t0,
      wallT1: t1
    });
  }
  const unique = [];
  for (const opening of snapped.sort((a, b) => b.confidence - a.confidence)) {
    const duplicate = unique.some(other => {
      if (other.wallId !== opening.wallId) return false;
      const overlap = Math.max(0, Math.min(other.wallT1, opening.wallT1) - Math.max(other.wallT0, opening.wallT0));
      return overlap > Math.min(other.width, opening.width) * 0.45;
    });
    if (!duplicate) unique.push({ ...opening, id: `opening-${unique.length + 1}` });
  }
  return unique;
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
      // A building wall reaches into the upper part of the room along most
      // of its length (lintels count above doors/windows). Furniture fronts
      // (sofa, counter, wardrobe base) only occupy low bins; the few high
      // points where perpendicular walls cross the line must not rescue
      // them, so measure high support per length bin, not overall.
      const highY = floorY + (ceilingY - floorY) * 0.6;
      const highBins = new Set();
      for (const item of r.items) {
        if (item.y > highY) highBins.add(Math.floor((item.t - r.t0) / 0.12));
      }
      const highOccupancy = highBins.size / expectedBins;
      if (coverage < 0.4 || occupancy < 0.5 || highOccupancy < 0.28) continue;
      const score = r.items.length * (0.35 + coverage) * occupancy * Math.min(2, length);
      rawSegments.push({
        id: `wall-${wallId++}`,
        type: 'wall',
        x1: baseX + dx * r.t0, z1: baseZ + dz * r.t0,
        x2: baseX + dx * r.t1, z2: baseZ + dz * r.t1,
        length,
        support: r.items.length,
        verticalCoverage: coverage,
        highOccupancy,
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

  const regularized = regularizeWalls(rawSegments);
  const uniqueOpenings = regularizeOpenings(openings, regularized.walls);
  return {
    walls: regularized.walls,
    openings: uniqueOpenings,
    candidateCount: candidates.length,
    regularization: {
      rawWallCount: regularized.rawCount,
      selectedWallCount: regularized.walls.length,
      rejectedWallCount: regularized.rejected,
      dominantAngleDeg: regularized.dominantAngle * 180 / Math.PI
    }
  };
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

// Area enclosed by the selected walls, by rasterizing the walls as
// barriers and flood-filling the exterior. Unlike a convex hull this is
// correct for L-shaped and other non-convex rooms. Returns null when the
// walls do not enclose a region (a corner gap lets the fill leak), so the
// caller can fall back to the hull estimate.
export function enclosedArea(walls, cell = 0.05) {
  const active = walls.filter(w => !w.deleted);
  if (active.length < 3) return null;
  const pad = 0.4;
  const minX = Math.min(...active.flatMap(w => [w.x1, w.x2])) - pad;
  const maxX = Math.max(...active.flatMap(w => [w.x1, w.x2])) + pad;
  const minZ = Math.min(...active.flatMap(w => [w.z1, w.z2])) - pad;
  const maxZ = Math.max(...active.flatMap(w => [w.z1, w.z2])) + pad;
  const cols = Math.ceil((maxX - minX) / cell);
  const rows = Math.ceil((maxZ - minZ) / cell);
  if (cols * rows > 400000) return null;
  const grid = new Uint8Array(cols * rows); // 0 free, 1 wall, 2 exterior
  for (const w of active) {
    const steps = Math.max(2, Math.ceil(w.length / (cell / 2)));
    for (let i = 0; i <= steps; i++) {
      const x = w.x1 + (w.x2 - w.x1) * i / steps;
      const z = w.z1 + (w.z2 - w.z1) * i / steps;
      const c = Math.floor((x - minX) / cell), r = Math.floor((z - minZ) / cell);
      if (c >= 0 && c < cols && r >= 0 && r < rows) grid[r * cols + c] = 1;
    }
  }
  const stack = [0];
  grid[0] = 2;
  while (stack.length) {
    const idx = stack.pop();
    const c = idx % cols, r = Math.floor(idx / cols);
    for (const [dc, dr] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
      const nc = c + dc, nr = r + dr;
      if (nc < 0 || nc >= cols || nr < 0 || nr >= rows) continue;
      const n = nr * cols + nc;
      if (grid[n] === 0) { grid[n] = 2; stack.push(n); }
    }
  }
  let interior = 0;
  for (const v of grid) if (v === 0) interior++;
  if (!interior) return null;
  // Wall cells sit on the boundary line; add back roughly half their area
  // so the result tracks the wall centreline polygon.
  let wallCells = 0;
  for (const v of grid) if (v === 1) wallCells++;
  return (interior + wallCells / 2) * cell * cell;
}

export function reconstruct(rawPoints, options = {}) {
  const points = voxelDownsample(rawPoints, options.voxelSize || 0.045);
  const { floorY, ceilingY, height } = estimateLevels(points);
  const { walls, openings, candidateCount, regularization } = detectWalls(points, floorY, ceilingY);
  const floorPoints = points.filter(p => Math.abs(p[1] - floorY) < 0.12).map(p => [p[0], p[2]]);
  const wallEnds = walls.flatMap(w => [[w.x1, w.z1], [w.x2, w.z2]]);
  const floorPolygon = convexHull(wallEnds.length >= 4 ? wallEnds : floorPoints);
  const xs = points.map(p => p[0]), zs = points.map(p => p[2]);
  return {
    version: 1,
    createdAt: new Date().toISOString(),
    units: 'metres',
    floorY, ceilingY, height,
    walls, openings, floorPolygon, regularization,
    floorArea: enclosedArea(walls) ?? polygonArea(floorPolygon),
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

  for (const wall of walls) {
    const dx = wall.x2 - wall.x1, dz = wall.z2 - wall.z1;
    const length = Math.hypot(dx, dz) || 1;
    const ux = dx / length, uz = dz / length;
    const wallOpenings = openings
      .filter(o => o.wallId === wall.id && Number.isFinite(o.wallT0) && Number.isFinite(o.wallT1))
      .sort((a, b) => a.wallT0 - b.wallT0);
    const pointAt = t => [wall.x1 + ux * t, wall.z1 + uz * t];

    if (!wallOpenings.length) {
      addBox(vertices, faces, wall.x1, wall.z1, wall.x2, wall.z2, model.floorY, model.ceilingY);
      continue;
    }
    let cursor = 0;
    for (const opening of wallOpenings) {
      if (opening.wallT0 > cursor + 0.02) {
        const [x1, z1] = pointAt(cursor);
        const [x2, z2] = pointAt(opening.wallT0);
        addBox(vertices, faces, x1, z1, x2, z2, model.floorY, model.ceilingY);
      }
      const [ox1, oz1] = pointAt(opening.wallT0);
      const [ox2, oz2] = pointAt(opening.wallT1);
      if (opening.sillHeight > 0.05) {
        addBox(vertices, faces, ox1, oz1, ox2, oz2, model.floorY, model.floorY + opening.sillHeight);
      }
      if (model.floorY + opening.headerHeight < model.ceilingY - 0.03) {
        addBox(vertices, faces, ox1, oz1, ox2, oz2, model.floorY + opening.headerHeight, model.ceilingY);
      }
      cursor = Math.max(cursor, opening.wallT1);
    }
    if (cursor < length - 0.02) {
      const [x1, z1] = pointAt(cursor);
      addBox(vertices, faces, x1, z1, wall.x2, wall.z2, model.floorY, model.ceilingY);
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

// Streaming occupancy evidence. A depth ray contributes both an occupied
// endpoint and free-space evidence along its path. Free-space carving is what
// removes points floating in an open doorway: later rays pass through the
// opening and vote those voxels down. There is no hard voxel cap that stops
// capture; if a very large place fills the grid, voxels coarsen instead.
export class OccupancyGrid {
  constructor(voxelSize = 0.05, maxVoxels = 160000) {
    this.voxelSize = voxelSize;
    this.maxVoxels = maxVoxels;
    this.cells = new Map();
    this.coarsened = 0;
  }
  get size() { return this.cells.size; }
  keyFor(p) {
    const s = this.voxelSize;
    return `${Math.floor(p[0] / s)},${Math.floor(p[1] / s)},${Math.floor(p[2] / s)}`;
  }
  addHit(p, weight = 1) {
    if (!p?.every(Number.isFinite)) return;
    const key = this.keyFor(p);
    let cell = this.cells.get(key);
    if (!cell) {
      cell = { sum: [0, 0, 0], hits: 0, free: 0, score: 0, lastSeen: Date.now() };
      this.cells.set(key, cell);
    }
    cell.sum[0] += p[0] * weight;
    cell.sum[1] += p[1] * weight;
    cell.sum[2] += p[2] * weight;
    cell.hits += weight;
    cell.score = Math.min(12, cell.score + weight);
    cell.lastSeen = Date.now();
    if (this.cells.size > this.maxVoxels) this.coarsen();
  }
  addFree(p, weight = 0.55) {
    // A ray rarely passes through the exact voxel centre of a false point,
    // so carve nearby occupied voxels too, with distance falloff.
    const s = this.voxelSize;
    const bx = Math.floor(p[0] / s), by = Math.floor(p[1] / s), bz = Math.floor(p[2] / s);
    for (const [ix, iy, iz] of [[bx,by,bz],[bx-1,by,bz],[bx+1,by,bz],[bx,by-1,bz],[bx,by+1,bz],[bx,by,bz-1],[bx,by,bz+1]]) {
      { {
          const key = `${ix},${iy},${iz}`;
          const cell = this.cells.get(key);
          if (!cell || cell.hits <= 0) continue;
          const cx = cell.sum[0] / cell.hits, cy = cell.sum[1] / cell.hits, cz = cell.sum[2] / cell.hits;
          const distance = Math.hypot(cx - p[0], cy - p[1], cz - p[2]);
          if (distance > s * 1.9) continue;
          const applied = weight * (1 - distance / (s * 2.4));
          cell.free += applied;
          cell.score -= applied;
          if (cell.score <= -1.5 || (cell.hits <= 3 && cell.free > cell.hits * 2.0)) {
            this.cells.delete(key);
          }
        }
      }
    }
  }
  addRay(origin, end, hitWeight = 1, freeWeight = 0.55) {
    const dx = end[0] - origin[0], dy = end[1] - origin[1], dz = end[2] - origin[2];
    const length = Math.hypot(dx, dy, dz);
    if (!(length > 0.3)) return;
    const step = Math.max(0.11, this.voxelSize * 2.2);
    // Skip the headset's immediate surroundings and the surface shell.
    for (let d = 0.28; d < length - 0.14; d += step) {
      const t = d / length;
      this.addFree([origin[0] + dx * t, origin[1] + dy * t, origin[2] + dz * t], freeWeight);
    }
    this.addHit(end, hitWeight);
  }
  coarsen() {
    const old = [...this.cells.values()];
    this.voxelSize *= 1.45;
    this.cells.clear();
    this.coarsened++;
    for (const cell of old) {
      if (cell.score <= 0) continue;
      const p = [cell.sum[0] / cell.hits, cell.sum[1] / cell.hits, cell.sum[2] / cell.hits];
      const key = this.keyFor(p);
      let next = this.cells.get(key);
      if (!next) {
        next = { sum: [0, 0, 0], hits: 0, free: 0, score: 0, lastSeen: cell.lastSeen };
        this.cells.set(key, next);
      }
      next.sum[0] += cell.sum[0]; next.sum[1] += cell.sum[1]; next.sum[2] += cell.sum[2];
      next.hits += cell.hits; next.free += cell.free;
      next.score = Math.min(12, next.score + cell.score);
    }
  }
  points(minScore = 0.5) {
    const out = [];
    for (const cell of this.cells.values()) {
      if (cell.score < minScore || cell.hits <= 0) continue;
      out.push([cell.sum[0] / cell.hits, cell.sum[1] / cell.hits, cell.sum[2] / cell.hits]);
    }
    return out;
  }
  clear() { this.cells.clear(); }
}

export function wallCoverage(wall, points, floorY, ceilingY) {
  const dx = wall.x2 - wall.x1, dz = wall.z2 - wall.z1;
  const length = Math.hypot(dx, dz) || 1;
  const ux = dx / length, uz = dz / length;
  const binSize = 0.2;
  const bins = Math.max(1, Math.ceil(length / binSize));
  const low = new Uint8Array(bins), high = new Uint8Array(bins);
  for (const p of points) {
    const rx = p[0] - wall.x1, rz = p[2] - wall.z1;
    const t = rx * ux + rz * uz;
    if (t < 0 || t > length) continue;
    const distance = Math.abs(rx * uz - rz * ux);
    if (distance > 0.16) continue;
    const idx = Math.min(bins - 1, Math.floor(t / binSize));
    const y = p[1] - floorY;
    if (y > 0.25 && y < 1.5) low[idx] = 1;
    if (y >= Math.max(1.5, ceilingY - floorY - 0.75)) high[idx] = 1;
  }
  let covered = 0;
  for (let i = 0; i < bins; i++) if (low[i] && high[i]) covered++;
  return covered / bins;
}

export function roomCompleteness(model, points) {
  if (!model?.walls?.length) {
    return { score: 0, wallCoverage: 0, closed: false, missing: ['لم تُكتشف حوائط بعد'] };
  }
  const coverages = model.walls.filter(w => !w.deleted)
    .map(w => wallCoverage(w, points, model.floorY, model.ceilingY));
  const avgCoverage = coverages.length ? coverages.reduce((a, b) => a + b, 0) / coverages.length : 0;
  const closed = model.floorPolygon?.length >= 4 && model.floorArea > 2;
  const floorEvidence = points.some(p => Math.abs(p[1] - model.floorY) < 0.15);
  const ceilingEvidence = points.some(p => Math.abs(p[1] - model.ceilingY) < 0.18);
  let score = avgCoverage * 62 + Math.min(18, model.walls.length * 4.5) +
    (closed ? 10 : 0) + (floorEvidence ? 5 : 0) + (ceilingEvidence ? 5 : 0);
  score = Math.max(0, Math.min(100, Math.round(score)));
  const missing = [];
  if (avgCoverage < 0.75) missing.push('أجزاء من الحوائط لم تُمسح حتى الأعلى');
  if (!closed) missing.push('حدود الغرفة غير مغلقة بعد');
  if (!floorEvidence) missing.push('انظر إلى الأرضية');
  if (!ceilingEvidence) missing.push('انظر إلى السقف وأعلى الحوائط');
  return { score, wallCoverage: avgCoverage, closed, floorEvidence, ceilingEvidence, missing };
}
