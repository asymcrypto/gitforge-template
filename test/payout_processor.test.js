// Automated tests for the bounty payout calculation logic
// (amount parsing, validation boundaries, fee/rounding, end-to-end simulated payout).
//
// Run with: npm test   (node --test)

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');

const PayoutProcessor = require(path.join(__dirname, '..', '.github', 'scripts', 'payout_processor'));

// Build a processor with a stubbed logger so tests never touch audit files on disk.
function makeProcessor(configOverrides = {}) {
  const p = new PayoutProcessor();
  p.bountyConfig = Object.assign({}, p.bountyConfig, configOverrides);
  p.logger = {
    logPayoutAttempt: () => 'audit-test-id',
    logPayoutSuccess: () => {},
    logPayoutFailure: () => {},
  };
  return p;
}

test('extractBountyAmount parses explicit bounty amounts', () => {
  const p = makeProcessor();
  assert.deepEqual(p.extractBountyAmount('Bounty Amount: $50'), { amount: 50, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount('Fixes #12\nBounty Amount: $75'), { amount: 75, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount('Bounty Amount: 120.50'), { amount: 120.5, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount('bounty amount $200'), { amount: 200, currency: 'USD' });
});

test('extractBountyAmount converts equity percentages using the default valuation', () => {
  const p = makeProcessor();
  assert.deepEqual(p.extractBountyAmount('Equity: 2%'), { amount: 20000, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount('Equity: 0.50'), { amount: 5000, currency: 'USD' });
});

test('extractBountyAmount returns zero when no amount is present', () => {
  const p = makeProcessor();
  assert.deepEqual(p.extractBountyAmount(''), { amount: 0, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount(null), { amount: 0, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount(undefined), { amount: 0, currency: 'USD' });
  assert.deepEqual(p.extractBountyAmount('just a bug report'), { amount: 0, currency: 'USD' });
});

test('validatePayoutAmount enforces the configured min/max boundaries', () => {
  const p = makeProcessor({ min_bounty_amount: 50, max_bounty_amount: 5000 });
  assert.equal(p.validatePayoutAmount(50).valid, true, 'min boundary is inclusive');
  assert.equal(p.validatePayoutAmount(5000).valid, true, 'max boundary is inclusive');
  assert.equal(p.validatePayoutAmount(49.99).valid, false, 'below minimum is rejected');
  assert.equal(p.validatePayoutAmount(5000.01).valid, false, 'above maximum is rejected');
  assert.equal(p.validatePayoutAmount(0).valid, false, 'zero is rejected');
  assert.equal(p.validatePayoutAmount(-50).valid, false, 'negative amounts are rejected');
});

test('validatePayoutAmount rejects non-numeric and non-finite amounts', () => {
  const p = makeProcessor({ min_bounty_amount: 50, max_bounty_amount: 5000 });
  for (const bad of [NaN, Infinity, -Infinity, undefined, null, '100', {}]) {
    const res = p.validatePayoutAmount(bad);
    assert.equal(res.valid, false, `${String(bad)} must be rejected`);
    assert.match(res.error, /not a valid/i);
  }
});

test('calculateFee applies the default 5% fee and rounds to cents', () => {
  const p = makeProcessor({ transaction_fee_percentage: undefined });
  assert.deepEqual(p.calculateFee(50), { fee_amount: 2.5, net_amount: 47.5, fee_percentage: 5 });
  assert.deepEqual(p.calculateFee(75), { fee_amount: 3.75, net_amount: 71.25, fee_percentage: 5 });
  assert.deepEqual(p.calculateFee(100), { fee_amount: 5, net_amount: 95, fee_percentage: 5 });
  assert.deepEqual(p.calculateFee(0), { fee_amount: 0, net_amount: 0, fee_percentage: 5 });
});

test('calculateFee honours a custom fee percentage', () => {
  const p = makeProcessor({ transaction_fee_percentage: 1 });
  assert.deepEqual(p.calculateFee(100), { fee_amount: 1, net_amount: 99, fee_percentage: 1 });
  const zeroFee = makeProcessor({ transaction_fee_percentage: 0 });
  // 0 falls back to the default 5% because of the `|| 5` guard in calculateFee.
  assert.equal(zeroFee.calculateFee(100).fee_percentage, 5);
});

test('calculateFee never loses or invents cents to rounding drift', () => {
  const p = makeProcessor({ transaction_fee_percentage: 5 });
  // 50.5 * 5% = 2.525 -> fee 2.53, net must be 47.97 (old code produced 47.98, sum 50.51).
  const feeUpdate = p.calculateFee(50.5);
  assert.equal(feeUpdate.fee_amount, 2.53);
  assert.equal(feeUpdate.net_amount, 47.97);

  for (let cents = 5000; cents <= 500000; cents += 7) {
    const amount = cents / 100;
    const { fee_amount, net_amount } = p.calculateFee(amount);
    assert.equal(
      Math.round((fee_amount + net_amount) * 100),
      cents,
      `fee + net must equal amount for $${amount}`
    );
    assert.equal(Math.round(fee_amount * 100) / 100, fee_amount, 'fee has at most 2 decimals');
    assert.equal(Math.round(net_amount * 100) / 100, net_amount, 'net has at most 2 decimals');
  }
});

test('processPayout pays the net amount for a valid bounty (simulated)', async () => {
  const p = makeProcessor({ payment_processor: 'simulated' });
  const res = await p.processPayout({
    pr_number: 1,
    contributor: 'octocat',
    amount: 100,
    currency: 'USD',
    issue_number: 16,
    bounty_label: 'bounty',
  });
  assert.equal(res.success, true);
  assert.equal(res.amount, 100);
  assert.equal(res.fee_amount, 5);
  assert.equal(res.net_amount, 95);
  assert.match(res.transaction_id, /^SIM_/);
});

test('processPayout fails cleanly for out-of-range or invalid amounts', async () => {
  const p = makeProcessor({ payment_processor: 'simulated' });
  const low = await p.processPayout({
    pr_number: 2, contributor: 'octocat', amount: 10, currency: 'USD', issue_number: 16, bounty_label: 'bounty',
  });
  assert.equal(low.success, false);
  assert.match(low.error, /below minimum/i);

  const nan = await p.processPayout({
    pr_number: 3, contributor: 'octocat', amount: NaN, currency: 'USD', issue_number: 16, bounty_label: 'bounty',
  });
  assert.equal(nan.success, false);
  assert.match(nan.error, /not a valid/i);
});
