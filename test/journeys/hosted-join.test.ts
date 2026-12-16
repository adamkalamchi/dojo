// Journey: a customer pays first, and what they paid for is who they are: a claim carries the id of a checkout that is
// complete with a live subscription (or the owner's invite code), and the email they paid with is kept as theirs
// (infra/hosted/join/index.mjs, claim).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { purchase } from '../../infra/hosted/join/rules.mjs';

test('a checkout buys a server only when it is complete and its subscription live: its email and subscription', () => {
  const checkout = (over: object) => ({
    status: 'complete',
    customer_details: { email: 'ada@example.com' },
    subscription: { id: 'sub_1', status: 'active' },
    ...over,
  });
  assert.deepEqual(purchase(checkout({})), { email: 'ada@example.com', subscription: 'sub_1' });
  assert.equal(purchase(checkout({ status: 'open' })), null, 'not paid yet');
  assert.equal(purchase(checkout({ subscription: { id: 'sub_1', status: 'canceled' } })), null, 'cancelled since');
  assert.equal(purchase(checkout({ subscription: null })), null, 'a one-off payment buys no server');
  assert.equal(purchase(null), null, 'a checkout Stripe does not have');
});
