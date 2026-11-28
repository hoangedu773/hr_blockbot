import './require-isolated-db.mjs';
import { before, after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import * as C from '@hr-blockbot/contracts';
import { connectDB, disconnectDB } from '../dist/db.js';
import { EvaluationModel } from '../dist/models/Evaluation.js';
import { UserModel } from '../dist/models/User.js';
import { performanceFixture, cmd } from './helpers/performance-kpi-fixture.mjs';
import { pHistory } from '../dist/services/performance-kpi-common.service.js';
import * as E from '../dist/services/performance-kpi-evaluation.service.js';

let fixture, hr, sm, staff, seed;
const period = '2026-11';
const employeeIds = rows => rows.map(row => row.employeeId).sort();

before(async () => {
  await connectDB();
  fixture = await performanceFixture();
  [hr, sm, staff] = await Promise.all(['hr', 'sm', 'staff'].map(fixture.principal));
  for (const role of ['STAFF', 'PTCH', 'SM']) {
    const result = await E.openPerformancePeriod(hr, period, cmd(fixture.policies[role].version, {
      policyId: fixture.policies[role].id,
      employeeIds: [String(fixture.actors[role.toLowerCase()].employee._id)],
      reason: 'Mở hồ sơ kiểm thử phạm vi truy hồi.',
    }));
    if (role === 'STAFF') seed = result.evaluations.find(row => row.employeeId === staff.employeeId);
  }
});
after(disconnectDB);

async function insertSnapshot(actor, store) {
  const id = new mongoose.Types.ObjectId();
  const snapshot = C.PerformanceEvaluationSchema.parse({
    ...seed, id: String(id), employeeId: String(actor.employee._id),
    employeeName: actor.employee.fullName, storeId: String(store._id),
    storeName: store.store_name, history: [],
  });
  snapshot.history = [pHistory(null, snapshot, hr, 'EVALUATION_OPENED', cmd(0))];
  await EvaluationModel.collection.insertOne({
    _id: id, employeeId: actor.employee._id, storeId: store._id, period,
    frameworkVersion: 2, version: snapshot.version, status: 'ANALYZED',
    performanceSnapshot: snapshot,
    ownerPreparationArchive: { beforeImage: 'x'.repeat(1024 * 1024) },
  });
  return id;
}

test('staff reads only self before parsing unrelated same-store and cross-store snapshots', async () => {
  const unrelatedIds = [new mongoose.Types.ObjectId(), new mongoose.Types.ObjectId()];
  await EvaluationModel.collection.insertMany(unrelatedIds.map((id, index) => ({
    _id: id, employeeId: id, period, frameworkVersion: 2,
    performanceSnapshot: {
      employeeId: String(fixture.actors.staffB.employee._id),
      storeId: String(fixture.stores[index]._id),
      invalidUnrelatedSnapshot: true,
    },
    ownerPreparationArchive: { beforeImage: 'x'.repeat(1024 * 1024) },
  })));
  try {
    const rows = await E.listPerformanceEvaluations(staff, period);
    assert.deepEqual(employeeIds(rows), [staff.employeeId]);
    const dashboard = await E.performanceDashboard(staff, period);
    assert.equal(dashboard.summary.total, 1);
    assert.deepEqual(employeeIds(dashboard.evaluations), [staff.employeeId]);
  } finally {
    await EvaluationModel.collection.deleteMany({ _id: { $in: unrelatedIds } });
  }
});

test('SM retains own/team scope and final relation checks while other-store snapshots stay unread', async () => {
  const unrelated = await insertSnapshot(fixture.actors.aom, fixture.stores[0]);
  const otherStore = new mongoose.Types.ObjectId();
  await EvaluationModel.collection.insertOne({
    _id: otherStore, employeeId: fixture.actors.staffB.employee._id, period, frameworkVersion: 2,
    performanceSnapshot: {
      employeeId: String(fixture.actors.staffB.employee._id),
      storeId: String(fixture.stores[1]._id), invalidUnrelatedSnapshot: true,
    },
  });
  try {
    const rows = await E.listPerformanceEvaluations(sm, period);
    assert.deepEqual(employeeIds(rows), [staff.employeeId, sm.employeeId,
      String(fixture.actors.ptch.employee._id)].sort());
    assert.equal(rows.some(row => row.employeeId === String(fixture.actors.aom.employee._id)), false);
  } finally {
    await EvaluationModel.collection.deleteMany({ _id: { $in: [unrelated, otherStore] } });
  }
});

test('region-scoped HR and AM retain authorized visibility and omit root archives from the database read', async () => {
  const unrelated = await insertSnapshot(fixture.actors.aom, fixture.stores[0]);
  const otherStore = await insertSnapshot(fixture.actors.staffB, fixture.stores[1]);
  const originalFind = EvaluationModel.collection.find;
  const observed = [];
  const observer = mock.method(EvaluationModel.collection, 'find', function (filter, options) {
    observed.push(options);
    return originalFind.call(this, filter, options);
  });
  try {
    await UserModel.updateOne({ _id: fixture.actors.hr.user._id }, { $set: {
      'authorization.grants.1.scope.storeIds': [],
      'authorization.grants.1.scope.regionIds': [String(fixture.regions[0]._id)],
    } });
    const regionalHr = await fixture.principal('hr');
    const hrRows = await E.listPerformanceEvaluations(regionalHr, period);
    assert.deepEqual(employeeIds(hrRows), [staff.employeeId, sm.employeeId,
      String(fixture.actors.ptch.employee._id), String(fixture.actors.aom.employee._id)].sort());
    const amRows = await E.listPerformanceEvaluations(await fixture.principal('am'), period);
    assert.deepEqual(employeeIds(amRows), [staff.employeeId, sm.employeeId,
      String(fixture.actors.ptch.employee._id)].sort());
    assert.ok(observed.length >= 2);
    for (const options of observed) {
      assert.equal(options.projection.performanceSnapshot, 1);
      assert.equal(options.projection.ownerPreparationArchive, undefined);
      assert.equal(Object.keys(options.projection).filter(key => key !== '_id').length, 1);
    }
    await assert.rejects(E.getPerformanceEvaluation(sm, String(otherStore)), error => error.status === 403);
  } finally {
    observer.mock.restore();
    await EvaluationModel.collection.deleteMany({ _id: { $in: [unrelated, otherStore] } });
  }
});

test('missing read grants remains deny-by-default', async () => {
  const id = fixture.actors.staff.user._id;
  const user = await UserModel.collection.findOne({ _id: id });
  await UserModel.collection.updateOne({ _id: id }, { $set: {
    'authorization.grants': user.authorization.grants.map(grant => ({
      ...grant, capabilities: grant.capabilities.filter(cap => !cap.startsWith('performance_kpi.read_')),
    })),
  } });
  try {
    assert.deepEqual(await E.listPerformanceEvaluations(await fixture.principal('staff'), period), []);
  } finally {
    await UserModel.collection.updateOne({ _id: id }, { $set: { 'authorization.grants': user.authorization.grants } });
  }
});

test('overview projects bounded metadata without loading nested evidence or audit histories', async () => {
  const inserted = await insertSnapshot(fixture.actors.aom, fixture.stores[0]);
  await EvaluationModel.collection.updateOne({ _id: inserted }, {
    $set: { 'performanceSnapshot.history': [{ deliberatelyInvalidHeavyHistory: 'x'.repeat(1024 * 1024) }] },
  });
  const original = EvaluationModel.collection.find;
  const observed = [];
  const probe = mock.method(EvaluationModel.collection, 'find', function (filter, options) {
    observed.push(options.projection);
    return original.call(this, filter, options);
  });
  try {
    const overview = await E.performanceOverview(await fixture.principal('hr'), period);
    assert.ok(overview.evaluations.some(row => row.id === String(inserted)));
    assert.ok(observed.length);
    for (const projection of observed) {
      assert.equal(projection.performanceSnapshot, undefined);
      assert.equal(projection['performanceSnapshot.id'], 1);
      assert.equal(Object.keys(projection).some(key => /history|policySnapshot|evidence/.test(key)), false);
    }
    for (const row of overview.evaluations) {
      assert.equal('history' in row, false);
      assert.equal('policySnapshot' in row, false);
      assert.equal('criteriaScores' in row, false);
    }
  } finally { probe.mock.restore(); await EvaluationModel.collection.deleteOne({ _id: inserted }); }
});

test('overview retains self and direct-report scope, with summaries matching full dashboards', async () => {
  for (const principal of [await fixture.principal('hr'), sm, staff]) {
    const overview = await E.performanceOverview(principal, period);
    const full = await E.performanceDashboard(principal, period);
    assert.deepEqual(employeeIds(overview.evaluations), employeeIds(full.evaluations));
    assert.deepEqual(overview.summary, full.summary);
  }
});

test('selected-store dashboard bounds the database query and rejects outside scopes', async () => {
  const other = await insertSnapshot(fixture.actors.staffB, fixture.stores[1]);
  const original = EvaluationModel.collection.find;
  const observed = [];
  const probe = mock.method(EvaluationModel.collection, 'find', function (filter, options) {
    observed.push(filter); return original.call(this, filter, options);
  });
  try {
    const selected = await E.performanceDashboard(await fixture.principal('hr'), period, String(fixture.stores[0]._id));
    assert.ok(selected.evaluations.length);
    assert.ok(selected.evaluations.every(row => row.storeId === String(fixture.stores[0]._id)));
    assert.ok(observed.length);
    assert.ok(observed.every(filter => filter['performanceSnapshot.storeId'] === String(fixture.stores[0]._id)));
    await assert.rejects(E.performanceDashboard(sm, period, String(fixture.stores[1]._id)), error => error.status === 403);
    await assert.rejects(E.performanceDashboard(staff, period, String(fixture.stores[0]._id)), error => error.status === 403);
  } finally { probe.mock.restore(); await EvaluationModel.collection.deleteOne({ _id: other }); }
});

test('revoking a direct edge still removes the employee from a stale SM principal', async () => {
  await mongoose.connection.collection('management_relations').updateOne({
    managerEmployeeId: fixture.actors.sm.employee._id, employeeId: fixture.actors.staff.employee._id,
  }, { $set: { revokedAt: new Date() } });
  const rows = await E.listPerformanceEvaluations(sm, period);
  assert.equal(rows.some(row => row.employeeId === staff.employeeId), false);
  assert.ok(rows.some(row => row.employeeId === sm.employeeId));
  const overview = await E.performanceOverview(sm, period);
  assert.equal(overview.evaluations.some(row => row.employeeId === staff.employeeId), false);
});
