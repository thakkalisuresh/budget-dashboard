// Minimal in-memory Firestore double for the bot store's transactions.
//
// runTransaction serializes callers through a queue, which is what Firestore's
// optimistic concurrency achieves (a conflicting transaction retries after the
// winner commits). With `interleave`, tx.get() yields before returning so that a
// NON-transactional read-then-write (a naive claim) would let two callers both
// see "missing" — the test that proves the atomicity claim depends on this.
export function createFakeDb() {
  const docs = new Map();
  const state = { failTransactions: false, transactions: 0 };
  let queue = Promise.resolve();

  const ref = (id) => ({
    id,
    async get() { await Promise.resolve(); return snap(id); },
    async set(value, opts) { await Promise.resolve(); docs.set(id, structuredClone(opts?.merge ? { ...docs.get(id), ...value } : value)); },
    async delete() { await Promise.resolve(); docs.delete(id); },
  });
  const snap = (id) => ({
    exists: docs.has(id),
    id,
    data: () => (docs.has(id) ? structuredClone(docs.get(id)) : undefined),
  });

  return {
    docs,
    state,
    // One namespace for every collection: a `where` only sees docs that have the
    // field, which is how Firestore treats a missing field too.
    collection: () => ({
      doc: ref,
      where: (field, op, value) => ({
        async get() {
          if (op !== '>=') throw new Error(`fake-firestore: where ${op} not supported`);
          return { docs: [...docs.keys()].filter(id => docs.get(id)?.[field] >= value).map(snap) };
        },
      }),
    }),
    runTransaction(fn) {
      const run = async () => {
        if (state.failTransactions) throw new Error('firestore unavailable');
        state.transactions += 1;
        const writes = [];
        const tx = {
          async get(r) { await Promise.resolve(); return snap(r.id); },
          set(r, value) { writes.push(() => docs.set(r.id, structuredClone(value))); },
          delete(r) { writes.push(() => docs.delete(r.id)); },
        };
        const result = await fn(tx);
        writes.forEach((w) => w());
        return result;
      };
      const p = queue.then(run, run);
      queue = p.catch(() => {});
      return p;
    },
  };
}
