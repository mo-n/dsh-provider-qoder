import test from 'node:test'
import assert from 'node:assert/strict'
import { qoderBalanceWindow, qoderMonthlyUsagePercentage } from '../src/dsh/balance.ts'

test('Qoder balance prefers totalUsagePercentage', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      totalUsagePercentage: 43.21,
      userQuota: { total: 3000, used: 687, percentage: 22.9, unit: 'credits' },
      orgResourcePackage: { total: 0, used: 0, percentage: 0, unit: 'credits', available: false },
      addOnQuota: { total: 2600, used: 688, percentage: 26.46, unit: 'credits' },
    },
  }), 43.21)
})

test('Qoder balance treats a reported totalUsagePercentage of zero as valid', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      totalUsagePercentage: 0,
      userQuota: { total: 3000, used: 687, percentage: 22.9, unit: 'credits' },
    },
  }), 0)
})

test('Qoder balance falls back to the subscription percentage when totalUsagePercentage is missing', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      userQuota: { total: 3000, used: 687, percentage: 22.9, unit: 'credits' },
      orgResourcePackage: { total: 100, used: 50, percentage: 50, unit: 'credits' },
      addOnQuota: { total: 2600, used: 688, percentage: 26.46, unit: 'credits' },
    },
  }), 22.9)
})

test('Qoder balance computes subscription usage when reported percentages are missing', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      userQuota: { total: 3000, used: 687, remaining: 2313, unit: 'credits' },
      orgResourcePackage: { total: 0, used: 0, remaining: 0, unit: 'credits', available: false },
    },
  }), 22.9)
})

test('Qoder balance does not use add-on credits', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      userQuota: { total: 0, used: 0, percentage: 0, unit: 'credits' },
      orgResourcePackage: { total: 100, used: 100, percentage: 100, unit: 'credits' },
      addOnQuota: { total: 2600, used: 688, percentage: 26.46, unit: 'credits' },
    },
  }), 0)
  assert.equal(qoderMonthlyUsagePercentage({
    usage: { addOnQuota: { percentage: 26.46, unit: 'credits' } },
  }), 0)
})

test('Qoder balance clamps quota percentages to the display range', () => {
  assert.equal(qoderMonthlyUsagePercentage({
    usage: { totalUsagePercentage: 120 },
  }), 100)
  assert.equal(qoderMonthlyUsagePercentage({
    usage: { userQuota: { percentage: -5, unit: 'credits' } },
  }), 0)
})

test('Qoder balance falls back to zero instead of throwing without usage data', () => {
  assert.equal(qoderMonthlyUsagePercentage({}), 0)
  assert.equal(qoderMonthlyUsagePercentage({
    usage: {
      orgResourcePackage: { total: 100, used: 50, percentage: 50, unit: 'credits' },
    },
  }), 0)
})

test('Qoder balance passes the plan expiry shown in the account panel as the monthly reset time', () => {
  assert.deepEqual(qoderBalanceWindow({
    usage: {
      userQuota: { total: 3000, used: 706, remaining: 2294, percentage: 23.53, unit: 'credits' },
    },
    plan: {
      userType: 'pro',
      planTierName: 'Pro',
      isPersonalVersion: false,
      endDate: '2027-01-03T01:05:00.000Z',
    },
  }), {
    monthly: 23.53,
    monthlyResetsAt: '2027-01-03T01:05:00.000Z',
  })
})

test('Qoder balance omits the reset time when the account has no plan expiry', () => {
  assert.deepEqual(qoderBalanceWindow({ usage: { totalUsagePercentage: 24 } }), { monthly: 24 })
  assert.deepEqual(qoderBalanceWindow({
    plan: {
      userType: 'pro',
      planTierName: 'Pro',
      isPersonalVersion: true,
      endDate: 'not-a-date',
    },
  }), { monthly: 0 })
})
