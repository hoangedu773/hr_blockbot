import './require-isolated-db.mjs';
import { before, after, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { setTimeout as delay } from 'node:timers/promises';
import { connectDB, disconnectDB } from '../dist/db.js';
import { NotificationModel } from '../dist/models/Notification.js';
import { UserModel } from '../dist/models/User.js';
import { performanceFixture, cmd, ev, manualScores } from './helpers/performance-kpi-fixture.mjs';
import { pid } from '../dist/services/performance-kpi-common.service.js';
import * as E from '../dist/services/performance-kpi-evaluation.service.js';
import { flushPerformanceNotices } from '../dist/services/performance-kpi-notification.service.js';

let f, hr, sm, staff, evaluation;
const outbox = () => mongoose.connection.collection('performance_kpi_events');

async function bounded(promise) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('Operation waited for notification delivery')), 2000);
    })]);
  } finally { clearTimeout(timer); }
}

async function delivered(key) {
  for (let attempt = 0; attempt < 100; attempt++) {
    const event = await outbox().findOne({ dedupeKey: key });
    if (event?.completedAt) return event;
    await delay(20);
  }
  assert.fail('Durable notification was not drained after delivery resumed');
}

before(async () => {
  await connectDB();
  await NotificationModel.init();
  f = await performanceFixture();
  [hr, sm, staff] = await Promise.all(['hr', 'sm', 'staff'].map(f.principal));
  const opened = await E.openPerformancePeriod(hr, '2026-11', cmd(f.policies.STAFF.version, {
    policyId: f.policies.STAFF.id, employeeIds: [staff.employeeId], reason: 'Mở hồ sơ trong database kiểm thử riêng.',
  }));
  evaluation = opened.evaluations[0];
  await flushPerformanceNotices();
});

after(async () => {
  mock.restoreAll();
  await flushPerformanceNotices();
  await delay(30);
  await disconnectDB();
});

test('saved evaluation returns with a durable event without scanning a global notification backlog', async () => {
  const backlogKey = 'owned-backlog:' + evaluation.id;
  await outbox().insertOne({ _id: pid(backlogKey), type: 'performance_kpi_opened',
    entityKind: 'performance_kpi', entityId: evaluation.id, dedupeKey: backlogKey,
    employeeIds: [staff.employeeId], delivered: [], at: new Date(0), completedAt: null });
  const collection = outbox();
  const find = collection.find.bind(collection);
  let backlogScans = 0;
  const probe = mock.method(collection, 'find', (query, ...options) => {
    if (query.completedAt === null && !query._id) backlogScans++;
    return find(query, ...options);
  });
  try {
    evaluation = await bounded(E.mutatePerformanceEvaluation(sm, evaluation.id, 'manager-score', cmd(evaluation.version, {
      criteriaScores: manualScores('STAFF', 75), reason: 'Chấm điểm có bằng chứng trong database kiểm thử.', evidenceRefs: ev,
    })));
    const stored = await E.getPerformanceEvaluation(staff, evaluation.id);
    assert.equal(stored.version, evaluation.version);
    assert.equal(stored.finalScore, evaluation.finalScore);
    assert.ok(await outbox().findOne({ dedupeKey: 'performance_kpi_score_ready:' + evaluation.id + ':' + evaluation.version }));
    assert.equal(backlogScans, 0);
    assert.equal((await outbox().findOne({ _id: pid(backlogKey) })).completedAt, null);
  } finally { probe.mock.restore(); }
  await flushPerformanceNotices();
  assert.ok((await outbox().findOne({ _id: pid(backlogKey) })).completedAt);
});

test('slow delivery never holds the mutation response; replay preserves one outbox event and one notification per recipient', async () => {
  const nextVersion = evaluation.version + 1;
  const key = 'performance_kpi_score_ready:' + evaluation.id + ':' + nextVersion;
  let resumeDelivery, enteredDelivery;
  const gate = new Promise(resolve => { resumeDelivery = resolve; });
  const entered = new Promise(resolve => { enteredDelivery = resolve; });
  const updateOne = NotificationModel.updateOne.bind(NotificationModel);
  const probe = mock.method(NotificationModel, 'updateOne', async (filter, ...args) => {
    if (filter.dedupeKey === key) { enteredDelivery(); await gate; }
    return updateOne(filter, ...args);
  });
  const input = cmd(evaluation.version, { criteriaScores: manualScores('STAFF', 80),
    reason: 'Chấm theo bằng chứng trong database kiểm thử riêng.', evidenceRefs: ev });
  try {
    evaluation = await bounded(E.mutatePerformanceEvaluation(sm, evaluation.id, 'manager-score', input));
    const event = await outbox().findOne({ dedupeKey: key });
    assert.equal(event.entityId, evaluation.id);
    assert.equal(event.completedAt, null);
    await bounded(entered);
    const replay = await bounded(E.mutatePerformanceEvaluation(sm, evaluation.id, 'manager-score', input));
    assert.equal(replay.version, nextVersion);
    assert.equal(await outbox().countDocuments({ dedupeKey: key }), 1);
  } finally { resumeDelivery(); probe.mock.restore(); }
  await delivered(key);
  await flushPerformanceNotices();
  const notices = await NotificationModel.find({ dedupeKey: key }).lean();
  assert.equal(notices.length, 2);
  assert.equal(new Set(notices.map(row => String(row.userId))).size, 2);
  assert.equal(notices.some(row => String(row.userId) === String(f.actors.staffB.user._id)), false);
});

test('appeal reviewer discovery runs after response; scheduled recovery retains scoped recipients and dedupe', async () => {
  evaluation = await E.mutatePerformanceEvaluation(sm, evaluation.id, 'finalize', cmd(evaluation.version, {
    reason: 'Công bố điểm tạm trong database kiểm thử.', evidenceRefs: ev,
  }));
  evaluation = await E.mutatePerformanceEvaluation(staff, evaluation.id, 'reconsideration', cmd(evaluation.version, {
    reason: 'Đề nghị đối chiếu lại tiêu chí phục vụ.', evidenceRefs: ev, criterionCodes: ['service'], taskIds: [],
  }));
  evaluation = await E.mutatePerformanceEvaluation(sm, evaluation.id, 'reconsideration-response', cmd(evaluation.version, {
    decision: 'UPHELD', reason: 'Đã đối chiếu và giữ nguyên điểm theo bằng chứng.', evidenceRefs: ev,
  }));
  await flushPerformanceNotices();
  await UserModel.updateOne({ _id: f.actors.hr2.user._id }, {
    $set: { 'authorization.grants.1.scope.storeIds': [String(f.stores[1]._id)] },
  });
  let releaseReviewers, enteredReviewers;
  const gate = new Promise(resolve => { releaseReviewers = resolve; });
  const entered = new Promise(resolve => { enteredReviewers = resolve; });
  const users = mongoose.connection.collection('users');
  const find = users.find.bind(users);
  const probe = mock.method(users, 'find', (filter, ...options) => {
    const cursor = find(filter, ...options);
    if (filter['authorization.profile']?.$in?.includes('hr')) {
      const toArray = cursor.toArray.bind(cursor);
      cursor.toArray = async () => { enteredReviewers(); await gate; return toArray(); };
    }
    return cursor;
  });
  const key = 'performance_kpi_appeal_requested:' + evaluation.id + ':' + (evaluation.version + 1);
  try {
    evaluation = await bounded(E.mutatePerformanceEvaluation(staff, evaluation.id, 'appeal', cmd(evaluation.version, {
      reason: 'Chuyển người xét độc lập trong database kiểm thử.', evidenceRefs: ev, criterionCodes: ['service'], taskIds: [],
    })));
    assert.equal(evaluation.evaluationStatus, 'PENDING_DISPUTE');
    const event = await outbox().findOne({ dedupeKey: key });
    assert.equal(event.includeReviewers, true);
    assert.equal(event.completedAt, null);
    await bounded(entered);
    // Authorization is evaluated when draining, including a grant revoked after enqueue.
    await UserModel.updateOne({ _id: f.actors.sm.user._id }, {
      $set: { 'authorization.grants.1.revokedAt': new Date().toISOString() },
    });
  } finally { releaseReviewers(); probe.mock.restore(); }
  await delivered(key);
  await flushPerformanceNotices();
  await flushPerformanceNotices();
  const notices = await NotificationModel.find({ dedupeKey: key }).lean();
  assert.deepEqual(new Set(notices.map(row => String(row.userId))), new Set([
    String(f.actors.hr.user._id), String(f.actors.am.user._id), String(f.actors.staff.user._id),
  ]));
  assert.equal(await outbox().countDocuments({ dedupeKey: key }), 1);
});
