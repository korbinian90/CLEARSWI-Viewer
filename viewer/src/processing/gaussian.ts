// Separable 3-pass Gaussian blur on a 3D Float32 volume.
//
// This is the one spatial (non-elementwise) operation in the pipeline. It runs
// once per load (inside the cached high-pass phase filter), not on every slider
// change, so a straightforward O(N · kernel) separable convolution is plenty.
// Border voxels clamp (edge replication).

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

/** Normalized 1D Gaussian kernel truncated at ~3σ. */
function makeKernel(sigma: number): Float32Array {
  const r = Math.max(1, Math.ceil(3 * sigma));
  const k = new Float32Array(2 * r + 1);
  const denom = 2 * sigma * sigma;
  let sum = 0;
  for (let i = -r; i <= r; i++) {
    const v = Math.exp(-(i * i) / denom);
    k[i + r] = v;
    sum += v;
  }
  for (let i = 0; i < k.length; i++) k[i] /= sum;
  return k;
}

/** Convolve `input` along one axis (0=x, 1=y, 2=z) into `output`. */
function convolveAxis(
  input: Float32Array,
  output: Float32Array,
  nx: number,
  ny: number,
  nz: number,
  axis: 0 | 1 | 2,
  kernel: Float32Array,
): void {
  const r = (kernel.length - 1) >> 1;
  for (let z = 0; z < nz; z++) {
    for (let y = 0; y < ny; y++) {
      for (let x = 0; x < nx; x++) {
        let acc = 0;
        for (let k = -r; k <= r; k++) {
          let xx = x;
          let yy = y;
          let zz = z;
          if (axis === 0) xx = clamp(x + k, 0, nx - 1);
          else if (axis === 1) yy = clamp(y + k, 0, ny - 1);
          else zz = clamp(z + k, 0, nz - 1);
          acc += input[(zz * ny + yy) * nx + xx] * kernel[k + r];
        }
        output[(z * ny + y) * nx + x] = acc;
      }
    }
  }
}

/**
 * Gaussian-blur a 3D volume (x-fastest layout) with the given σ in voxels.
 * Returns a fresh array; σ <= 0 returns a copy unchanged.
 */
export function gaussianBlur3D(
  src: Float32Array,
  dims: [number, number, number],
  sigma: number,
): Float32Array {
  if (sigma <= 0) return src.slice();
  const [nx, ny, nz] = dims;
  const kernel = makeKernel(sigma);
  let a = src.slice();
  let b = new Float32Array(src.length);
  convolveAxis(a, b, nx, ny, nz, 0, kernel); // x: a -> b
  convolveAxis(b, a, nx, ny, nz, 1, kernel); // y: b -> a
  convolveAxis(a, b, nx, ny, nz, 2, kernel); // z: a -> b
  return b;
}
