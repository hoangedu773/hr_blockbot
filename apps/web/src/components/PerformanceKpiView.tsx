import { useEffect,useRef,useState } from 'react';
import { PerformanceDashboardSchema,PerformanceOverviewSchema,PerformancePolicyRulesSchema,type PerformanceEvaluation as Evaluation,type PerformanceFramework as Framework,type PerformancePolicy as Policy,type TaskTemplate,type TaskInstance } from '@hr-blockbot/contracts';
import { useAuthorization } from '../context/useAuthorization';
import { fetchMe,newClientMessageId } from '../services/api';
import * as api from '../services/performance-kpi-api';
import { TaskDetailView,performanceDate as date,performanceNumber as num,performanceLabels as labels } from './TaskDetailView';
import { CandidateAdvice } from './CandidateSuggestions';
import { PerformanceNotifications } from './PerformanceNotifications';
import { PerformanceStoreOverview, disputedEvaluation, type PerformanceStoreFilter } from './PerformanceStoreOverview';
import { PerformanceStoreOpenDialog } from './PerformanceStoreOpenDialog';
import './performance-kpi.css';
const month=()=>{try{const p=JSON.parse(sessionStorage.getItem('performance-kpi-navigation')??'null');if(p&&/^20\d{2}-(0[1-9]|1[0-2])$/.test(p.period))return p.period;}catch{}return new Date(Date.now()+7*3600000).toISOString().slice(0,7);};
const roleName:Record<string,string>={STAFF:'Nhân viên',PTCH:'Phụ trách cửa hàng',SM:'Cửa hàng trưởng'};
const frameworkDefaults=(role:string,period:string)=>({role,frameworkVersion:2,criteria:(role==='SM'?[['revenue','Kết quả doanh thu',40],['management','Quản lý và phân công',25],['operations','Chất lượng vận hành',20],['reporting','Báo cáo và xử lý sự cố',15]]:[['tasks','Nhiệm vụ được giao',30],['service','Chất lượng phục vụ hằng ngày',25],['attendance','Chuyên cần và kỷ luật',20],['safety','Quy trình, vệ sinh và an toàn',15],['teamwork','Phối hợp và trách nhiệm',10]]).map(([code,name,weightPercent])=>({code,name,weightPercent,dataSource:['tasks','revenue'].includes(String(code))?'SYSTEM':'MANUAL',requiresEvidence:true,description:'Chấm theo bằng chứng của phần việc thực tế.'})),taskComponent:{enabled:role!=='SM',weightPercent:role==='SM'?0:30,aggregation:'WEIGHTED_TASK_SCORE'},effectiveFrom:period,effectiveTo:null});
const templateDefaults=(period:string)=>({code:'INVENTORY',name:'Kiểm kê kho cuối ca',steps:[{code:'prepare',name:'Chuẩn bị và kiểm tra phạm vi',progressWeightPercent:20,required:true},{code:'execute',name:'Thực hiện phần việc',progressWeightPercent:50,required:true},{code:'report',name:'Đối chiếu và nộp báo cáo',progressWeightPercent:30,required:true}],qualityCriteria:[['completeness','Mức hoàn thành',25],['accuracy','Độ chính xác',40],['timeliness','Đúng hạn',15],['evidence','Bằng chứng và tuân thủ',20]].map(([code,name,maxScore])=>({code,name,maxScore,mandatory:true,description:'Xác minh bằng chứng và trách nhiệm trước khi chấm.',evidenceRequired:true})),requiredEvidence:[{code:'report',name:'Báo cáo và bằng chứng kết quả',required:true}],effectiveFrom:period,effectiveTo:null});
type WorkTarget = { id: string; period: string };
type Modal={kind:string;e?:Evaluation;t?:TaskInstance;f?:Framework;template?:TaskTemplate};
const toEvidence=(text:string)=>text.split('\n').map(v=>v.trim()).filter(Boolean);
const awaitingScore=(evaluation:Evaluation)=>evaluation.finalScore===null&&!evaluation.criteriaScores.length&&['OPEN','SELF_REVIEW'].includes(evaluation.evaluationStatus);
const acceptedResult=(evaluation:Evaluation)=>!!evaluation.resultAcceptance&&evaluation.resultAcceptance.scoreVersion===evaluation.finalScoreVersion&&evaluation.resultAcceptance.score===evaluation.finalScore;
const canAcceptResult=(evaluation:Evaluation)=>evaluation.evaluationStatus==='PROVISIONAL'&&evaluation.dataStatus==='SUFFICIENT'&&evaluation.finalScore!==null&&!acceptedResult(evaluation)
 &&!['REQUESTED','RESPONDED','ESCALATED'].includes(evaluation.reconsideration?.status??'')&&!['REQUESTED','IN_REVIEW','RETURNED'].includes(evaluation.appeal?.status??'');
const publicationAudit=(evaluation:Evaluation)=>({
 reason:evaluation.evaluationStatus==='MANAGER_REVIEW'?'Công bố điểm tạm theo bản chấm đã lưu.':'Chốt điểm chính thức theo bản chấm đã lưu.',
 evidenceRefs:[`Hồ sơ KPI ${evaluation.id}, bản chấm v${evaluation.version}; sử dụng tiêu chí và bằng chứng đã lưu.`],
});
function canRequestAppeal(e: Evaluation) {
 const reconsideration = e.reconsideration;
 if (!reconsideration) return false;
 const now = Date.now();
 const previousLevel = e.appeal?.escalationLevel === 1 && ['UPHELD','ADJUSTED'].includes(e.appeal.status);
 if (e.appeal && !previousLevel) return false;
 if (!(reconsideration.status === 'RESPONDED' || reconsideration.status === 'REQUESTED' && now > Date.parse(reconsideration.responseDeadlineAt) || previousLevel)) return false;
 let deadline = e.appealDeadlineAt;
 if (!deadline) {
  const end = new Date(Date.parse(reconsideration.responseDeadlineAt) + 7 * 3600000);
  for (let days = 0; days < e.policySnapshot.policy.appealWindowWorkingDays;) {
   end.setUTCDate(end.getUTCDate() + 1);
   if (![0,6].includes(end.getUTCDay())) days++;
  }
  deadline = new Date(end.getTime() - 7 * 3600000).toISOString();
 }
 return now <= Date.parse(deadline);
}

const exclusionLabels:Record<string,string>={NOT_YET_DUE:'Chưa tới hạn trong kỳ',ASSIGNED_NOT_ACCEPTED:'Chưa chấp nhận trách nhiệm',HANDOVER_RELEASED:'Được miễn phần đã bàn giao',APPROVED_LEAVE:'Nghỉ phép đã được duyệt',CANCELLED_EXTERNAL:'Hủy do quản lý hoặc khách quan',OUTSIDE_RESPONSIBILITY_PERIOD:'Ngoài khoảng trách nhiệm của kỳ'};
export function PerformanceKpiView({ work = false, target, onOpenWork, openReview, preferredAssignee, onWorkChanged, selectedPeriod, onEvaluationsLoaded, chatEvaluation }: {
 work?: boolean;
 target?: WorkTarget | null;
 onOpenWork?: (target: WorkTarget) => void;
 openReview?: boolean;
 preferredAssignee?: string;
 onWorkChanged?: () => void;
 selectedPeriod?: string;
 onEvaluationsLoaded?: (period: string, count: number) => void;
 chatEvaluation?: { id: string; kind: string };
} = {}){
 const autoOpened = useRef(false);
 const {can,summary}=useAuthorization(),hr=!chatEvaluation&&can('performance_kpi.policy_manage'),manager=can('performance_kpi.evaluate'),scope=can('performance_kpi.read_scope');
 const [localPeriod,setPeriod]=useState(() => work ? target?.period ?? new Date(Date.now()+7*3600000).toISOString().slice(0,7) : month()),[tab,setTab]=useState('evaluations'),[data,setData]=useState<ReturnType<typeof PerformanceDashboardSchema.parse>|null>(null),[task,setTask]=useState<TaskInstance|null>(null),[templates,setTemplates]=useState<TaskTemplate[]>([]),[frameworks,setFrameworks]=useState<Framework[]>([]),[policies,setPolicies]=useState<Policy[]>([]),[catalog,setCatalog]=useState<api.PerformanceCatalog>({employees:[],stores:[]}),[me,setMe]=useState<string|null>(null),[reload,setReload]=useState(0),[loading,setLoading]=useState(true),[busy,setBusy]=useState(false),[error,setError]=useState(''),[notice,setNotice]=useState(''),[explanation,setExplanation]=useState(''),[aiNotes,setAiNotes]=useState('');
 const period=selectedPeriod??localPeriod;
 const [overview,setOverview]=useState<ReturnType<typeof PerformanceOverviewSchema.parse>|null>(null);
 const [storeId,setStoreId]=useState<string>();
 const [storeFilter,setStoreFilter]=useState<PerformanceStoreFilter>('ALL');
 const [storeOpen,setStoreOpen]=useState(false);
 const storeMode=scope&&!chatEvaluation&&!work;
 const readableStores=[...new Map([
  ...catalog.stores,
  ...(summary?.stores.filter(store=>store.capabilities.includes('performance_kpi.read_scope')).map(store=>({id:store.id,name:store.name}))??[]),
  ...((overview?.evaluations??data?.evaluations)?.map(e=>({id:e.storeId,name:e.storeName}))??[]),
 ].map(store=>[store.id,store])).values()].sort((a,b)=>a.name.localeCompare(b.name,'vi'));
 const visibleEvaluations=data?.evaluations.filter(e=>(!chatEvaluation||e.id===chatEvaluation.id)
  &&(!storeMode||e.storeId===storeId)
  &&(!storeMode||storeFilter==='ALL'||(storeFilter==='DISPUTED'?disputedEvaluation(e):!['FINAL','CORRECTED'].includes(e.evaluationStatus))));

 const periodSummary=overview?.summary??data?.summary;
 useEffect(() => { const current=overview??data;if(current)onEvaluationsLoaded?.(current.period,current.evaluations.length); }, [data,overview,onEvaluationsLoaded]);
 const [modal,setModal]=useState<Modal|null>(null),[v,setV]=useState<any>({}),[content,setContent]=useState<any>(null),[scores,setScores]=useState<any[]>([]),dialog=useRef<HTMLDialogElement>(null),trigger=useRef<HTMLElement|null>(null),cachedCommand=useRef<{key:string;id:string}|null>(null);
 const authority=JSON.stringify(summary),names=Object.fromEntries([...catalog.employees.map(e=>[e.id,e.name]),...(data?.evaluations.map(e=>[e.employeeId,e.employeeName])??[])]);
 useEffect(()=>{setStoreId(undefined);setStoreFilter('ALL');setStoreOpen(false);},[period,authority]);
 useEffect(()=>{let live=true;void fetchMe().then(r=>{if(live)setMe(r.employeeId??null);}).catch(()=>{});return()=>{live=false;};},[authority]);
 useEffect(()=>{
  let live=true;
  setLoading(true);setData(null);setOverview(null);setError('');setModal(null);setExplanation('');setAiNotes('');
  const load=async()=>{
   if(work&&target){
    const [task,people]=await Promise.all([
     api.performanceTask(target.id),
     scope&&can('task.manage')?api.performanceCatalog():null,
    ]);
    if(live){setTask(task);if(people)setCatalog(people);}
   }else{
    const [dashboard,storeOverview,people,molds,frameworks,policies]=await Promise.all([
     storeMode?(storeId?api.performanceDashboard(period,storeId):null):api.performanceDashboard(period),
     storeMode?api.performanceOverview(period):null,
     hr?api.performanceCatalog():null,
     hr?api.performanceTemplates():null,
     hr?api.performanceFrameworks():null,
     hr?api.performancePolicies(period):null,
    ]);
    if(live){
     setData(dashboard?PerformanceDashboardSchema.parse(dashboard):null);
     setOverview(storeOverview?PerformanceOverviewSchema.parse(storeOverview):null);
     if(people)setCatalog(people);if(molds)setTemplates(molds.items);
     if(frameworks)setFrameworks(frameworks.items);if(policies)setPolicies(policies.items);
    }
   }
  };
  void load().catch(e=>{if(live)setError(e instanceof Error?e.message:'Chưa tải được dữ liệu.');}).finally(()=>{if(live)setLoading(false);});
  return()=>{live=false;};
 },[period,reload,authority,work,target?.id,storeMode,storeId]);
 useEffect(()=>{
  if(!storeMode||!overview||!me)return;
  try{
   const link=JSON.parse(sessionStorage.getItem('performance-kpi-navigation')??'null');
   if(!link)return;
   const row=overview.evaluations.find(e=>e.id===link.id);
   if(row){setStoreId(row.storeId);setStoreFilter('ALL');}
   else{sessionStorage.removeItem('performance-kpi-navigation');setError('Hồ sơ không còn trong phạm vi được xem.');}
  }catch{sessionStorage.removeItem('performance-kpi-navigation');}
 },[overview,me,storeMode]);
 useEffect(()=>{if(modal&&!dialog.current?.open)dialog.current?.showModal();if(!modal&&dialog.current?.open)dialog.current.close();},[modal]);
 useEffect(()=>{
  if(!data||!me||work)return;
  try {
   const link=chatEvaluation??JSON.parse(sessionStorage.getItem('performance-kpi-navigation')??'null');
   if(!link||chatEvaluation&&autoOpened.current)return;
   if(chatEvaluation)autoOpened.current=true;
   else sessionStorage.removeItem('performance-kpi-navigation');
   const e=data.evaluations.find(e=>e.id===link.id);
   if(!e){setError('Hồ sơ không còn trong phạm vi được xem.');return;}
   setTab('evaluations');setStoreId(e.storeId);setStoreFilter('ALL');
   if(link.kind==='reconsideration'||link.kind==='appeal')open({kind:link.kind,e});
   else void api.performanceExplain(e.id).then(r=>setExplanation(r.summary)).catch(err=>setError(err.message));
  }catch{sessionStorage.removeItem('performance-kpi-navigation');}
 },[data,me,work,chatEvaluation]);
 const close=()=>{if(busy)return;setModal(null);trigger.current?.focus();};
 const cmd=(version:number,extra:any={})=>{const key=JSON.stringify({version,extra,period,kind:modal?.kind,id:modal?.e?.id??modal?.t?.id});if(cachedCommand.current?.key!==key)cachedCommand.current={key,id:newClientMessageId()};return {expectedVersion:version,clientRequestId:cachedCommand.current.id,...extra};};
 const open=(m:Modal)=>{setNotice('');trigger.current=document.activeElement as HTMLElement;cachedCommand.current=null;setError('');setScores(m.e?m.e.policySnapshot.frameworkSnapshot.criteria.filter(c=>!['tasks','revenue'].includes(c.code)).map(c=>{const s=m.e!.criteriaScores.find(s=>s.code===c.code);return {code:c.code,name:c.name,score:s?.score??'',notApplicable:s?.notApplicable??false,comment:s?.comment??'',evidenceText:s?.evidenceRefs.join('\n')??''};}):m.t?.templateSnapshot.qualityCriteria.map(c=>({code:c.code,name:c.name,score:'',maxScore:c.maxScore,comment:'',evidenceText:''}))??[]);setV({reason:'',evidence:'',text:'',decision:m.kind==='appeal-decision'?'UPHELD':m.kind==='reconsideration-response'?(m.e?.employeeId===me?'ACCEPTED':'UPHELD'):m.t?.refusalDecision?.appealStatus==='REQUESTED'?'UPHELD':'VALID',employeeId:m.kind==='task-assign'&&catalog.employees.some(e=>e.storeId===m.t?.storeId&&e.id===preferredAssignee)?preferredAssignee:'',candidateSkills:'',dueAt:'',role:'STAFF',frameworkId:frameworks.find(f=>f.status==='PUBLISHED'&&f.content.role==='STAFF')?.id??'',isDemo:false,policy:PerformancePolicyRulesSchema.parse({}),completedStepCodes:m.t?.stepProgress.filter(s=>s.done).map(s=>s.code)??[],segmentId:m.t?.responsibilitySegments.find(s=>s.status!=='RELEASED')?.segmentId??'',workCompletedPercent:m.t?.progressPercent??100,outcome:'CONFIRM',employeeFault:false,lateReason:'',oldSharePercent:40,oldWorkScope:'',newWorkScope:'',releaseOld:false,cause:'MANAGER_EXTERNAL',criterionCodes:m.e?.criteriaScores.map(c=>c.code)??[],taskIds:[],policyRef:'',...(['framework','template'].includes(m.kind)?{}:{})});setContent(m.kind==='framework'?frameworkDefaults('STAFF',period):m.kind==='template'?templateDefaults(period):null);setModal(m);};
 useEffect(()=>{
  if(!work||loading||!task||autoOpened.current)return;
  if(openReview&&can('task.evaluate')&&task.status==='PENDING_REVIEW'){
   autoOpened.current=true;
   open({kind:'task-evaluate',t:task});
  }else if(preferredAssignee&&can('task.assign')&&task.status==='DRAFT'){
   autoOpened.current=true;
   open({kind:'task-assign',t:task});
  }
 },[work,openReview,preferredAssignee,loading,task,authority]);
 const run=async(fn:()=>Promise<unknown>,message:string)=>{setBusy(true);setError('');try{await fn();cachedCommand.current=null;setNotice(message);setModal(null);setReload(r=>r+1);if(work)onWorkChanged?.();trigger.current?.focus();}catch(e){setError(e instanceof Error?e.message:'Thao tác chưa hoàn tất.');}finally{setBusy(false);}};
 const change=(key:string,value:any)=>setV((old:any)=>({...old,[key]:value}));
 const field=(key:string,label:string,type='text',required=true)=><label>{label}<input aria-label={label} type={type} value={v[key]??''} required={required} onChange={e=>change(key,e.target.value)}/></label>;
 const text=(key:string,label:string,required=true)=><label>{label}<textarea aria-label={label} value={v[key]??''} required={required} minLength={required?5:undefined} maxLength={2000} onChange={e=>change(key,e.target.value)}/></label>;
 const select=(key:string,label:string,options:{value:string;label:string}[])=><label>{label}<select aria-label={label} value={v[key]??''} required onChange={e=>change(key,e.target.value)}><option value="">Chọn...</option>{options.map(o=><option key={o.value} value={o.value}>{o.label}</option>)}</select></label>;
 const scoreInputs=()=>scores.map((s,i)=><fieldset key={s.code}><legend>{s.name}{s.maxScore?' · tối đa '+s.maxScore+' điểm':''}</legend>{modal?.e&&<label><input type="checkbox" checked={s.notApplicable} onChange={e=>setScores(rows=>rows.map((r,j)=>j===i?{...r,notApplicable:e.target.checked,score:e.target.checked?'':r.score}:r))}/>Không có dữ liệu áp dụng</label>}<label>Điểm<input type="number" min={0} max={s.maxScore??100} step="0.01" disabled={s.notApplicable} required={!s.notApplicable} value={s.score} onChange={e=>setScores(rows=>rows.map((r,j)=>j===i?{...r,score:e.target.value}:r))}/></label><label>Lý do theo tiêu chí<textarea required minLength={5} maxLength={2000} value={s.comment} onChange={e=>setScores(rows=>rows.map((r,j)=>j===i?{...r,comment:e.target.value}:r))}/></label><label>Bằng chứng của tiêu chí, mỗi dòng một nội dung<textarea required={!s.notApplicable} value={s.evidenceText} onChange={e=>setScores(rows=>rows.map((r,j)=>j===i?{...r,evidenceText:e.target.value}:r))}/></label></fieldset>);
 const submit=async()=>{if(!modal)return;const {kind,e,t}=modal,reason=v.reason.trim(),evidenceRefs=toEvidence(v.evidence),manual=scores.map(({code,score,notApplicable,comment,evidenceText})=>({code,score:notApplicable?null:Number(score),notApplicable:!!notApplicable,comment,evidenceRefs:toEvidence(evidenceText)}));
 await run(async()=>{
 if(kind==='framework'){const c={...content,frameworkVersion:Number(content.frameworkVersion),taskComponent:{...content.taskComponent,weightPercent:content.criteria.find((c:any)=>c.code==='tasks')?.weightPercent??0}};return api.performancePost('/performance-kpi/frameworks',cmd(0,{content:c,reason,isDemo:v.isDemo}));}
 if(kind==='framework-publish')return api.performancePost('/performance-kpi/frameworks/'+modal.f!.id+'/publish',cmd(modal.f!.version,{reason,evidenceRefs}));
 if(kind==='template')return api.performancePost('/tasks/templates',cmd(0,{content,reason}));
 if(kind==='template-publish'||kind==='template-reject'){
  const action=kind==='template-publish'?'publish':'reject';
  return api.performancePost('/tasks/templates/'+modal.template!.id+'/'+action,cmd(modal.template!.version,{reason,evidenceRefs}));
 }
 if(kind==='policy'){const old=policies.find(p=>p.role===v.role);return api.performancePost('/performance-kpi/policies/'+period,cmd(old?.version??0,{role:v.role,frameworkId:v.frameworkId,policy:PerformancePolicyRulesSchema.parse(v.policy),reason,isDemo:v.isDemo}));}
 if(kind==='close')return api.performancePost('/performance-kpi/periods/'+period+'/close',cmd(0,{reason,evidenceRefs,policyVersions:Object.fromEntries(policies.map(p=>[p.id,p.version]))}));
 if(kind.startsWith('task-')){const action=kind.slice(5);let extras:any={reason,evidenceRefs};if(action==='accept')extras={};if(action==='assign')extras={assigneeEmployeeId:v.employeeId,reason};if(action==='progress')extras={completedStepCodes:v.completedStepCodes,evidenceRefs};if(action==='refusal-appeal')return api.performanceTaskAction(t!.id,'refusal-decision',cmd(t!.version,{decision:'APPEAL',reason,evidenceRefs}));if(action==='refusal-decision')extras={...extras,decision:v.decision,policyRef:v.policyRef||null};if(action==='evaluate')extras={...extras,segmentId:v.segmentId,criteriaScores:scores.map(s=>({code:s.code,score:Number(s.score),comment:s.comment,evidenceRefs:toEvidence(s.evidenceText)})),workCompletedPercent:Number(v.workCompletedPercent),outcome:v.outcome,employeeFault:v.employeeFault,lateReason:v.lateReason||null};if(action==='extend')extras={...extras,dueAt:new Date(v.dueAt+'+07:00').toISOString()};if(action==='cancel')extras={...extras,cause:v.cause};if(action==='handover')extras={...extras,replacementEmployeeId:v.employeeId,oldSharePercent:Number(v.oldSharePercent),oldWorkScope:v.oldWorkScope,newWorkScope:v.newWorkScope,releaseOld:v.releaseOld};return api.performanceTaskAction(t!.id,action,cmd(t!.version,extras));}
 let extras:any=kind==='accept-result'?{}:kind==='finalize'?publicationAudit(e!):{reason,evidenceRefs};if(kind==='self-review')extras={text:v.text,evidenceRefs};if(['manager-score','correct'].includes(kind))extras={...extras,criteriaScores:manual};if(['reconsideration','appeal'].includes(kind))extras={...extras,criterionCodes:v.criterionCodes,taskIds:v.taskIds};if(['reconsideration-response','appeal-decision'].includes(kind))extras={...extras,decision:v.decision,...(v.decision==='ADJUSTED'?{criteriaScores:manual}:{})};return api.performanceEvaluationAction(e!.id,kind,cmd(e!.version,extras));
 },'Đã lưu thay đổi và lịch sử.');};
 const button=(label:string,m:Modal)=><button type="button" disabled={busy} onClick={()=>open(m)}>{label}</button>;
 const availableEmployees=catalog.employees.filter(e=>e.storeId===(modal?.t?.storeId??v.storeId)&&(!modal?.t||e.id!==modal.t.assigneeEmployeeId));
 const candidateSkills = modal?.t?.requiredSkills?.length ? modal.t.requiredSkills
  : [...new Set<string>(String(v.candidateSkills??'').split(',').map(skill=>skill.trim()).filter(Boolean))];
 const adminEditor=content&&modal?.kind==='framework'?<><label>Vai trò<select value={content.role} onChange={e=>setContent(frameworkDefaults(e.target.value,period))}>{Object.entries(roleName).map(([code,name])=><option key={code} value={code}>{name}</option>)}</select></label><label>Phiên bản bộ tiêu chí<input type="number" min={2} value={content.frameworkVersion} onChange={e=>setContent({...content,frameworkVersion:Number(e.target.value)})}/></label>{content.criteria.map((c:any,i:number)=><fieldset key={c.code}><legend>{c.name}</legend><label>Tên tiêu chí<input value={c.name} onChange={e=>setContent({...content,criteria:content.criteria.map((r:any,j:number)=>i===j?{...r,name:e.target.value}:r)})}/></label><label>Trọng số (%)<input type="number" min={1} max={100} value={c.weightPercent} onChange={e=>setContent({...content,criteria:content.criteria.map((r:any,j:number)=>i===j?{...r,weightPercent:Number(e.target.value)}:r)})}/></label><label>Mô tả cách chấm<textarea value={c.description} onChange={e=>setContent({...content,criteria:content.criteria.map((r:any,j:number)=>i===j?{...r,description:e.target.value}:r)})}/></label></fieldset>)}{content.role==='PTCH'&&!content.criteria.some((c:any)=>c.code==='shift_support')&&<button type="button" onClick={()=>setContent({...content,criteria:[...content.criteria,{code:'shift_support',name:'Hỗ trợ điều hành ca',weightPercent:10,dataSource:'MANUAL',requiresEvidence:true,description:'Chấm theo bằng chứng hỗ trợ vận hành.'}]})}>Thêm tiêu chí hỗ trợ ca</button>}<p>Tổng trọng số: {content.criteria.reduce((s:number,c:any)=>s+c.weightPercent,0)}% (cần bằng 100%).</p><label>Hiệu lực từ tháng<input type="month" required value={content.effectiveFrom} onChange={e=>setContent({...content,effectiveFrom:e.target.value})}/></label></>:null;
 return <section className="pf-view" aria-label={work?'Công việc có thang điểm':'KPI hiệu suất'}>
 {!work&&<>
 {!selectedPeriod&&<header className="pf-head"><div><small>ĐÁNH GIÁ THEO BẰNG CHỨNG</small><h1>KPI hiệu suất</h1><p>Tiêu chí công bố trước · Người quản lý trực tiếp đánh giá · Nhân viên được kiến nghị.</p></div><label>Kỳ đánh giá<input type="month" value={period} onChange={e=>setPeriod(e.target.value)} required/></label></header>}
 <nav className="pf-tabs" aria-label="Nội dung KPI hiệu suất">{[['evaluations',hr?'Theo dõi đánh giá':summary?.profile==='am'?'KPI SM':summary?.profile==='sm'?'KPI của tôi và đội ngũ':'KPI của tôi'],...(hr?[['policies','Bộ tiêu chí và chính sách']]:[])].map(([key,name])=><button type="button" key={key} role="tab" aria-selected={tab===key} onClick={()=>setTab(key)}>{name}</button>)}<button type="button" onClick={()=>setReload(r=>r+1)}>Tải lại</button></nav>
 </>}
 {error&&<p role="alert" className="pf-alert pf-error">{error}</p>}{notice&&<p role="status" className="pf-alert">{notice}</p>}
 {!work&&<PerformanceNotifications key={authority} reload={reload} work={false}/>}
 {loading?<p role="status">{work?'Đang tải công việc…':'Đang tải dữ liệu đánh giá…'}</p>:<>
 {!work&&tab==='evaluations'&&<>{periodSummary&&hr&&<div className="pf-grid">{[['Đã mở',periodSummary.total],['Điểm chính thức',periodSummary.final],['Đang tranh chấp',periodSummary.disputed],['Chưa đủ dữ liệu',periodSummary.insufficient],['Điểm trung bình đã chốt',num(periodSummary.average)]].map(([name,value])=><article className="pf-card" key={name}><small>{name}</small><p className="pf-score">{value}</p></article>)}</div>}{hr&&<div className="pf-actions"><button type="button" disabled={busy} onClick={()=>setStoreOpen(true)}>Mở kỳ cho cửa hàng</button>{button('Đóng kỳ hành chính',{kind:'close'})}</div>}
 {storeMode&&!storeId&&overview&&<PerformanceStoreOverview stores={readableStores} evaluations={overview.evaluations} filter={storeFilter} onFilter={setStoreFilter} onSelect={setStoreId}/>}
 {storeMode&&storeId&&<div className="pf-card-title pf-store-detail-heading"><div><button type="button" onClick={()=>setStoreId(undefined)}>← Danh sách cửa hàng</button><h3>{readableStores.find(store=>store.id===storeId)?.name??'Cửa hàng'}</h3></div><span>{visibleEvaluations?.length??0} hồ sơ{storeFilter==='DISPUTED'?' đang kiến nghị / khiếu nại':''}</span></div>}
 {(!storeMode||storeId)&&!visibleEvaluations?.length&&<article className="pf-card">Chưa có bản đánh giá phù hợp cho kỳ này trong phạm vi của bạn.</article>}
 {visibleEvaluations?.map(e=><article className="pf-card" key={e.id} aria-label={'Đánh giá '+e.employeeName}><div className="pf-card-title"><div><small>{roleName[e.role]} · {e.storeName}</small><h3>{e.employeeName}</h3></div><span className="pf-badge">{awaitingScore(e)?'Chờ chấm điểm':labels[e.evaluationStatus]}</span></div><p className="pf-score">{awaitingScore(e)?'Chưa có điểm':<>{num(e.finalScore)} <small>/ 100</small></>}</p>{awaitingScore(e)?<p className="pf-muted">{manager&&e.evaluatorEmployeeId===me?'Chưa có điểm đánh giá. Bấm “Chấm điểm theo tiêu chí” để nhập điểm và bằng chứng.':e.employeeId===me?'Hồ sơ đang chờ quản lý chấm điểm. Bạn có thể bổ sung tự nhận xét và bằng chứng.':'Hồ sơ đang chờ quản lý trực tiếp chấm điểm.'}</p>:<>{!['FINAL','CORRECTED'].includes(e.evaluationStatus)&&<p>Điểm tạm tính; chưa phải kết quả chính thức.</p>}{e.provisionalReason&&<p className="pf-alert">{e.provisionalReason}</p>}</>}
 <div className="pf-table-wrap"><table><caption>Điểm theo tiêu chí</caption><thead><tr><th>Tiêu chí</th><th>Điểm</th><th>Trọng số gốc / áp dụng</th><th>Lý do và bằng chứng</th></tr></thead><tbody>{e.criteriaScores.length?e.criteriaScores.map(c=><tr key={c.code}><td>{c.name}{c.notApplicable?' · Không có dữ liệu áp dụng':''}</td><td>{num(c.score)}</td><td>{num(c.weightPercent)}% / {num(c.effectiveWeightPercent)}%</td><td>{c.comment}{c.evidenceRefs.map((r,i)=><p key={i}>{r}</p>)}</td></tr>):e.policySnapshot.frameworkSnapshot.criteria.map(c=><tr key={c.code}><td>{c.name}</td><td>Chưa chấm</td><td>{num(c.weightPercent)}% / —</td><td>{c.dataSource==='SYSTEM'?'Tổng hợp từ dữ liệu của kỳ khi chấm điểm.':'Quản lý nhập điểm và bằng chứng.'}</td></tr>)}</tbody></table></div>{e.weightRedistribution&&<p>{e.weightRedistribution.reason}</p>}
 <details><summary>Minh chứng công việc và căn cứ tính điểm</summary><p>Điểm nhóm nhiệm vụ: {num(e.taskGroupScore)}. Nhiệm vụ 0 điểm hợp lệ vẫn giữ trọng số.</p>{e.taskBreakdown.map((t,i)=><div key={t.taskId+':'+i}><h4>{t.title} · {labels[t.inclusionStatus]}</h4><p>{num(t.score)} điểm · {num(t.normalizedWeightPercent)}% · {t.exclusionReason?exclusionLabels[t.exclusionReason]??'Cần đối chiếu quyết định':'Trách nhiệm đã nhận trong kỳ'}</p><p>Giao: {date(t.assignedAt)} · Nhận: {date(t.acceptedAt)} · Hạn: {date(t.extendedDueAt??t.dueAt)} · Nộp: {date(t.submittedAt)}</p><p>{t.evaluatorComment}</p>{onOpenWork&&<button type="button" onClick={()=>onOpenWork({id:t.taskId,period:e.period})}>Mở công việc</button>}{t.criteriaScores.map(q=><p key={q.code}>{q.comment} · {num(q.score)}/{q.maxScore} · {q.evidenceRefs.join('; ')}</p>)}</div>)}</details>
 {e.previousReview&&<details><summary>Căn cứ đã lưu khi chuyển hồ sơ</summary><p>Tự nhận xét · {e.previousReview.selfReview??'Chưa có'}</p><p>Nhận xét quản lý · {e.previousReview.managerReview??'Chưa có'}</p><p>Điểm quản lý tham khảo · {num(e.previousReview.managerScore)} / 100</p><p>Người quản lý chấm từng tiêu chí theo chính sách của kỳ.</p></details>}
 {acceptedResult(e)&&<p className="pf-muted">{e.employeeId===me?'Bạn đã đồng ý với kết quả':'Nhân viên đã đồng ý với kết quả'} {num(e.resultAcceptance!.score)} / 100 · {date(e.resultAcceptance!.acceptedAt)}.{e.evaluationStatus==='PROVISIONAL'?' Quản lý có thể chốt điểm chính thức khi đủ điều kiện.':''}</p>}
 <details><summary>Nhận xét, kiến nghị, khiếu nại và lịch sử</summary><p>{e.selfReview??'Chưa có tự nhận xét.'}</p>{[e.reconsideration,e.appeal].filter(Boolean).map((r,i)=><p key={i}>{i===0?'Kiến nghị':'Khiếu nại'}: {r!.reason} · Phản hồi: {r!.responseReason??'Đang chờ'} · Hạn: {date(r!.decisionDeadlineAt??r!.responseDeadlineAt)}</p>)}{e.history.map(h=><p key={h.hash}>{date(h.at)} · {h.reason??'Đã ghi nhận tác vụ.'}{h.before&&'finalScore' in h.before?<span> · Điểm {num(h.before.finalScore as number|null)} → {num(h.after.finalScore as number|null)}</span>:null}</p>)}</details>
 <div className="pf-actions"><button type="button" disabled={busy} onClick={()=>{setBusy(true);void api.performanceExplain(e.id).then(x=>setExplanation(x.summary)).catch(err=>setError(err.message)).finally(()=>setBusy(false));}}>Giải thích vì sao có điểm này</button>{manager&&e.evaluatorEmployeeId===me&&<>{['OPEN','SELF_REVIEW','MANAGER_REVIEW','PROVISIONAL'].includes(e.evaluationStatus)&&button('Chấm điểm theo tiêu chí',{kind:'manager-score',e})}{['MANAGER_REVIEW','PROVISIONAL'].includes(e.evaluationStatus)&&button(e.evaluationStatus==='MANAGER_REVIEW'?'Công bố điểm tạm':'Chốt điểm chính thức',{kind:'finalize',e})}{e.reconsideration?.status==='REQUESTED'&&button('Phản hồi kiến nghị',{kind:'reconsideration-response',e})}<button type="button" onClick={()=>{setBusy(true);void api.performanceSummary(e.id,cmd(e.version)).then(r=>setAiNotes([r.summary,...r.missingEvidence.map(s=>'Thiếu bằng chứng: '+s),...r.suggestedComments,...r.anomalies.map(a=>'Cờ cần xem xét: '+a.code),r.degraded?'Đang dùng tóm tắt dự phòng.':'AI chỉ tư vấn, chưa thay đổi điểm.'].join('\n'))).catch(err=>setError(err.message)).finally(()=>setBusy(false));}}>AI hỗ trợ đối chiếu</button></>}
 {e.employeeId===me&&<>{['OPEN','SELF_REVIEW'].includes(e.evaluationStatus)&&button('Tự nhận xét',{kind:'self-review',e})}{canAcceptResult(e)&&button('Đồng ý với kết quả',{kind:'accept-result',e})}{e.evaluationStatus==='PROVISIONAL'&&!e.reconsideration&&button('Kiến nghị xem xét lại',{kind:'reconsideration',e})}{e.reconsideration&&['REQUESTED','RESPONDED'].includes(e.reconsideration.status)&&button('Phản hồi kết quả kiến nghị',{kind:'reconsideration-response',e})}{canRequestAppeal(e)&&button('Khiếu nại độc lập',{kind:'appeal',e})}</>}
 {can('performance_kpi.appeal_review')&&e.evaluatorEmployeeId!==me&&e.appeal&&['REQUESTED','IN_REVIEW','RETURNED'].includes(e.appeal.status)&&button('Xử lý khiếu nại',{kind:'appeal-decision',e})}{hr&&['FINAL','CORRECTED'].includes(e.evaluationStatus)&&button('Điều chỉnh sau chốt',{kind:'correct',e})}</div></article>)}</>}
 {work&&task&&<TaskDetailView task={task} own={me===task.assigneeEmployeeId&&can('task.respond')} manage={can('task.manage')} review={can('performance_kpi.appeal_review')} names={names} onAction={(action,t)=>open({kind:'task-'+action,t})}/>}
 {!work&&tab==='policies'&&hr&&<><div className="pf-actions">{button('Tạo bộ tiêu chí',{kind:'framework'})}{button('Công bố chính sách kỳ',{kind:'policy'})}{button('Tạo mẫu nhiệm vụ',{kind:'template'})}</div><h2>Bộ tiêu chí theo vai trò</h2>{frameworks.map(f=><article className="pf-card" key={f.id}><h3>{roleName[f.content.role]} · {labels[f.status]}</h3><p>Hiệu lực {f.content.effectiveFrom}{f.content.effectiveTo?' đến '+f.content.effectiveTo:''}</p><ul>{f.content.criteria.map(c=><li key={c.code}>{c.name}: {c.weightPercent}%</li>)}</ul>{f.status==='DRAFT'&&button('Công bố bộ tiêu chí',{kind:'framework-publish',f})}</article>)}<h2>Chính sách kỳ {period}</h2>{policies.map(p=><article className="pf-card" key={p.id}><h3>{roleName[p.role]} · {labels[p.status]}</h3><p>Độ phủ tối thiểu {p.policy.minDataCoveragePercent}%, tối thiểu 3 tiêu chí. Kiến nghị {p.policy.reconsiderationWindowWorkingDays} ngày làm việc; phản hồi {p.policy.evaluatorResponseWorkingDays} ngày; khiếu nại {p.policy.appealWindowWorkingDays} ngày.</p></article>)}<h2>Mẫu nhiệm vụ</h2>{templates.map(t=><article className="pf-card" key={t.id}><h3>{t.content.name} · {t.proposalStoreId&&t.status==='DRAFT'?'Chờ HR duyệt':labels[t.status]}</h3>{t.proposalStoreId&&<p>Cửa hàng: {catalog.stores.find(s=>s.id===t.proposalStoreId)?.name??'Theo phạm vi đề xuất'}</p>}<p>{t.content.steps.map(s=>s.name+' ('+s.progressWeightPercent+'%)').join(' → ')}</p><p>{t.content.qualityCriteria.map(q=>q.name+' '+q.maxScore+' điểm').join(' · ')}</p>{t.proposalStoreId&&<details><summary>Nội dung thang chấm và bằng chứng</summary>{t.content.qualityCriteria.map(q=><p key={q.code}>{q.name}: {q.maxScore} điểm. {q.description}</p>)}{t.content.requiredEvidence.map(e=><p key={e.code}>{e.name}{e.required?' (bắt buộc)':''}</p>)}{t.status==='ARCHIVED'&&<p>{t.history[t.history.length-1]?.reason}</p>}</details>}{t.status==='DRAFT'&&<div className="pf-actions">{button('Công bố mẫu nhiệm vụ',{kind:'template-publish',template:t})}{t.proposalStoreId&&button('Từ chối đề xuất',{kind:'template-reject',template:t})}</div>}</article>)}</>}
 {explanation&&<article className="pf-card"><h2>Giải thích từ dữ liệu đã lưu</h2><div className="pf-explanation">{explanation}</div><button type="button" onClick={()=>setExplanation('')}>Đóng giải thích</button></article>}{aiNotes&&<article className="pf-card"><h2>AI tư vấn đối chiếu</h2><div className="pf-explanation">{aiNotes}</div></article>}
 </>}
 {storeOpen&&hr&&<PerformanceStoreOpenDialog period={period} stores={readableStores} evaluations={overview?.evaluations??data?.evaluations??[]} canReadLegacy={can('kpi.read_department')} onOpened={()=>setReload(value=>value+1)} onClose={()=>setStoreOpen(false)}/>}
 <dialog className="pf-dialog" ref={dialog} onCancel={e=>{e.stopPropagation();if(busy)e.preventDefault();else close();}} onClose={()=>{if(!busy)setModal(null);}} aria-labelledby="pf-dialog-title">{modal&&<form onSubmit={e=>{e.preventDefault();void submit();}}><div className="pf-card-title"><h2 id="pf-dialog-title">{({framework:'Tạo bộ tiêu chí',template:'Tạo mẫu nhiệm vụ',policy:'Công bố chính sách',close:'Đóng kỳ hành chính','manager-score':'Chấm điểm theo tiêu chí','self-review':'Tự nhận xét',finalize:'Công bố kết quả','accept-result':'Đồng ý với kết quả',reconsideration:'Kiến nghị xem xét lại',appeal:'Khiếu nại độc lập',correct:'Điều chỉnh sau chốt','appeal-decision':'Xử lý khiếu nại','reconsideration-response':'Phản hồi kiến nghị','template-publish':'Công bố mẫu nhiệm vụ','template-reject':'Từ chối đề xuất mẫu'} as Record<string,string>)[modal.kind]??'Xác nhận thao tác'}</h2><button type="button" disabled={busy} onClick={close}>Đóng</button></div>{error&&<p role="alert" className="pf-alert pf-error">{error}</p>}
 {adminEditor}
 {modal.kind==='template'&&content&&<><label>Mã mẫu<select value={content.code} onChange={e=>setContent({...content,code:e.target.value})}>{[['INVENTORY','Kiểm kê'],['SHIFT_HANDOVER','Bàn giao ca'],['CLEANING','Vệ sinh'],['CUSTOMER_SERVICE','Phục vụ khách']].map(([c,n])=><option key={c} value={c}>{n}</option>)}</select></label><label>Tên mẫu<input required value={content.name} onChange={e=>setContent({...content,name:e.target.value})}/></label>{content.steps.map((s:any,i:number)=><fieldset key={s.code}><legend>Bước {i+1}</legend><label>Tên bước<input value={s.name} required onChange={e=>setContent({...content,steps:content.steps.map((r:any,j:number)=>j===i?{...r,name:e.target.value}:r)})}/></label><label>Trọng số tiến độ (%)<input type="number" min={0} max={100} required value={s.progressWeightPercent} onChange={e=>setContent({...content,steps:content.steps.map((r:any,j:number)=>j===i?{...r,progressWeightPercent:Number(e.target.value)}:r)})}/></label></fieldset>)}<button type="button" onClick={()=>setContent({...content,steps:[...content.steps,{code:'step_'+content.steps.length,name:'Bước bổ sung',progressWeightPercent:0,required:true}]})}>Thêm bước</button>{content.qualityCriteria.map((q:any,i:number)=><label key={q.code}>{q.name} · điểm tối đa<input type="number" min={1} max={100} value={q.maxScore} onChange={e=>setContent({...content,qualityCriteria:content.qualityCriteria.map((r:any,j:number)=>j===i?{...r,maxScore:Number(e.target.value)}:r)})}/></label>)}<p>Tổng bước: {content.steps.reduce((s:number,r:any)=>s+r.progressWeightPercent,0)}%; tổng rubric: {content.qualityCriteria.reduce((s:number,r:any)=>s+r.maxScore,0)} điểm. Cả hai cần bằng 100.</p><label>Hiệu lực từ tháng<input type="month" value={content.effectiveFrom} required onChange={e=>setContent({...content,effectiveFrom:e.target.value})}/></label></>}
 {modal.kind==='policy'&&<>{select('role','Vai trò',Object.entries(roleName).map(([value,label])=>({value,label})))}{select('frameworkId','Bộ tiêu chí đã công bố',frameworks.filter(f=>f.status==='PUBLISHED'&&f.content.role===v.role).map(f=>({value:f.id,label:roleName[f.content.role]+' · hiệu lực '+f.content.effectiveFrom+' · '+f.content.criteria.map(c=>c.name).join(', ')})))}{[['acceptanceWindowWorkingDays','Hạn nhận nhiệm vụ (ngày làm việc)'],['reconsiderationWindowWorkingDays','Hạn kiến nghị'],['evaluatorResponseWorkingDays','Hạn người chấm phản hồi'],['appealWindowWorkingDays','Hạn khiếu nại'],['appealDecisionWorkingDays','Hạn quyết định khiếu nại'],['lateSubmissionGraceWorkingDays','Gia hạn nộp muộn sau kỳ'],['minDataCoveragePercent','Độ phủ dữ liệu tối thiểu (%)']].map(([key,name])=><label key={key}>{name}<input type="number" min={key==='lateSubmissionGraceWorkingDays'?0:1} max={key==='minDataCoveragePercent'?100:30} value={v.policy[key]} onChange={e=>change('policy',{...v.policy,[key]:Number(e.target.value)})}/></label>)}<label>Căn cứ chính sách từ chối nhiệm vụ<textarea value={v.policy.refusalPolicyRef??''} onChange={e=>change('policy',{...v.policy,refusalPolicyRef:e.target.value||null})}/></label>{v.role==='SM'&&<><label>Căn cứ công bố bảng quy đổi doanh thu<textarea required minLength={5} value={v.policy.revenueConversionPolicyRef??''} onChange={e=>change('policy',{...v.policy,revenueConversionPolicyRef:e.target.value})}/></label>{v.policy.revenueConversion.map((p:any,i:number)=><div className="pf-grid" key={i}><label>Mốc hoàn thành doanh thu (%)<input type="number" min={0} value={p.achievementPercent} onChange={e=>change('policy',{...v.policy,revenueConversion:v.policy.revenueConversion.map((r:any,j:number)=>i===j?{...r,achievementPercent:Number(e.target.value)}:r)})}/></label><label>Điểm hiệu suất tương ứng<input type="number" min={0} max={100} value={p.score} onChange={e=>change('policy',{...v.policy,revenueConversion:v.policy.revenueConversion.map((r:any,j:number)=>i===j?{...r,score:Number(e.target.value)}:r)})}/></label></div>)}</>}<label><input type="checkbox" checked={v.policy.allowProvisionalClose} onChange={e=>change('policy',{...v.policy,allowProvisionalClose:e.target.checked})}/>Cho phép đóng hành chính khi còn điểm tạm/tranh chấp</label></>}

 {modal.kind==='task-assign'&&modal.t&&<>
  {modal.t.requiredSkills?.length
    ? <p>Kỹ năng yêu cầu: {modal.t.requiredSkills.join(', ')}</p>
    : <>{field('candidateSkills','Kỹ năng dùng để gợi ý (tùy chọn)', 'text', false)}<p>Việc cũ chưa lưu kỹ năng. Các kỹ năng nhập ở đây chỉ dùng cho lần gợi ý này.</p></>}
  <CandidateAdvice requestKey={JSON.stringify([modal.t.id,candidateSkills])} version={modal.t.version}
    disabled={busy||!candidateSkills.length||candidateSkills.length>30||candidateSkills.some(skill=>skill.length>100)}
    request={()=>api.suggestTaskCandidates(modal.t!.id,modal.t!.requiredSkills?.length?undefined:candidateSkills)}
    onSelect={candidate=>{
      if(availableEmployees.some(employee=>employee.id===candidate.employeeId))change('employeeId',candidate.employeeId);
      else setError('Danh sách người nhận đã thay đổi. Mở lại công việc để cập nhật.');
    }} />
  {select('employeeId','Người nhận nhiệm vụ',availableEmployees.map(e=>({value:e.id,label:e.name+' · '+roleName[e.role]})))}
 </>}
 {modal.kind==='task-progress'&&<fieldset><legend>Các bước đã hoàn thành</legend>{modal.t!.templateSnapshot.steps.map(s=><label key={s.code}><input type="checkbox" checked={v.completedStepCodes.includes(s.code)} onChange={e=>change('completedStepCodes',e.target.checked?[...v.completedStepCodes,s.code]:v.completedStepCodes.filter((c:string)=>c!==s.code))}/>{s.name} ({s.progressWeightPercent}%)</label>)}</fieldset>}
 {['task-extend'].includes(modal.kind)&&field('dueAt','Hạn mới (giờ Việt Nam)','datetime-local')}
 {modal.kind==='task-cancel'&&select('cause','Nguyên nhân hủy',[{value:'MANAGER_EXTERNAL',label:'Quản lý hoặc nguyên nhân khách quan'},{value:'EMPLOYEE_FAULT',label:'Lỗi nhân viên đã xác minh, giữ trách nhiệm'},{value:'APPROVED_LEAVE',label:'Nghỉ phép đã duyệt và bàn giao'}])}
 {modal.kind==='task-handover'&&<>{select('employeeId','Người nhận bàn giao',availableEmployees.map(e=>({value:e.id,label:e.name})))}{field('oldSharePercent','Phần việc người cũ chịu trách nhiệm (%)','number')}{text('oldWorkScope','Mốc/phần việc của người cũ')}{text('newWorkScope','Mốc/phần việc người mới sẽ nhận')}<label><input type="checkbox" checked={v.releaseOld} onChange={e=>{change('releaseOld',e.target.checked);if(e.target.checked)change('oldSharePercent',0);}}/>Miễn phần trách nhiệm người cũ theo phê duyệt</label><p>Không chia theo số ngày. Người mới cần chấp nhận trước khi trách nhiệm mới bắt đầu.</p></>}
 {modal.kind==='task-evaluate'&&<>{select('segmentId','Phần trách nhiệm được chấm',modal.t!.responsibilitySegments.filter(s=>s.status!=='RELEASED').map(s=>({value:s.segmentId,label:(names[s.employeeId]??'Nhân viên')+' · '+s.workScope+' · '+s.weightSharePercent+'%'})))}{field('workCompletedPercent','Phạm vi thực tế đã làm (%)','number')}{select('outcome','Kết quả nghiệm thu',[{value:'CONFIRM',label:'Xác nhận rubric'},{value:'REWORK',label:'Yêu cầu làm lại, giữ căn cứ phần đã làm'}])}<label><input type="checkbox" checked={v.employeeFault} onChange={e=>change('employeeFault',e.target.checked)}/>Đã xác minh lỗi nhân viên nếu chưa nộp/bỏ dở</label>{text('lateReason','Nguyên nhân nộp muộn đã xác minh',false)}{scoreInputs()}</>}
 {modal.kind==='task-refusal-decision'&&<>{select('decision','Kết quả xử lý',modal.t?.refusalDecision?.appealStatus==='REQUESTED'?[{value:'UPHELD',label:'Giữ quyết định theo bằng chứng'},{value:'RETURNED',label:'Yêu cầu xem xét lại độc lập'}]:[{value:'VALID',label:'Từ chối hợp lệ, hủy phần việc'},{value:'INVALID',label:'Không hợp lệ theo chính sách đã công bố'}])}{text('policyRef','Căn cứ chính sách đã công bố',v.decision==='INVALID')}</>}
 {['manager-score','correct'].includes(modal.kind)&&scoreInputs()}
 {modal.kind==='accept-result'&&modal.e&&<>
  <h3>Đồng ý với kết quả</h3>
  <dl className="pf-facts"><div><dt>Nhân viên</dt><dd>{modal.e.employeeName}</dd></div><div><dt>Kỳ đánh giá</dt><dd>{modal.e.period.slice(5)}/{modal.e.period.slice(0,4)}</dd></div><div><dt>Điểm đã công bố</dt><dd>{num(modal.e.finalScore)} / 100</dd></div><div><dt>Phiên bản điểm</dt><dd>{modal.e.finalScoreVersion}</dd></div></dl>
  <p>Bạn xác nhận đã xem và đồng ý với kết quả này. Quản lý có thể chốt điểm chính thức trước khi hết hạn kiến nghị.</p>
  <p>Nếu điểm được sửa và công bố lại, bạn cần xác nhận lại. Trong thời gian điểm chưa chốt, bạn vẫn có thể gửi kiến nghị trong thời hạn của kỳ.</p>
 </>}
 {modal.kind==='finalize'&&modal.e&&<>
  <h3>{modal.e.evaluationStatus==='MANAGER_REVIEW'?'Công bố điểm tạm':'Chốt điểm chính thức'}</h3>
  <dl className="pf-facts"><div><dt>Nhân viên</dt><dd>{modal.e.employeeName}</dd></div><div><dt>Cửa hàng</dt><dd>{modal.e.storeName}</dd></div><div><dt>Kỳ đánh giá</dt><dd>{modal.e.period.slice(5)}/{modal.e.period.slice(0,4)}</dd></div><div><dt>Điểm đã chấm</dt><dd>{modal.e.finalScore===null?'Chưa đủ dữ liệu':num(modal.e.finalScore)+' / 100'}</dd></div></dl>
  <p>Sử dụng điểm, tiêu chí và bằng chứng đã lưu trong hồ sơ.</p>
  {modal.e.evaluationStatus==='MANAGER_REVIEW'?<p>Nhân viên có {modal.e.policySnapshot.policy.reconsiderationWindowWorkingDays} ngày làm việc kể từ lúc công bố điểm tạm để gửi kiến nghị xem xét lại.</p>:<>
   {acceptedResult(modal.e)&&<p>Nhân viên đã đồng ý với phiên bản điểm này lúc {date(modal.e.resultAcceptance!.acceptedAt)}. Có thể chốt trước hạn kiến nghị khi dữ liệu và các điều kiện còn lại hợp lệ.</p>}
   {modal.e.reconsiderationDeadlineAt&&<p>Hạn kiến nghị: {date(modal.e.reconsiderationDeadlineAt)}.</p>}
   {modal.e.appealDeadlineAt&&<p>Hạn khiếu nại: {date(modal.e.appealDeadlineAt)}.</p>}
   <p>Hệ thống kiểm tra thời hạn, dữ liệu và các đơn đang xử lý trước khi chốt điểm chính thức.</p>
  </>}
 </>}
 {['reconsideration-response','appeal-decision'].includes(modal.kind)&&<>{select('decision','Phản hồi',modal.e?.employeeId===me?[{value:'ACCEPTED',label:'Chấp nhận phản hồi'},{value:'WITHDRAWN',label:'Rút đề nghị'}]:[{value:'UPHELD',label:'Giữ nguyên, có căn cứ'},{value:'ADJUSTED',label:'Điều chỉnh theo bằng chứng'},...(modal.kind==='appeal-decision'?[{value:'RETURNED',label:'Trả người chấm đánh giá lại'}]:[])])}{v.decision==='ADJUSTED'&&scoreInputs()}</>}
 {['reconsideration','appeal'].includes(modal.kind)&&<fieldset><legend>Tiêu chí/nhiệm vụ đề nghị xem xét</legend>{modal.e!.criteriaScores.map(c=><label key={c.code}><input type="checkbox" checked={v.criterionCodes.includes(c.code)} onChange={e=>change('criterionCodes',e.target.checked?[...v.criterionCodes,c.code]:v.criterionCodes.filter((code:string)=>code!==c.code))}/>{c.name}</label>)}{modal.e!.taskBreakdown.map(t=><label key={t.taskId}><input type="checkbox" checked={v.taskIds.includes(t.taskId)} onChange={e=>change('taskIds',e.target.checked?[...v.taskIds,t.taskId]:v.taskIds.filter((id:string)=>id!==t.taskId))}/>{t.title}</label>)}</fieldset>}
 {modal.kind==='self-review'?text('text','Nhận xét và phần việc thực tế'):!['accept-result','finalize','task-accept','task-progress'].includes(modal.kind)&&text('reason','Lý do và căn cứ')}
 {!['accept-result','finalize','framework','template','policy','open','task-accept','task-assign'].includes(modal.kind)&&text('evidence','Bằng chứng (mỗi dòng một nội dung hoặc liên kết)',!['self-review','task-progress'].includes(modal.kind))}
 {['framework','policy'].includes(modal.kind)&&<label><input type="checkbox" checked={v.isDemo} onChange={e=>change('isDemo',e.target.checked)}/>Đánh dấu dữ liệu mô phỏng</label>}
 {modal.kind==='task-accept'&&<p>Chấp nhận bắt đầu trách nhiệm từ thời điểm xác nhận. Tiến độ và điểm chất lượng được lưu riêng.</p>}
 <div className="pf-actions"><button type="button" disabled={busy} onClick={close}>Hủy</button><button type="submit" disabled={busy}>{busy?'Đang lưu…':modal.kind==='accept-result'?'Xác nhận đồng ý':modal.kind==='finalize'?(modal.e?.evaluationStatus==='MANAGER_REVIEW'?'Xác nhận công bố':'Xác nhận chốt điểm'):'Xác nhận và lưu'}</button></div></form>}</dialog></section>;
}
