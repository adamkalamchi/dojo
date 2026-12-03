// Journey: an invitation is claimed by the GitHub account it was made for, matched by GitHub's numeric id, so a handle
// renamed and registered again by someone else claims nothing (infra/hosted/join/index.mjs, claim).
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { invitedAccount } from '../../infra/hosted/join/rules.mjs';

test('only the invited account claims: a re-registered handle does not, and only a trial has no id to match', () => {
  const invite = { github: 'octo-test', github_id: 42 };
  assert.equal(invitedAccount(invite, 42), true);
  assert.equal(invitedAccount(invite, 7), false, 'the same handle, another account');
  assert.equal(
    invitedAccount({ github: 'octo-test' }, 42),
    false,
    'an invitation with no id is not claimable by sign-in',
  );
  assert.equal(invitedAccount({ github: 'dojo-trial-1' }, undefined), true, "the operator's direct invoke");
});
