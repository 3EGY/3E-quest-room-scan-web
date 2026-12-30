import { reconstruct, roomCompleteness } from './core.js?v=0.4.4';

self.onmessage = event => {
  const { id, points } = event.data;
  try {
    const model = reconstruct(points, { voxelSize: 0.055 });
    const completeness = roomCompleteness(model, points);
    self.postMessage({ id, model, completeness });
  } catch (error) {
    self.postMessage({ id, error: error.message });
  }
};
