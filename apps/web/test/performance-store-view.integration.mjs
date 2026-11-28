import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { chromium } from './helpers/browser-deps.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const requireApi = createRequire(root + '/apps/api/package.json');
const mongoose = requireApi('mongoose');
const mongo = await requireApi('mongodb-memory-server').MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.TEST_MONGODB_URI = mongo.getUri('test_performance_store_browser');
process.env.PERFORMANCE_KPI_ENABLED = 'true';
process.env.JWT_SECRET = 'owned-performance-store-browser-key-minimum32';
process.env.F4_MODE = 'OFF';
delete process.env.ATLAS_URI;
delete process.env.MONGODB_DB_NAME;
delete process.env.AI_SERVICE_URL;
delete process.env.AI_SERVICE_API_KEY;
await import('../../api/test/require-isolated-db.mjs');
const { connectDB, disconnectDB } = await import('../../api/dist/db.js');
const { createApp } = await import('../../api/dist/app.js');
const { performanceFixture, cmd, ev, manualScores } = await import('../../api/test/helpers/performance-kpi-fixture.mjs');
const E = await import('../../api/dist/services/performance-kpi-evaluation.service.js');
let web, api, browser;
const contexts = [], errors = [], reads = [];
const settle = async page => {
  await page.locator('.pf-view').waitFor();
  await page.locator('.pf-view').getByRole('status').filter({ hasText: /Đang tải (dữ liệu đánh giá|công việc)/ }).waitFor({ state: 'hidden' });
};
const refresh = async page => {
  await page.getByRole('button', { name: 'Tải lại', exact: true }).click();
  await settle(page);
};
const reason = async page => {
  await page.getByLabel('Lý do và căn cứ', { exact: true }).fill('Đề nghị đối chiếu lại bằng chứng đã lưu trong kỳ.');
  await page.getByLabel('Bằng chứng (mỗi dòng một nội dung hoặc liên kết)', { exact: true }).fill(ev[0]);
};
const confirm = async page => {
  await page.locator('.pf-dialog[open]').getByRole('button', { name: 'Xác nhận và lưu', exact: true }).click();
  await page.locator('.pf-dialog[open]').waitFor({ state: 'hidden' });
  await settle(page);
};
try {
  await connectDB();
  const f = await performanceFixture();
  // The HR fixture is explicitly scoped to both synthetic stores. Store B has
  // no direct evaluator, so opening it must fail without fabricating an edge.
  await mongoose.connection.collection('users').updateOne({ _id: f.actors.hr.user._id }, {
    $addToSet: { 'authorization.grants.1.scope.storeIds': String(f.stores[1]._id) },
  });
  const principals = {};
  for (const profile of ['hr', 'sm', 'staff', 'staffB']) principals[profile] = await f.principal(profile);
  const dist = path.join(root, 'apps/web/dist');
  web = http.createServer((request, response) => {
    const name = new URL(request.url, 'http://127.0.0.1').pathname;
    const file = path.resolve(dist, '.' + (name === '/' ? '/index.html' : name));
    if (!file.startsWith(dist + path.sep) || !fs.existsSync(file)) return response.writeHead(404).end();
    response.setHeader('Content-Type', { '.html': 'text/html', '.js': 'application/javascript', '.css': 'text/css', '.svg': 'image/svg+xml' }[path.extname(file)] ?? 'application/octet-stream');
    fs.createReadStream(file).pipe(response);
  });
  await new Promise(resolve => web.listen(0, '127.0.0.1', resolve));
  const origin = 'http://127.0.0.1:' + web.address().port;
  process.env.FRONTEND_URL = origin;
  api = http.createServer(createApp());
  await new Promise(resolve => api.listen(0, '127.0.0.1', resolve));
  const apiOrigin = 'http://127.0.0.1:' + api.address().port;
  browser = await chromium.launch({ headless: true });
  const pages = {};
  for (const profile of ['hr', 'sm', 'staff', 'staffB']) {
    const context = await browser.newContext({ viewport: { width: 1440, height: 1000 } });
    contexts.push(context);
    await context.route('**/*', async route => {
      const url = new URL(route.request().url());
      if (url.pathname.startsWith('/api/')) return route.fulfill({ response: await route.fetch({ url: apiOrigin + url.pathname + url.search }) });
      return url.origin === origin ? route.continue() : route.fulfill({ status: 200, body: '' });
    });
    const page = await context.newPage();
    page.on('request', request => {
      const url = new URL(request.url());
      if (request.method() === 'GET' && url.pathname.startsWith('/api/performance-kpi/')) {
        reads.push({ profile, path: url.pathname, period: url.searchParams.get('period'), storeId: url.searchParams.get('storeId') });
      }
    });
    pages[profile] = page;
    page.setDefaultTimeout(15000);
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(origin, { waitUntil: 'networkidle' });
    await page.getByRole('button', { name: 'Get Started', exact: true }).click();
    await page.locator('#login-username').fill('v1-' + profile.toLowerCase());
    await page.locator('#login-password').fill(f.password);
    await page.getByRole('button', { name: 'Đăng nhập', exact: true }).click();
    await page.locator('.crm-sidebar').waitFor();
    await page.locator('[data-section="performanceKpi"]').click();
    await page.getByLabel('Kỳ đánh giá', { exact: true }).fill('2026-11');
    await settle(page);
  }
  const { hr, sm, staff, staffB } = pages;
  const evaluations = mongoose.connection.collection('evaluations');
  const storeA = () => hr.getByRole('article', { name: 'KPI cửa hàng AUTHZ V1 store A', exact: true });
  await storeA().waitFor();
  assert.equal(await hr.getByRole('article', { name: /^Đánh giá / }).count(), 0, 'Managers start at store overview');
  assert.ok(reads.some(read => read.profile === 'hr' && read.path.endsWith('/overview')), 'HR uses the bounded overview');
  assert.equal(reads.some(read => ['hr', 'sm'].includes(read.profile) && read.path.endsWith('/dashboard') && !read.storeId), false, 'Managers never load all-store audit snapshots to draw the initial overview');
  assert.equal(await hr.getByRole('region', { name: 'Hồ sơ cần HR xác minh', exact: true }).count(), 0, 'Old migration tools are closed by default');
  await hr.getByRole('button', { name: 'Mở kỳ cho cửa hàng', exact: true }).click();
  let dialog = hr.getByRole('dialog', { name: 'Mở kỳ cho cửa hàng · 11/2026', exact: true });
  await dialog.getByLabel('Tất cả cửa hàng (2)', { exact: true }).waitFor();
  assert.equal(await dialog.locator('input[type=checkbox]:checked').count(), 3, 'All authorized stores selected by default');
  assert.equal(await dialog.locator('select').count(), 0, 'Opening does not ask HR to choose people or one role policy');
  assert.equal(await evaluations.countDocuments({ period: '2026-11', frameworkVersion: { $gte: 2 } }), 0, 'Opening the dialog does not write');
  await dialog.getByLabel('Lý do mở kỳ', { exact: true }).fill('Mở kỳ từ cửa hàng trong kiểm thử riêng.');
  await dialog.getByRole('button', { name: 'Xác nhận mở kỳ cho cửa hàng', exact: true }).click();
  await dialog.getByText(/Đã mở 3\/4 hồ sơ/).waitFor();
  await dialog.getByText('1 hồ sơ chưa mở được', { exact: true }).waitFor();
  assert.match(await dialog.innerText(), /quản lý|người chấm|evaluator|REPORTING_RELATION/);
  assert.equal(await evaluations.countDocuments({ period: '2026-11', frameworkVersion: { $gte: 2 } }), 3);
  await dialog.getByRole('button', { name: 'Xác nhận mở kỳ cho cửa hàng', exact: true }).click();
  await dialog.getByText(/Đã mở 0\/1 hồ sơ/).waitFor();
  assert.equal(await evaluations.countDocuments({ period: '2026-11', frameworkVersion: { $gte: 2 } }), 3, 'Resume never duplicates the successfully opened records');
  await dialog.getByRole('button', { name: 'Đóng', exact: true }).click();
  await settle(hr);
  await storeA().getByRole('button', { name: 'Xem nhân viên', exact: true }).click();
  await hr.getByRole('article', { name: 'Đánh giá Isolated V1 staff', exact: true }).waitFor();
  assert.equal(await hr.getByRole('article', { name: /^Đánh giá / }).count(), 3);
  assert.ok(reads.some(read => read.profile === 'hr' && read.path.endsWith('/dashboard') && read.storeId === String(f.stores[0]._id)), 'Full evidence loads only for the selected store');
  await refresh(sm);
  await sm.getByRole('article', { name: 'KPI cửa hàng AUTHZ V1 store A', exact: true }).getByRole('button', { name: 'Xem nhân viên', exact: true }).click();
  const staffCard = () => sm.getByRole('article', { name: 'Đánh giá Isolated V1 staff', exact: true });
  await staffCard().getByRole('button', { name: 'Chấm điểm theo tiêu chí', exact: true }).waitFor();
  assert.equal(await sm.getByRole('article', { name: 'Đánh giá Isolated V1 sm', exact: true }).getByRole('button', { name: 'Chấm điểm theo tiêu chí', exact: true }).count(), 0, 'Self approval stays blocked');
  await refresh(staff);
  assert.equal(await staff.getByRole('region', { name: 'Đánh giá theo cửa hàng', exact: true }).count(), 0, 'Staff sees their own evaluation directly');
  await staff.getByRole('button', { name: 'Tự nhận xét', exact: true }).waitFor();
  await refresh(staffB);
  assert.equal(await staffB.getByRole('article', { name: /^Đánh giá / }).count(), 0, 'Cross-store staff has no access to A');
  let evaluation = (await E.listPerformanceEvaluations(principals.sm, '2026-11')).find(row => row.employeeId === principals.staff.employeeId);
  evaluation = await E.mutatePerformanceEvaluation(principals.sm, evaluation.id, 'manager-score', cmd(evaluation.version, { criteriaScores: manualScores('STAFF', 80), reason: 'Đối chiếu bằng chứng trong kiểm thử riêng.', evidenceRefs: ev }));
  evaluation = await E.mutatePerformanceEvaluation(principals.sm, evaluation.id, 'finalize', cmd(evaluation.version, { reason: 'Công bố điểm tạm có thời hạn kiến nghị.', evidenceRefs: ev }));
  await refresh(staff);
  await staff.getByRole('button', { name: 'Kiến nghị xem xét lại', exact: true }).click();
  await reason(staff);
  await confirm(staff);
  assert.equal(await staff.getByRole('button', { name: 'Khiếu nại độc lập', exact: true }).count(), 0, 'Appeal stays hidden until evaluator responds or deadline passes');
  await refresh(sm);
  await staffCard().getByRole('button', { name: 'Phản hồi kiến nghị', exact: true }).click();
  await reason(sm);
  await confirm(sm);
  await refresh(staff);
  await staff.getByRole('button', { name: 'Khiếu nại độc lập', exact: true }).click();
  await reason(staff);
  await confirm(staff);
  await hr.getByRole('button', { name: '← Danh sách cửa hàng', exact: true }).click();
  await refresh(hr);
  await hr.getByRole('button', { name: 'Kiến nghị / khiếu nại (1)', exact: true }).click();
  assert.equal(await hr.locator('.pf-store-card').count(), 1, 'Dispute filter retains only the affected store');
  await storeA().getByRole('button', { name: 'Xem nhân viên', exact: true }).click();
  await hr.getByRole('article', { name: 'Đánh giá Isolated V1 staff', exact: true }).waitFor();
  assert.equal(await hr.getByRole('article', { name: /^Đánh giá / }).count(), 1, 'Drill-down retains the dispute filter');
  await hr.getByRole('article', { name: 'Đánh giá Isolated V1 staff', exact: true }).getByRole('button', { name: 'Xử lý khiếu nại', exact: true }).click();
  await hr.getByRole('dialog').getByText('Xử lý khiếu nại', { exact: true }).waitFor();
  await hr.getByRole('dialog').getByLabel('Phản hồi', { exact: true }).selectOption('RETURNED');
  await reason(hr);
  await confirm(hr);
  const returned = (await E.listPerformanceEvaluations(principals.hr, '2026-11')).find(row => row.id === evaluation.id);
  assert.equal(returned.evaluationStatus, 'MANAGER_REVIEW');
  assert.equal(returned.appeal.status, 'RETURNED');
  await hr.getByRole('article', { name: 'Đánh giá Isolated V1 staff', exact: true }).getByRole('button', { name: 'Xử lý khiếu nại', exact: true }).waitFor();
  assert.equal(await hr.getByRole('article', { name: /^Đánh giá / }).count(), 1, 'Returned appeal stays in the employee dispute filter while the manager reviews it');
  const output = path.join(root, 'test-results/performance-store-view');
  fs.mkdirSync(output, { recursive: true });
  await hr.getByRole('button', { name: '← Danh sách cửa hàng', exact: true }).click();
  await hr.getByRole('button', { name: 'Kiến nghị / khiếu nại (1)', exact: true }).waitFor();
  assert.equal(await hr.locator('.pf-store-card').count(), 1, 'Returned appeal remains counted and visible in the affected store');
  await hr.screenshot({ path: path.join(output, 'hr-store-overview.png'), fullPage: true });
  await sm.screenshot({ path: path.join(output, 'sm-employee-detail.png'), fullPage: true });
  assert.deepEqual(errors, []);
  console.log('PASS: store-first overview, default all stores, read-only preview, policy-based opening, partial failure/resume without duplicates, scoped drill-down, staff self view, anti self-approval, and independent appeal reachability.');
} finally {
  await Promise.all(contexts.map(context => context.close()));
  await browser?.close();
  await Promise.all([web, api].filter(Boolean).map(server => new Promise(resolve => server.close(resolve))));
  await disconnectDB();
  await mongo.stop();
}
