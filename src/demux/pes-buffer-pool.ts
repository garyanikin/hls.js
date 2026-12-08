/**
 * Bounded pool of reusable PES scratch buffers.
 *
 * `parsePES` needs a contiguous `Uint8Array` for every reassembled PES
 * payload; without the pool that is one allocation per PES. A buffer is only
 * handed out again once every view into it is gone. `track.samples` views
 * are covered by the `canRecycle` gate: the remuxer replaces `track.samples`
 * with a new empty array when it consumes them and leaves it intact when it
 * skips remuxing, so the gate opens exactly when the samples were consumed.
 * Views that outlive a pass without sitting in `track.samples` (the pending
 * video sample) are copied off the pool first (see
 * `TSDemuxer.detachRetainedViews`).
 */

// Count cap on the buffers the pool tracks. A pass that needs more gets
// plain untracked allocations for the excess; LL-HLS parts stay well under
// the cap.
const MAX_PES_POOL_SIZE = 128;
// Byte cap on top: huge PES payloads (e.g. 4K) could otherwise keep
// hundreds of megabytes pooled. The cap covers free plus busy buffers and is
// enforced on every tracked allocation, not just at the next pass: a paused
// player whose samples pin a whole pass of buffers stays within budget.
const MAX_PES_POOL_BYTES = 4 * 1024 * 1024;

export default class PesBufferPool {
  private free: Uint8Array[] = [];
  private busy: Uint8Array[] = [];
  private freeBytes: number = 0;
  private busyBytes: number = 0;
  private reusable: boolean = false;
  private handedOutTracked: boolean = false;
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
    this.handedOutTracked = false;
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
    this.freeBytes += this.busyBytes;
    this.busyBytes = 0;
    this.busy.length = 0;
    // The byte budget already held across free plus busy, so this only
    // fires when the free list grew for some other reason; keep it as a
    // defensive invariant.
    this.trimFree(MAX_PES_POOL_BYTES, MAX_PES_POOL_SIZE);
    this.reusable = true;
  }

  public get canReuse(): boolean {
    return this.reusable;
  }

  /**
   * True when this pass handed out a tracked buffer (a recycled one or a
   * freshly allocated one that will be recycled next pass). Untracked
   * overflow allocations are never recycled, so views into them are safe.
   */
  public get handedOutTrackedBuffer(): boolean {
    return this.handedOutTracked;
  }

  /**
   * Hands out the smallest pooled buffer that fits `size`. On a miss the new
   * buffer is tracked (and so recyclable) only when the pool can admit it
   * within the byte budget across free plus busy and the count cap. Small
   * free buffers are evicted to make room; a request that still cannot fit
   * gets a plain untracked allocation, which works identically but is never
   * reused.
   */
  public acquire(size: number): Uint8Array {
    if (!this.reusable) {
      return new Uint8Array(size);
    }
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
      this.handedOutTracked = true;
      const buf = free[best];
      free.splice(best, 1);
      this.freeBytes -= buf.byteLength;
      this.busy.push(buf);
      this.busyBytes += buf.byteLength;
      return buf.subarray(0, size);
    }
    const budgetLeft = MAX_PES_POOL_BYTES - this.busyBytes;
    const countLeft = MAX_PES_POOL_SIZE - 1 - this.busy.length;
    if (size <= budgetLeft && countLeft >= 0) {
      this.handedOutTracked = true;
      this.trimFree(budgetLeft - size, countLeft);
      const buf = new Uint8Array(size);
      this.busy.push(buf);
      this.busyBytes += size;
      return buf;
    }
    return new Uint8Array(size);
  }

  /**
   * Evicts the smallest free buffers until the free list holds at most
   * `maxBytes` across at most `maxCount` buffers. Smallest-first: buffers too
   * small for current requests are the least likely to fit future PES
   * payloads and the cheapest to reallocate, while keeping the largest free
   * buffers preserves reuse of big PES payloads (I-frames).
   */
  private trimFree(maxBytes: number, maxCount: number): void {
    if (this.freeBytes <= maxBytes && this.free.length <= maxCount) {
      return;
    }
    this.free.sort((a, b) => a.byteLength - b.byteLength);
    let bytes = this.freeBytes;
    let trim = 0;
    while (this.free.length - trim > maxCount || bytes > maxBytes) {
      bytes -= this.free[trim].byteLength;
      trim++;
    }
    if (trim) {
      this.free.splice(0, trim);
      this.freeBytes = bytes;
    }
  }

  /**
   * Drops all references. Samples may still view into the buffers, so this
   * must only be called when they are about to be discarded with the pool.
   */
  public clear(): void {
    this.free = [];
    this.busy = [];
    this.freeBytes = 0;
    this.busyBytes = 0;
    this.reusable = false;
    this.handedOutTracked = false;
  }
}
