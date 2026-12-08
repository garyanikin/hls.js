/**
 * Bounded pool of reusable PES scratch buffers.
 *
 * `parsePES` needs a contiguous `Uint8Array` for every reassembled PES
 * payload; without the pool that is one allocation per PES. Buffers return to
 * the pool only when `beginPass` is told every view into them is gone:
 * samples view into pooled buffers until the remuxer consumes them (it clears
 * `track.samples`), and views kept across passes must be copied off the pool
 * first (see `TSDemuxer.detachRetainedViews`).
 */

// At most one pass worth of PES buffers per track; LL-HLS parts stay
// well under this.
const MAX_PES_POOL_SIZE = 128;
// Byte cap on top: huge PES payloads (e.g. 4K) could otherwise keep
// hundreds of megabytes pooled.
const MAX_PES_POOL_BYTES = 4 * 1024 * 1024;

export default class PesBufferPool {
  private free: Uint8Array[] = [];
  private busy: Uint8Array[] = [];
  private reusable: boolean = false;
  // Test-only: fill recycled buffers with 0xFF so any read that outlived the
  // recycle fails loudly instead of passing on stale-but-correct bytes.
  private readonly poisonRecycled: boolean;

  constructor(poisonRecycled: boolean = false) {
    this.poisonRecycled = poisonRecycled;
  }

  /**
   * Opens the pool for reuse at the start of a pass, or shuts it down while
   * the track still holds samples. Recycling is safe only when
   * `track.samples` is empty; `canRecycle` carries that gate.
   */
  public beginPass(canRecycle: boolean): void {
    if (!canRecycle) {
      this.reusable = false;
      return;
    }
    if (this.poisonRecycled) {
      for (let i = 0; i < this.busy.length; i++) {
        this.busy[i].fill(0xff);
      }
    }
    for (let i = 0; i < this.busy.length; i++) {
      this.free.push(this.busy[i]);
    }
    this.busy = [];
    // Both caps apply at any pool size: the byte budget must hold even when
    // the count cap has not been hit (e.g. a few multi-megabyte 4K PES
    // buffers).
    let bytes = 0;
    for (let i = 0; i < this.free.length; i++) {
      bytes += this.free[i].byteLength;
    }
    if (this.free.length > MAX_PES_POOL_SIZE || bytes > MAX_PES_POOL_BYTES) {
      this.free.sort((a, b) => a.byteLength - b.byteLength);
      let trim = 0;
      while (
        this.free.length - trim > MAX_PES_POOL_SIZE ||
        bytes > MAX_PES_POOL_BYTES
      ) {
        bytes -= this.free[trim].byteLength;
        trim++;
      }
      if (trim) {
        this.free.splice(0, trim);
      }
    }
    this.reusable = true;
  }

  public get canReuse(): boolean {
    return this.reusable;
  }

  /**
   * Hands out the smallest pooled buffer that fits `size`, allocating a new
   * one on a miss.
   */
  public acquire(size: number): Uint8Array {
    const free = this.free;
    let best = -1;
    for (let k = 0; k < free.length; k++) {
      if (
        free[k].byteLength >= size &&
        (best === -1 || free[k].byteLength < free[best].byteLength)
      ) {
        best = k;
      }
    }
    if (best !== -1) {
      const buf = free[best];
      free.splice(best, 1);
      this.busy.push(buf);
      return buf.subarray(0, size);
    }
    const buf = new Uint8Array(size);
    this.busy.push(buf);
    return buf;
  }

  /**
   * Drops all references. Samples may still view into the buffers, so this
   * must only be called when they are about to be discarded with the pool.
   */
  public clear(): void {
    this.free = [];
    this.busy = [];
    this.reusable = false;
  }
}
