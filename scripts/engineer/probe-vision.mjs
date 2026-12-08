// Generate synthetic crops only. Run after npm run build and configure the
// declared Stage 2 model through MODEL_API, MODEL_BASE_URL and MODEL_API_KEY.
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { PNG } from 'pngjs';
import { setupEngineer } from '../../dist/core/engineer/index.js';
import { stage2Vision } from '../../dist/core/engineer/visual.js';

const binding = stage2Vision();
if (!binding) {
  console.log(JSON.stringify({ status: 'unavailable', diagnostic: 'Stage 2 model, endpoint or credentials are absent.' }));
  process.exitCode = 2;
} else {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'engineer-vision-probe-'));
  try {
    const input = path.join(directory, 'input');
    await fs.mkdir(input);
    const sizes = [[256, 256], [768, 512], [1536, 1024]];
    for (const [width, height] of sizes) {
      const image = new PNG({ width, height });
      image.data.fill(255);
      for (let y = height / 4; y < height / 2; y++) {
        for (let x = width / 4; x < width / 2; x++) {
          image.data.fill(0, (y * width + x) * 4, (y * width + x) * 4 + 3);
        }
      }
      await fs.writeFile(path.join(input, width + '.png'), PNG.sync.write(image));
    }
    const index = await setupEngineer({ root: input, runDir: path.join(directory, 'run'), task: '' });
    for (const file of index.fileMap.files) {
      const { width, height } = file.image;
      const crop = await index.render({ fileId: file.id, box: [0, 0, width, height] });
      const result = await index.inspect(crop.cropId, 'Locate the black rectangle in this synthetic test image.', binding);
      const attempt = result.attempts[0];
      console.log(JSON.stringify({ model: attempt.model, dimensions: attempt.dimensions, capability: attempt.capability,
        usage: attempt.usage, cost: attempt.cost, diagnostic: attempt.diagnostic }));
      if (attempt.capability !== 'accepted') process.exitCode = 1;
    }
  } finally {
    await fs.rm(directory, { recursive: true, force: true });
  }
}
