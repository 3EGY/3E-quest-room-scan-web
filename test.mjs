import assert from 'node:assert/strict';
import { syntheticRoom, reconstruct, makeDXF, makeOBJ, makeSVG } from './core.js';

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
