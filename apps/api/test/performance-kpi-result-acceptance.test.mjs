import './require-isolated-db.mjs';
import { before, beforeEach, after, test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import mongoose from 'mongoose';
import * as C from '@hr-blockbot/contracts';
import { connectDB, disconnectDB } from '../dist/db.js';
import { createApp } from '../dist/app.js';
import { performanceFixture, cmd, ev, manualScores } from './helpers/performance-kpi-fixture.mjs';
import * as E from '../dist/services/performance-kpi-evaluation.service.js';
import * as F from '../dist/services/performance-kpi-framework.service.js';
import * as T from '../dist/services/task-instance.service.js';
import { EvaluationModel } from '../dist/models/Evaluation.js';
import { TaskInstanceModel } from '../dist/models/TaskInstance.js';
import { UserModel } from '../dist/models/User.js';
import { digest } from '../dist/services/project-audit.service.js';
import { verifyHistory } from '../dist/services/performance-kpi-common.service.js';

let f, hr, sm, am, staff, ptch, server, base;
const reason = { reason: 'Đối chiếu và công bố kết quả KPI kiểm thử.', evidenceRefs: ev };
const mutation = (actor, e, action, extra = reason) => E.mutatePerformanceEvaluation(actor, e.id, action, cmd(e.version, extra));
const blocked = code => error => error.code === `PERFORMANCE_KPI_${code}`;

before(async () => {
  await connectDB();
  f = await performanceFixture();
  [hr, sm, am, staff, ptch] = await Promise.all(['hr', 'sm', 'am', 'staff', 'ptch'].map(f.principal));
  server = createServer(createApp());
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  base = `http://127.0.0.1:${server.address().port}/api/performance-kpi/evaluations/`;
});
beforeEach(async () => { await EvaluationModel.deleteMany({}); await TaskInstanceModel.deleteMany({}); });
after(async () => {
  if (server?.listening) { server.closeAllConnections(); await new Promise(resolve => server.close(resolve)); }
  await disconnectDB();
});

async function open(role = 'STAFF', actor = staff) {
  const policy = (await F.getPerformancePolicies(hr, '2026-11')).find(p => p.role === role);
  return (await E.openPerformancePeriod(hr, '2026-11', cmd(policy.version, { policyId: policy.id, employeeIds: [actor.employeeId], reason: reason.reason }))).evaluations[0];
}
async function publish(score = 80, role = 'STAFF', actor = staff, evaluator = sm) {
  let e = await open(role, actor);
  e = await mutation(evaluator, e, 'manager-score', { ...reason, criteriaScores: manualScores(role, score) });
  return mutation(evaluator, e, 'finalize');
}
async function post(alias, e, body) {
  const response = await fetch(base + e.id + '/accept-result', { method: 'POST', headers: { Authorization: `Bearer ${f.actors[alias].token}`, 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() };
}
const dispute = { ...reason, criterionCodes: ['service'], taskIds: [] };

test('published own consent is audited once, replayable, and permits the actual evaluator to finalize early', async () => {
  const published = await publish();
  assert.ok(published.reconsiderationDeadlineAt > new Date().toISOString());
  await assert.rejects(mutation(sm, published, 'finalize'), blocked('PROVISIONAL_ONLY'));
  const request = cmd(published.version);
  const response = await post('staff', published, request);
  assert.equal(response.status, 200, JSON.stringify(response.body));
  const e = response.body;
  assert.equal(e.evaluationStatus, 'PROVISIONAL');
  assert.equal(e.finalizedAt, null);
  assert.equal(e.version, published.version + 1);
  assert.deepEqual(Object.keys(e.resultAcceptance).sort(), ['acceptedAt', 'employeeId', 'evaluationVersion', 'score', 'scoreDigest', 'scoreVersion']);
  assert.equal(e.resultAcceptance.employeeId, staff.employeeId);
  assert.equal(e.resultAcceptance.evaluationVersion, published.version);
  assert.equal(e.resultAcceptance.scoreVersion, published.finalScoreVersion);
  assert.equal(e.resultAcceptance.score, published.finalScore);
  assert.match(e.resultAcceptance.scoreDigest, /^[a-f0-9]{64}$/);
  const audit = e.history.at(-1);
  assert.equal(audit.action, 'EVALUATION_ACCEPT-RESULT');
  assert.equal(audit.actorEmployeeId, staff.employeeId);
  assert.equal(audit.reason, 'Tôi đồng ý với kết quả KPI đã công bố.');
  assert.deepEqual(audit.evidenceRefs, []);
  assert.equal(audit.payloadHash, digest({ ...request, evaluationId: e.id, evaluationVersion: published.version, reason: audit.reason }));
  assert.deepEqual(e.history.slice(0, -1), published.history);
  verifyHistory(e);
  assert.deepEqual(await E.mutatePerformanceEvaluation(staff, e.id, 'accept-result', request), e);
  await assert.rejects(mutation(staff, e, 'accept-result', {}), blocked('INVALID_STATE'));
  await assert.rejects(mutation(hr, e, 'finalize'), error => error.status === 403);
  const final = await mutation(sm, e, 'finalize');
  assert.equal(final.evaluationStatus, 'FINAL');
  assert.equal(final.finalScore, published.finalScore);
  assert.equal(final.history.at(-1).action, 'EVALUATION_FINALIZE');
  verifyHistory(final);
});

test('command-only route rejects manager consent, forged identity/score, reused UUID and stale evaluation versions', async () => {
  const e = await publish();
  assert.equal((await post('sm', e, cmd(e.version))).status, 403);
  assert.equal((await post('hr', e, cmd(e.version))).status, 403);
  for (const extra of [{ employeeId: staff.employeeId }, { scoreVersion: e.finalScoreVersion }, { score: 100 }, { reason: 'Đồng ý thay nhân viên.' }, { evidenceRefs: ev }]) {
    assert.equal((await post('staff', e, cmd(e.version, extra))).status, 400);
  }
  await assert.rejects(E.mutatePerformanceEvaluation(staff, e.id, 'accept-result', cmd(e.version - 1)), blocked('VERSION_CONFLICT'));
  const request = cmd(e.version);
  const accepted = await E.mutatePerformanceEvaluation(staff, e.id, 'accept-result', request);
  await assert.rejects(E.mutatePerformanceEvaluation(staff, e.id, 'accept-result', { ...request, expectedVersion: accepted.version }), blocked('VERSION_CONFLICT'));
  await assert.rejects(E.mutatePerformanceEvaluation(sm, e.id, 'accept-result', request), error => error.status === 403);
  assert.equal((await E.getPerformanceEvaluation(staff, e.id)).version, accepted.version);
});

test('every re-score invalidates consent, requires republication and starts a fresh reconsideration window', async () => {
  let e = await publish();
  const originalDeadline = e.reconsiderationDeadlineAt;
  e = await mutation(staff, e, 'accept-result', {});
  e = await mutation(sm, e, 'manager-score', { ...reason, criteriaScores: manualScores('STAFF', 95) });
  assert.equal(e.evaluationStatus, 'MANAGER_REVIEW');
  assert.equal(e.resultAcceptance, null);
  await assert.rejects(mutation(staff, e, 'accept-result', {}), blocked('INVALID_STATE'));
  const newPublished = await mutation(sm, e, 'finalize');
  assert.equal(newPublished.evaluationStatus, 'PROVISIONAL');
  assert.equal(newPublished.finalScoreVersion, 2);
  assert.equal(newPublished.resultAcceptance, null);
  assert.ok(newPublished.reconsiderationDeadlineAt > originalDeadline);
  await assert.rejects(mutation(sm, newPublished, 'finalize'), blocked('PROVISIONAL_ONLY'));
  e = await mutation(staff, newPublished, 'accept-result', {});
  assert.equal(e.resultAcceptance.scoreVersion, 2);
  assert.equal(e.resultAcceptance.score, 95);
  e = await mutation(sm, e, 'manager-score', { ...reason, criteriaScores: manualScores('STAFF', 95) });
  assert.equal(e.resultAcceptance, null, 'Even an equal-total re-score requires consent to the new publication.');
});

test('employee can still reconsider after consenting; disputes clear consent and block finalization', async () => {
  let e = await publish();
  const originalDeadline = e.reconsiderationDeadlineAt;
  e = await mutation(staff, e, 'accept-result', {});
  e = await mutation(staff, e, 'reconsideration', dispute);
  assert.equal(e.reconsiderationDeadlineAt, originalDeadline);
  assert.equal(e.evaluationStatus, 'PENDING_DISPUTE');
  assert.equal(e.resultAcceptance, null);
  await assert.rejects(mutation(sm, e, 'finalize'), blocked('PROVISIONAL_ONLY'));
  await assert.rejects(mutation(staff, e, 'accept-result', {}), blocked('INVALID_STATE'));
  e = await mutation(sm, e, 'reconsideration-response', { ...reason, decision: 'UPHELD' });
  assert.equal(e.resultAcceptance, null);
  e = await mutation(staff, e, 'appeal', dispute);
  assert.equal(e.resultAcceptance, null);
  await assert.rejects(mutation(sm, e, 'finalize'), blocked('PROVISIONAL_ONLY'));
  e = await mutation(am, e, 'appeal-decision', { ...reason, decision: 'UPHELD' });
  assert.equal(e.evaluationStatus, 'PROVISIONAL');
  assert.equal(e.resultAcceptance, null);
  e = await mutation(staff, e, 'accept-result', {});
  await assert.rejects(mutation(sm, e, 'finalize'), error => error.code === 'PERFORMANCE_KPI_PROVISIONAL_ONLY' && /khiếu nại/.test(error.message));
  e = await mutation(staff, e, 'appeal', dispute);
  assert.equal(e.resultAcceptance, null);
  assert.equal(e.appeal.escalationLevel, 2);
});

test('resolved dispute consent applies only to its published score, including legacy accept and withdraw paths', async () => {
  async function closeDispute(e, decision) {
    e = await mutation(staff, e, 'reconsideration', dispute);
    if (decision === 'APPEAL_WITHDRAWN') {
      e = await mutation(sm, e, 'reconsideration-response', { ...reason, decision: 'UPHELD' });
      e = await mutation(staff, e, 'appeal', dispute);
      return mutation(staff, e, 'appeal-decision', { ...reason, decision: 'WITHDRAWN' });
    }
    return mutation(staff, e, 'reconsideration-response', { ...reason, decision });
  }
  for (const decision of ['ACCEPTED', 'WITHDRAWN', 'APPEAL_WITHDRAWN']) {
    // Retain the established path for accepting/withdrawing an unchanged result.
    await EvaluationModel.deleteMany({});
    let e = await publish();
    e = await closeDispute(e, decision);
    assert.equal(e.resultAcceptance, null);
    assert.equal((await mutation(sm, e, 'finalize')).evaluationStatus, 'FINAL');

    // A later publication must not inherit that old consent, even at equal total.
    await EvaluationModel.deleteMany({});
    e = await publish();
    e = await closeDispute(e, decision);
    const acceptedVersion = e.finalScoreVersion;
    e = await mutation(sm, e, 'manager-score', { ...reason, criteriaScores: manualScores('STAFF', decision === 'ACCEPTED' ? 95 : 80) });
    e = await mutation(sm, e, 'finalize');
    assert.equal(e.reconsideration.status, decision === 'APPEAL_WITHDRAWN' ? 'ACCEPTED' : decision);
    assert.equal(e.finalScoreVersion, acceptedVersion + 1);
    assert.equal(e.resultAcceptance, null);
    await assert.rejects(mutation(sm, e, 'finalize'), blocked('PROVISIONAL_ONLY'));
    e = await mutation(staff, e, 'accept-result', {});
    assert.equal((await mutation(sm, e, 'finalize')).evaluationStatus, 'FINAL');
  }
});

test('zero is valid consent; null and insufficient scores cannot be accepted or finalized early', async () => {
  let zero = await publish(0);
  assert.equal(zero.finalScore, 0);
  assert.equal(zero.dataStatus, 'SUFFICIENT');
  zero = await mutation(staff, zero, 'accept-result', {});
  assert.equal(zero.resultAcceptance.score, 0);
  zero = await mutation(sm, zero, 'finalize');
  assert.equal(zero.evaluationStatus, 'FINAL');
  zero = await mutation(hr, zero, 'correct', { ...reason, criteriaScores: manualScores('STAFF', 20) });
  assert.equal(zero.evaluationStatus, 'CORRECTED');
  assert.equal(zero.resultAcceptance, null);
  const insufficient = await publish(80, 'SM', sm, am);
  assert.equal(insufficient.finalScore, null);
  assert.equal(insufficient.dataStatus, 'INSUFFICIENT_DATA');
  await assert.rejects(mutation(sm, insufficient, 'accept-result', {}), blocked('DATA_INSUFFICIENT'));
  await assert.rejects(mutation(am, insufficient, 'finalize'), blocked('PROVISIONAL_ONLY'));
});

test('same-total task source drift blocks consent and blocks early finalize after consent', async () => {
  let task = await T.createTask(sm, cmd(0, { templateId: f.template.id, storeId: String(f.stores[0]._id), title: 'Nhiệm vụ kiểm chứng đồng ý KPI', description: 'Nhiệm vụ giả lập có lịch sử và bằng chứng.', dueAt: '2026-11-20T08:00:00.000Z', taskWeightPercent: 30, isDemo: true }));
  task = await T.mutateTask(sm, task.id, 'assign', cmd(task.version, { assigneeEmployeeId: staff.employeeId, reason: reason.reason }));
  task = await T.mutateTask(staff, task.id, 'accept', cmd(task.version));
  const taskScore = t => ({ ...reason, segmentId: t.responsibilitySegments[0].segmentId, criteriaScores: t.templateSnapshot.qualityCriteria.map(q => ({ code: q.code, score: 0, comment: 'Chưa có phần việc đã xác minh.', evidenceRefs: [] })), workCompletedPercent: 0, outcome: 'CONFIRM', employeeFault: true, lateReason: null });
  task = await T.mutateTask(sm, task.id, 'evaluate', cmd(task.version, taskScore(task)));
  let e = await publish();
  task = await T.mutateTask(sm, task.id, 'evaluate', cmd(task.version, { ...taskScore(task), reason: 'Bổ sung đối chiếu nhưng giữ tổng điểm.' }));
  await assert.rejects(mutation(staff, e, 'accept-result', {}), blocked('PROVISIONAL_ONLY'));
  e = await mutation(sm, e, 'manager-score', { ...reason, criteriaScores: manualScores() });
  e = await mutation(sm, e, 'finalize');
  e = await mutation(staff, e, 'accept-result', {});
  task = await T.mutateTask(sm, task.id, 'evaluate', cmd(task.version, { ...taskScore(task), reason: 'Đối chiếu nguồn sau khi nhân viên đồng ý.' }));
  await assert.rejects(mutation(sm, e, 'finalize'), blocked('PROVISIONAL_ONLY'));
  assert.equal((await E.getPerformanceEvaluation(staff, e.id)).evaluationStatus, 'PROVISIONAL');
});

test('fresh manager relationship and grants are checked again after employee consent', async () => {
  let e = await publish();
  e = await mutation(staff, e, 'accept-result', {});
  const relations = mongoose.connection.collection('management_relations');
  const filter = { managerEmployeeId: new mongoose.Types.ObjectId(sm.employeeId), employeeId: new mongoose.Types.ObjectId(staff.employeeId) };
  await relations.updateOne(filter, { $set: { revokedAt: new Date() } });
  try { await assert.rejects(mutation(sm, e, 'finalize'), error => error.status === 403); }
  finally { await relations.updateOne(filter, { $set: { revokedAt: null } }); }
  const managerId = f.actors.sm.user._id;
  await UserModel.updateOne({ _id: managerId }, { $pull: { 'authorization.grants.1.capabilities': 'performance_kpi.finalize' } });
  try { await assert.rejects(mutation(sm, e, 'finalize'), error => error.status === 403); }
  finally { await UserModel.updateOne({ _id: managerId }, { $addToSet: { 'authorization.grants.1.capabilities': 'performance_kpi.finalize' } }); }
  assert.equal((await mutation(sm, e, 'finalize')).evaluationStatus, 'FINAL');
});

test('pre-acceptance snapshots without the optional field retain their exact audit commitments', async () => {
  const published = await publish();
  // Build an old-format source fixture before recording its immutable bytes.
  const legacy = structuredClone(published);
  delete legacy.resultAcceptance;
  let previousHash = '0'.repeat(64);
  legacy.history = legacy.history.map(({ hash: _hash, ...entry }) => {
    if (entry.before) delete entry.before.resultAcceptance;
    delete entry.after.resultAcceptance;
    entry.previousHash = previousHash;
    const hash = digest(entry);
    previousHash = hash;
    return { ...entry, hash };
  });
  await EvaluationModel.collection.updateOne({ _id: new mongoose.Types.ObjectId(legacy.id) }, { $set: { performanceSnapshot: legacy } });
  const sourceBytes = JSON.stringify(legacy);
  const parsed = C.PerformanceEvaluationSchema.parse(legacy);
  assert.equal('resultAcceptance' in parsed, false);
  assert.equal(JSON.stringify(parsed), sourceBytes);
  verifyHistory(parsed);
  const loaded = await E.getPerformanceEvaluation(staff, legacy.id);
  assert.equal(JSON.stringify(loaded), sourceBytes);
  const accepted = await mutation(staff, loaded, 'accept-result', {});
  assert.deepEqual(accepted.history.slice(0, -1), legacy.history);
  assert.equal(accepted.history.at(-1).previousHash, legacy.history.at(-1).hash);
  assert.equal('resultAcceptance' in accepted.history.at(-1).before, false);
  assert.ok(accepted.history.at(-1).after.resultAcceptance);
  verifyHistory(accepted);
});
