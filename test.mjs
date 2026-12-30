import assert from 'node:assert/strict';
import { syntheticRoom, reconstruct, makeDXF, makeOBJ, makeSVG, OccupancyGrid, roomCompleteness } from './core.js';

function summarize(label, model) {
  console.log(label, JSON.stringify({
    height: +model.height.toFixed(2),
    floorArea: +model.floorArea.toFixed(2),
    regularization: model.regularization,
    walls: model.walls.map(w => +w.length.toFixed(2)),
    openings: model.openings.map(o => `${o.type}:${o.width.toFixed(2)}`)
  }));
}

const points = syntheticRoom();
const model = reconstruct(points);
summarize('normal', model);
assert.ok(Math.abs(model.height - 2.8) < 0.15, 'height should be about 2.8m');
assert.ok(model.floorArea > 19 && model.floorArea < 21, 'floor area should be about 20m²');
assert.equal(model.walls.length, 4, 'normal room should regularize to four walls');
assert.ok(model.openings.some(o => o.type === 'door'), 'should detect the synthetic door');
assert.ok(model.openings.some(o => o.type === 'window'), 'should detect the synthetic window');
assert.ok(makeDXF(model).includes('WALL'));
assert.ok(makeOBJ(model).includes('\nf '));
assert.ok(makeSVG(model, points).includes('<svg'));

// Same room rotated in plan: walls should snap to the room frame, not axes.
const angle = 23 * Math.PI / 180;
const rotated = points.map(([x, y, z]) => [
  x * Math.cos(angle) - z * Math.sin(angle),
  y,
  x * Math.sin(angle) + z * Math.cos(angle)
]);
const rotatedModel = reconstruct(rotated);
summarize('rotated', rotatedModel);
assert.equal(rotatedModel.walls.length, 4, 'rotated room should still have four walls');
assert.ok(rotatedModel.floorArea > 18.5 && rotatedModel.floorArea < 21.5);

// Duplicate parallel wall evidence, a diagonal clutter plane, and a missing
// chunk in one wall. Regularization should not draw walls in front of walls,
// acute clutter walls, or leave the incomplete wall as unrelated fragments.
const messy = points.filter(([x, y, z]) => !(x > 2.35 && z > -0.55 && z < 0.75 && y > 0.35 && y < 2.45));
for (const [x, y, z] of points) {
  if (Math.abs(z - 2) < 0.05 && y > 0.3 && y < 2.6) messy.push([x, y, z - 0.18]);
  if (Math.abs(z + 2) < 0.05 && y > 0.3 && y < 2.6) messy.push([x + 0.04, y, z + 0.16]);
}
for (let t = -1.7; t <= 1.7; t += 0.08) {
  for (let y = 0.35; y <= 2.45; y += 0.09) messy.push([t, y, -t * 0.72]);
}
const messyModel = reconstruct(messy);
summarize('messy', messyModel);
assert.ok(messyModel.walls.length <= 5, 'duplicate/diagonal evidence should not create many walls');
assert.ok(messyModel.walls.every(w => w.length >= 2.5), 'selected walls should be completed, not fragments');
assert.ok(messyModel.floorArea > 17 && messyModel.floorArea < 23);

console.log('All synthetic reconstruction tests passed.');

// v0.3.1 stress cases: L-shaped room, interior partition with a door, and
// a sofa front with outlier points (furniture must not become a wall).
let seed = 42;
const rnd = () => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed / 2147483648; };
const noise = (s = 0.02) => (rnd() + rnd() + rnd() - 1.5) / 1.5 * s * 2;
function wallPts(pts, x1, z1, x2, z2, { h = 2.8, gaps = [] } = {}) {
  const len = Math.hypot(x2 - x1, z2 - z1);
  for (let t = 0; t <= len; t += 0.07) for (let y = 0.05; y <= h; y += 0.09) {
    if (gaps.some(g => t > g[0] && t < g[1] && y > g[2] && y < g[3])) continue;
    const f = t / len;
    pts.push([x1 + (x2 - x1) * f + noise(), y + noise(0.01), z1 + (z2 - z1) * f + noise()]);
  }
}
function floorCeil(pts, inside, x0, x1, z0, z1) {
  for (let x = x0; x <= x1; x += 0.15) for (let z = z0; z <= z1; z += 0.15) if (inside(x, z)) {
    pts.push([x + noise(), noise(0.01), z + noise()]);
    pts.push([x + noise(), 2.8 + noise(0.01), z + noise()]);
  }
}
{
  const pts = []; const poly = [[0,0],[6,0],[6,3],[3,3],[3,5],[0,5]];
  for (let i = 0; i < poly.length; i++) { const a = poly[i], b = poly[(i + 1) % poly.length]; wallPts(pts, a[0], a[1], b[0], b[1]); }
  floorCeil(pts, (x, z) => (z <= 3 && x >= 0 && x <= 6) || (z > 3 && x >= 0 && x <= 3), 0, 6, 0, 5);
  const m = reconstruct(pts); summarize('L-shaped', m);
  assert.equal(m.walls.length, 6, 'L-shaped room should have six walls');
  assert.ok(Math.abs(m.floorArea - 24) < 1, 'L-shaped area should be about 24m², not the convex hull');
}
{
  const pts = [];
  wallPts(pts, -3.5, -2, 3.5, -2); wallPts(pts, 3.5, -2, 3.5, 2);
  wallPts(pts, 3.5, 2, -3.5, 2); wallPts(pts, -3.5, 2, -3.5, -2);
  wallPts(pts, 0.5, -2, 0.5, 0.8, { gaps: [[1.0, 1.9, 0, 2.1]] });
  floorCeil(pts, () => true, -3.5, 3.5, -2, 2);
  const m = reconstruct(pts); summarize('partitioned', m);
  assert.equal(m.walls.length, 5, 'partitioned room should keep the interior wall');
  assert.ok(m.openings.some(o => o.type === 'door'), 'door in the interior wall should be detected');
}
{
  const pts = [];
  wallPts(pts, -2.5, -2, 2.5, -2, { gaps: [[2.0, 3.0, 0, 2.1]] });
  wallPts(pts, 2.5, -2, 2.5, 2);
  wallPts(pts, 2.5, 2, -2.5, 2, { gaps: [[1.8, 3.1, 0.9, 2.2]] });
  wallPts(pts, -2.5, 2, -2.5, -2);
  wallPts(pts, -1.2, 1.15, 1.2, 1.15, { h: 0.95 });
  wallPts(pts, -1.2, 1.15, -1.2, 1.95, { h: 0.95 });
  wallPts(pts, 1.2, 1.15, 1.2, 1.95, { h: 0.95 });
  for (let i = 0; i < 400; i++) pts.push([(rnd() - 0.5) * 5, rnd() * 2.8, (rnd() - 0.5) * 4]);
  floorCeil(pts, () => true, -2.5, 2.5, -2, 2);
  const m = reconstruct(pts); summarize('sofa+outliers', m);
  assert.equal(m.walls.length, 4, 'sofa front must not become an interior wall');
}
console.log('v0.3.1 stress tests passed.');


// Open-door free-space carving: false points in the doorway must be voted out
// by rays that pass through the opening to a surface beyond it.
const grid = new OccupancyGrid(0.05);
for (let i = 0; i < 3; i++) grid.addHit([1.1, 1.2, 2.0], 1); // floating door point
grid.addHit([0, 1.2, 2.0], 3); // real wall point beside door
for (let i = 0; i < 8; i++) grid.addRay([1.1, 1.35, 0], [1.1, 1.05, 4.2], 1, 0.6);
const carved = grid.points(0.5);
assert.ok(!carved.some(p => Math.abs(p[0] - 1.1) < 0.08 && Math.abs(p[2] - 2.0) < 0.08),
  'free-space rays should remove floating doorway points');
assert.ok(carved.some(p => Math.abs(p[0]) < 0.08 && Math.abs(p[2] - 2.0) < 0.08),
  'real wall points should survive carving');

// No hard capture stop: a tiny grid coarsens instead of refusing new points.
const tiny = new OccupancyGrid(0.05, 40);
for (let i = 0; i < 300; i++) tiny.addHit([i * 0.11, (i % 17) * 0.13, (i % 29) * 0.07], 2);
assert.ok(tiny.coarsened > 0 && tiny.size > 0, 'grid should coarsen rather than stop');

const completeness = roomCompleteness(model, points);
console.log('completeness', completeness);
assert.ok(completeness.score >= 80, 'synthetic complete room should score highly');
console.log('v0.4 streaming/free-space tests passed.');
