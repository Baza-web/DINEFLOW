import test from 'node:test';
import assert from 'node:assert/strict';
import { Store } from '../src/store.ts';

test('snapshot round-trips state, keeps ids unique and ledgers immutable', () => {
  const a = new Store();
  const id = a.id('user');
  a.users.set(id, { id, tenantId: 't1', email: 'x@y', passwordHash: 'h', active: true, roleIds: [] });
  a.log({ tenantId: 't1', actor: id, action: 'x' } as any);
  a.movements.push(Object.freeze({ id: a.id('mv'), tenantId: 't1', outletId: 'o', ingredientId: 'i', type: 'receipt', qty: 1, valueMinor: 1, by: id, at: 1 }) as any);
  const b = new Store();
  b.restore(a.snapshot());
  assert.equal(b.users.get(id)?.email, 'x@y');
  assert.equal(b.auditFor('t1').length, 1);
  assert.ok(Object.isFrozen(b.movements[0]));
  assert.notEqual(b.id('user'), id);
});
