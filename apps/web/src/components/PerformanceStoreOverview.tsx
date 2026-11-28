import type { PerformanceEvaluation, PerformanceEvaluationOverview } from '@hr-blockbot/contracts';
import { performanceNumber } from './TaskDetailView';

export type PerformanceStoreFilter = 'ALL' | 'PENDING' | 'DISPUTED';
export const disputedEvaluation = (evaluation: Pick<PerformanceEvaluation, 'evaluationStatus'> & { appeal?: { status: string } | null; appealStatus?: string | null }) => evaluation.evaluationStatus === 'PENDING_DISPUTE'
  || ['REQUESTED', 'IN_REVIEW', 'RETURNED'].includes(evaluation.appealStatus ?? evaluation.appeal?.status ?? '');

export function PerformanceStoreOverview({ stores, evaluations, filter, onFilter, onSelect }: {
  stores: { id: string; name: string }[];
  evaluations: PerformanceEvaluationOverview[];
  filter: PerformanceStoreFilter;
  onFilter: (filter: PerformanceStoreFilter) => void;
  onSelect: (id: string) => void;
}) {
  const disputed = evaluations.filter(disputedEvaluation).length;
  const pending = evaluations.filter(evaluation => !['FINAL', 'CORRECTED'].includes(evaluation.evaluationStatus)).length;
  const visible = stores.map(store => {
    const rows = evaluations.filter(evaluation => evaluation.storeId === store.id);
    const final = rows.filter(evaluation => ['FINAL', 'CORRECTED'].includes(evaluation.evaluationStatus) && evaluation.finalScore !== null);
    const disputes = rows.filter(disputedEvaluation).length;
    return { ...store, rows, final, disputes, pending: rows.length - final.length,
      average: final.length ? final.reduce((sum, evaluation) => sum + evaluation.finalScore!, 0) / final.length : null };
  }).filter(store => filter === 'ALL' || (filter === 'DISPUTED' ? store.disputes > 0 : store.pending > 0));

  return <section className="pf-store-overview" aria-label="Đánh giá theo cửa hàng">
    <div className="pf-card-title"><h3>Cửa hàng trong kỳ đánh giá</h3><span>{stores.length} cửa hàng trong phạm vi</span></div>
    <div className="pf-actions pf-store-filters" aria-label="Lọc hồ sơ đánh giá">
      <button type="button" aria-pressed={filter === 'ALL'} onClick={() => onFilter('ALL')}>Tất cả cửa hàng</button>
      <button type="button" aria-pressed={filter === 'PENDING'} onClick={() => onFilter('PENDING')}>Cần hoàn tất đánh giá ({pending})</button>
      <button type="button" aria-pressed={filter === 'DISPUTED'} onClick={() => onFilter('DISPUTED')}>Kiến nghị / khiếu nại ({disputed})</button>
    </div>
    <div className="pf-store-grid">
      {visible.map(store => <article className="pf-card pf-store-card" key={store.id} aria-label={'KPI cửa hàng ' + store.name}>
        <h4>{store.name}</h4>
        <dl><div><dt>Hồ sơ nhân viên</dt><dd>{store.rows.length}</dd></div><div><dt>Điểm chính thức</dt><dd>{store.final.length}</dd></div>
          <div><dt>Cần xử lý</dt><dd>{store.pending}</dd></div><div><dt>Kiến nghị / khiếu nại</dt><dd>{store.disputes}</dd></div></dl>
        <p>Điểm trung bình đã chốt · {performanceNumber(store.average)}</p>
        <button type="button" onClick={() => onSelect(store.id)}>Xem nhân viên</button>
      </article>)}
    </div>
    {!visible.length && <p className="pf-card">Chưa có cửa hàng phù hợp với bộ lọc này.</p>}
  </section>;
}
