import { expect } from 'chai';
import PesBufferPool from '../../../src/demux/pes-buffer-pool';

describe('PesBufferPool', function () {
  const freeOf = (pool: any) => pool.free as Uint8Array[];
  const busyOf = (pool: any) => pool.busy as Uint8Array[];

  it('allocates on acquire and reuses after beginPass(true)', function () {
    const pool = new PesBufferPool();
    pool.beginPass(true);
    const first = pool.acquire(100);
    first.fill(1);
    expect(first.byteLength).to.equal(100);
    expect(busyOf(pool).length).to.equal(1);

    pool.beginPass(true);
    const second = pool.acquire(100);
    expect(second.buffer).to.equal(first.buffer);
    expect(busyOf(pool).length).to.equal(1);
    expect(freeOf(pool).length).to.equal(0);
  });

  it('picks the smallest free buffer that fits', function () {
    const pool = new PesBufferPool();
    pool.beginPass(true);
    const hundred = pool.acquire(100);
    pool.acquire(200);
    pool.beginPass(true); // both back on the free list
    const buf = pool.acquire(100);
    expect(buf.buffer).to.equal(hundred.buffer);
    expect(buf.byteLength).to.equal(100);
  });

  it('allocates plainly while the pass is closed', function () {
    const pool = new PesBufferPool();
    const first = pool.acquire(100);
    // Without beginPass(true) the buffer does not return to the pool and a
    // second acquire must not see it.
    pool.beginPass(false);
    const second = pool.acquire(100);
    expect(second.buffer).to.not.equal(first.buffer);
  });

  it('caps the pool at the buffer count limit', function () {
    const pool = new PesBufferPool();
    pool.beginPass(true);
    for (let i = 0; i < 140; i++) {
      pool.acquire(1 + (i % 3));
    }
    pool.beginPass(true);
    expect(freeOf(pool).length).to.be.at.most(128);
  });

  it('caps the pool at the byte budget even below the count cap', function () {
    const pool = new PesBufferPool();
    pool.beginPass(true);
    // 40 buffers of ~150 KB: ~5.8 MB total, well under the count cap.
    for (let i = 0; i < 40; i++) {
      pool.acquire(150000);
    }
    pool.beginPass(true);
    let bytes = 0;
    for (let i = 0; i < freeOf(pool).length; i++) {
      bytes += freeOf(pool)[i].byteLength;
    }
    expect(bytes).to.be.at.most(4 * 1024 * 1024);
  });

  it('poison mode fills recycled buffers with 0xFF', function () {
    const pool = new PesBufferPool(true);
    pool.beginPass(true);
    const first = pool.acquire(4);
    pool.beginPass(true);
    expect(Array.from(first)).to.deep.equal([0xff, 0xff, 0xff, 0xff]);
  });

  it('clear drops all references', function () {
    const pool = new PesBufferPool();
    pool.beginPass(true);
    pool.acquire(100);
    pool.clear();
    expect(freeOf(pool).length).to.equal(0);
    expect(busyOf(pool).length).to.equal(0);
    expect(pool.canReuse).to.equal(false);
  });
});
