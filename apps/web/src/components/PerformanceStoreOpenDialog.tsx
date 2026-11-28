import { useEffect, useRef, useState } from 'react';
import type { PerformanceEvaluation, PerformancePolicy } from '@hr-blockbot/contracts';
import { fetchDepartmentKpi, newClientMessageId } from '../services/api';
import * as api from '../services/performance-kpi-api';

type Store = { id: string; name: string };
type Employee = api.PerformanceCatalog['employees'][number];
type Failure = { employeeId: string; name: string; storeName: string; message: string };
const roleNames = { STAFF: 'Nhân viên', PTCH: 'Phụ trách cửa hàng', SM: 'Cửa hàng trưởng' };

export function PerformanceStoreOpenDialog({ period, stores, evaluations, canReadLegacy, onOpened, onClose }: {
  period: string;
  stores: Store[];
  evaluations: Pick<PerformanceEvaluation, 'employeeId'>[];
  canReadLegacy: boolean;
  onOpened: () => void;
  onClose: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  const requestIds = useRef(new Map<string, string>());
  const [catalog, setCatalog] = useState<api.PerformanceCatalog>({ employees: [], stores: [] });
  const [policies, setPolicies] = useState<PerformancePolicy[]>([]);
  const [legacyIds, setLegacyIds] = useState(new Set<string>());
  const [openedIds, setOpenedIds] = useState(new Set(evaluations.map(e => e.employeeId)));
  const [selected, setSelected] = useState(stores.map(store => store.id));
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [reason, setReason] = useState('');
  const [progress, setProgress] = useState('');
  const [failures, setFailures] = useState<Failure[]>([]);

  useEffect(() => {
    dialog.current?.showModal();
    let active = true;
    void Promise.all([
      api.performanceCatalog(), api.performancePolicies(period),
      canReadLegacy ? fetchDepartmentKpi(period) : Promise.resolve({ items: [] }),
    ]).then(([people, policyList, legacy]) => {
      if (!active) return;
      setCatalog(people); setPolicies(policyList.items);
      setLegacyIds(new Set(legacy.items.map(item => item.employeeId)));
    }).catch(error => { if (active) setError(error instanceof Error ? error.message : 'Chưa tải được danh sách cửa hàng.'); })
      .finally(() => { if (active) setLoading(false); });
    return () => { active = false; };
  }, [period, canReadLegacy]);

  const policyFor = (employee: Employee, available = policies) => available.find(policy =>
    policy.period === period && policy.role === employee.role && policy.status !== 'CLOSED');
  const missingReason = (employee: Employee) => legacyIds.has(employee.id)
    ? 'Đã có hồ sơ theo mẫu cũ; HR cần kiểm tra hồ sơ và lịch sử trước khi chuyển.'
    : !policyFor(employee) ? 'Chưa có chính sách còn mở cho ' + roleNames[employee.role] + '.' : '';
  const selectedEmployees = catalog.employees.filter(employee => selected.includes(employee.storeId));
  const pending = selectedEmployees.filter(employee => !openedIds.has(employee.id) && !missingReason(employee));
  const blocked = selectedEmployees.filter(employee => !openedIds.has(employee.id) && !!missingReason(employee));

  function command(policy: PerformancePolicy, employees: Employee[]) {
    const ids = employees.map(employee => employee.id).sort();
    const key = JSON.stringify({ period, policyId: policy.id, version: policy.version, ids, reason: reason.trim() });
    if (!requestIds.current.has(key)) requestIds.current.set(key, newClientMessageId());
    return { expectedVersion: policy.version, clientRequestId: requestIds.current.get(key)!,
      policyId: policy.id, employeeIds: ids, reason: reason.trim() };
  }

  async function save() {
    if (busy || loading || !pending.length || reason.trim().length < 5) return;
    setBusy(true); setError(''); setFailures([]);
    const known = new Set(openedIds);
    const failed: Failure[] = [];
    let completed = 0;
    try {
      // Re-read eligibility before writing. The API checks current scope and the
      // approved direct manager for every employee in each selected store.
      const current = await api.performanceCatalog();
      const candidates = pending.map(employee => current.employees.find(row =>
        row.id === employee.id && row.storeId === employee.storeId && row.role === employee.role));
      for (let i = 0; i < candidates.length; i++) {
        if (!candidates[i]) failed.push({ employeeId: pending[i].id, name: pending[i].name,
          storeName: pending[i].storeName, message: 'Hồ sơ hoặc phạm vi đã thay đổi; tải lại để kiểm tra.' });
      }
      const eligible = candidates.filter((employee): employee is Employee => !!employee);
      const groups = new Map<string, Employee[]>();
      for (const employee of eligible) {
        const key = employee.storeId + ':' + employee.role;
        groups.set(key, [...(groups.get(key) ?? []), employee]);
      }
      const openGroup = async (employees: Employee[]) => {
        const freshPolicies = await api.performancePolicies(period);
        const policy = policyFor(employees[0], freshPolicies.items);
        if (!policy) throw new Error('Chính sách của vai trò này chưa có hoặc đã đóng.');
        await api.performancePost('/performance-kpi/periods/' + period + '/open', command(policy, employees));
        employees.forEach(employee => known.add(employee.id));
      };
      for (const employees of groups.values()) {
        for (let offset = 0; offset < employees.length; offset += 20) {
          const batch = employees.slice(offset, offset + 20).filter(employee => !known.has(employee.id));
          if (!batch.length) continue;
          setProgress('Đang mở kỳ · ' + batch[0].storeName + ' · ' + completed + '/' + eligible.length + ' hồ sơ');
          try {
            await openGroup(batch);
          } catch {
            // An interrupted batch may have persisted some employee records.
            // Recover from the current dashboard and retry only missing IDs.
            const fresh = await api.performanceOverview(period);
            fresh.evaluations.forEach(evaluation => known.add(evaluation.employeeId));
            for (const employee of batch.filter(employee => !known.has(employee.id))) {
              try { await openGroup([employee]); }
              catch (error) { failed.push({ employeeId: employee.id, name: employee.name,
                storeName: employee.storeName, message: error instanceof Error ? error.message : 'Chưa mở được hồ sơ.' }); }
            }
          }
          completed += batch.length;
          setOpenedIds(new Set(known)); setFailures([...failed]);
        }
      }
      const opened = pending.filter(employee => known.has(employee.id)).length;
      setProgress('Đã mở ' + opened + '/' + pending.length + ' hồ sơ cần mở trong ' + selected.length + ' cửa hàng được chọn.');
      setFailures(failed); onOpened();
    } catch (error) {
      setError(error instanceof Error ? error.message : 'Chưa hoàn tất mở kỳ. Tải lại để đối chiếu các hồ sơ đã lưu.');
      onOpened();
    } finally { setOpenedIds(new Set(known)); setBusy(false); }
  }

  return <dialog ref={dialog} className="pf-dialog pf-store-open-dialog" aria-labelledby="pf-store-open-title"
    onCancel={event => { if (busy) event.preventDefault(); else onClose(); }}>
    <form onSubmit={event => { event.preventDefault(); void save(); }}>
      <div className="pf-card-title"><h2 id="pf-store-open-title">Mở kỳ cho cửa hàng · {period.slice(5)}/{period.slice(0, 4)}</h2>
        <button type="button" disabled={busy} onClick={onClose}>Đóng</button></div>
      {loading && <p role="status">Đang kiểm tra chính sách và nhân sự trong phạm vi…</p>}
      {error && <p role="alert" className="pf-alert pf-error">{error}</p>}
      {!loading && !error && <>
        <div className="pf-store-selection-actions">
          <label><input type="checkbox" disabled={busy} checked={!!stores.length && selected.length === stores.length}
            onChange={event => setSelected(event.target.checked ? stores.map(store => store.id) : [])} />Tất cả cửa hàng ({stores.length})</label>
          <span>{selected.length} cửa hàng đã chọn</span>
        </div>
        <fieldset className="pf-store-selection"><legend>Cửa hàng cần mở kỳ</legend>
          {stores.map(store => {
            const employees = catalog.employees.filter(employee => employee.storeId === store.id);
            const ready = employees.filter(employee => !openedIds.has(employee.id) && !missingReason(employee));
            const existing = employees.filter(employee => openedIds.has(employee.id));
            const waiting = employees.filter(employee => !openedIds.has(employee.id) && !!missingReason(employee));
            return <label key={store.id}><input type="checkbox" disabled={busy} checked={selected.includes(store.id)}
              onChange={event => setSelected(ids => event.target.checked ? [...ids, store.id] : ids.filter(id => id !== store.id))} />
              <span><strong>{store.name}</strong><small>{ready.length} cần mở · {existing.length} đã có hồ sơ{waiting.length ? ' · ' + waiting.length + ' cần kiểm tra' : ''}{!employees.length ? ' · Chưa có nhân sự đủ điều kiện trong danh mục' : ''}</small></span></label>;
          })}
        </fieldset>
        <p>{pending.length} hồ sơ cần mở · {selectedEmployees.filter(employee => openedIds.has(employee.id)).length} đã có hồ sơ · {blocked.length} cần kiểm tra.</p>
        <p>Áp dụng chính sách đã công bố cho từng vai trò trong cửa hàng. Hồ sơ đã mở được giữ nguyên.</p>
        {!!blocked.length && <details><summary>Hồ sơ cần kiểm tra trước khi mở ({blocked.length})</summary>
          {blocked.map(employee => <p key={employee.id}>{employee.storeName} · {employee.name} — {missingReason(employee)}</p>)}
        </details>}
        <label>Lý do mở kỳ<textarea required minLength={5} maxLength={2000} disabled={busy} value={reason} onChange={event => setReason(event.target.value)} /></label>
      </>}
      {progress && <p role="status" className="pf-alert">{progress}</p>}
      {!!failures.length && <div role="alert" className="pf-alert pf-error"><strong>{failures.length} hồ sơ chưa mở được</strong>
        {failures.map(failure => <p key={failure.employeeId}>{failure.storeName} · {failure.name} — {failure.message}</p>)}
        <p>Các hồ sơ đã lưu được giữ nguyên. Có thể tiếp tục với phần còn thiếu sau khi kiểm tra nguyên nhân.</p>
      </div>}
      <div className="pf-actions"><button type="button" disabled={busy} onClick={onClose}>Hủy</button>
        <button type="submit" disabled={loading || busy || !!error || !pending.length || reason.trim().length < 5}>{busy ? 'Đang mở kỳ…' : 'Xác nhận mở kỳ cho cửa hàng'}</button></div>
    </form>
  </dialog>;
}
