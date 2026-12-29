import assert from 'node:assert/strict';
import { syntheticRoom, reconstruct, makeDXF, makeOBJ, makeSVG } from './core.js';

const points = syntheticRoom();
const model = reconstruct(points);
console.log(JSON.stringify({
  rawPoints: points.length,
  voxelPoints: model.stats.voxelPointCount,
  floorY: model.floorY,
  ceilingY: model.ceilingY,
  height: model.height,
  floorArea: model.floorArea,
  walls: model.walls.map(w => ({ length: +w.length.toFixed(2), confidence: +w.confidence.toFixed(2) })),
  openings: model.openings.map(o => ({ type: o.type, width: +o.width.toFixed(2), confidence: o.confidence }))
}, null, 2));

assert.ok(Math.abs(model.height - 2.8) < 0.15, 'height should be about 2.8m');
assert.ok(model.floorArea > 17 && model.floorArea < 23, 'floor area should be about 20m²');
assert.ok(model.walls.length >= 4, 'should detect at least four wall segments');
assert.ok(model.openings.some(o => o.type === 'door'), 'should detect the synthetic door');
assert.ok(model.openings.some(o => o.type === 'window'), 'should detect the synthetic window');
assert.ok(makeDXF(model).includes('WALL'));
assert.ok(makeOBJ(model).includes('\nf '));
assert.ok(makeSVG(model, points).includes('<svg'));
console.log('All synthetic reconstruction tests passed.');
