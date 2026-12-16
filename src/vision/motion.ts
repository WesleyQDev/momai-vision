/**
 * Cheap motion gate in pure JS — no OpenCV needed.
 *
 * Downscales the frame to a coarse grid (block averages) and compares it to
 * a baseline. Runs in ~1ms so it can gate the expensive YOLO/scene stages.
 */

export type Sensitivity = 'low' | 'med' | 'high'

const GRID_W = 40
const GRID_H = 30
const RGBA_STRIDE = 4
// Sampling stride inside each block: a 2x2 subsample keeps the signal while
// cutting the pixel scan by 4x on 1080p/high-resolution inputs.
const SAMPLE_STEP = 2

const THRESHOLDS: Record<Sensitivity, number> = {
  low: 14,
  med: 9,
  high: 5
}

export interface MotionOptions {
  sensitivity?: Sensitivity
  minArea?: number // min blocks above threshold (default 3)
}

export class MotionGate {
  private baseline: Float32Array | null = null

  reset(): void {
    this.baseline = null
  }

  /**
   * Returns true when the frame differs from the previous one beyond the
   * configured sensitivity. Caller feeds jpeg-js decoded RGBA pixels
   * (4 bytes per pixel); alpha is ignored.
   */
  check(rgba: Uint8Array, width: number, height: number, options: MotionOptions = {}): boolean {
    const threshold = THRESHOLDS[options.sensitivity || 'med']
    const minArea = options.minArea ?? 3
    const blocks = this.toGrid(rgba, width, height)
    if (!this.baseline) {
      this.baseline = blocks
      return false
    }
    const prev = this.baseline
    let changed = 0
    for (let i = 0; i < blocks.length; i++) {
      if (Math.abs(blocks[i] - prev[i]) > threshold) changed++
    }
    this.baseline = blocks
    return changed >= minArea
  }

  private toGrid(rgba: Uint8Array, width: number, height: number): Float32Array {
    const grid = new Float32Array(GRID_W * GRID_H)
    const bw = Math.max(1, Math.floor(width / GRID_W))
    const bh = Math.max(1, Math.floor(height / GRID_H))
    for (let gy = 0; gy < GRID_H; gy++) {
      for (let gx = 0; gx < GRID_W; gx++) {
        let sum = 0
        let count = 0
        const yStart = gy * bh
        const yEnd = Math.min((gy + 1) * bh, height)
        const xStart = gx * bw
        const xEnd = Math.min((gx + 1) * bw, width)
        for (let y = yStart; y < yEnd; y += SAMPLE_STEP) {
          for (let x = xStart; x < xEnd; x += SAMPLE_STEP) {
            const i = (y * width + x) * RGBA_STRIDE
            sum += rgba[i] + rgba[i + 1] + rgba[i + 2]
            count++
          }
        }
        grid[gy * GRID_W + gx] = count > 0 ? sum / (count * 3) : 0
      }
    }
    return grid
  }
}
