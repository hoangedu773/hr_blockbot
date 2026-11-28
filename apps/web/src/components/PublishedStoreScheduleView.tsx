import type { PersonalSchedule, PublishedStoreSchedule, ScheduleAssignment } from '@hr-blockbot/contracts';

type Assignment = PersonalSchedule['assignments'][number];
const weekdays = ['Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy', 'Chủ nhật'];

export function PublishedStoreScheduleView({ schedule, mine, days, employeeId, canRequest, busy, hours, future, onRequest }: {
  schedule: PublishedStoreSchedule | null;
  mine: PersonalSchedule | null;
  days: string[];
  employeeId: string | null;
  canRequest: boolean;
  busy: boolean;
  hours: (assignment: Pick<ScheduleAssignment, 'intervals'>) => string;
  future: (assignment: Assignment) => boolean;
  onRequest: (assignment: Assignment) => void;
}) {
  if (!schedule) return null;
  const people = [...new Map(schedule.assignments.map(a => [a.employeeId, {
    id: a.employeeId, name: a.employeeName, code: a.employeeCode,
  }])).values()].sort((a, b) => Number(b.id === employeeId) - Number(a.id === employeeId) || a.name.localeCompare(b.name, 'vi'));

  return <section className="schedule-coworkers" aria-label="Lịch đã công bố của cửa hàng">
    <div className="schedule-personal-heading">
      <div><h3>Lịch cửa hàng</h3><p className="schedule-personal-store">{schedule.storeName}</p></div>
      {schedule.publishedAt && <p>{people.length} nhân viên · {schedule.assignments.length} ca</p>}
    </div>
    {!schedule.publishedAt ? <div className="empty"><h3>Tuần này chưa công bố lịch cửa hàng</h3><p>Bạn có thể xem đăng ký của đồng nghiệp trong Bảng đăng ký ca ở tab Lịch của tôi.</p></div> : <>
      <p className="schedule-personal-note">Đã công bố · {new Date(schedule.publishedAt).toLocaleString('vi-VN', { timeZone: 'Asia/Ho_Chi_Minh' })} · Giờ Việt Nam</p>
      {!people.length ? <p>Chưa có ca trong lịch đã công bố.</p> : <>
        {canRequest && <p className="schedule-personal-note">Chọn ca sắp tới trên hàng của bạn để đề nghị đổi hoặc nhờ đồng nghiệp nhận thay.</p>}
        <div className="schedule-grid-scroll" tabIndex={0} role="region" aria-label="Bảng lịch tuần của đồng nghiệp">
          <table className="schedule-grid schedule-coworkers-grid">
            <caption className="sr-only">Lịch đã công bố của {schedule.storeName}</caption>
            <thead><tr><th scope="col">Nhân viên</th>{days.map((day, index) => <th scope="col" key={day}>{weekdays[index]}<small>{day.slice(8)}/{day.slice(5, 7)}</small></th>)}</tr></thead>
            <tbody>{people.map(person => <tr key={person.id} className={person.id === employeeId ? 'schedule-coworkers-own' : undefined}>
              <th scope="row">{person.name}{person.id === employeeId && <span className="schedule-coworkers-you">Bạn</span>}<small>{person.code}</small></th>
              {days.map(day => {
                const slots = schedule.assignments.filter(a => a.employeeId === person.id && a.date === day)
                  .sort((a, b) => a.intervals[0].startMinute - b.intervals[0].startMinute);
                return <td key={day}>{!slots.length && <span className="schedule-coworkers-empty" aria-label="Chưa có ca công bố">—</span>}{slots.map(slot => {
                  const own = mine?.assignments.find(a => a.id === slot.id && a.storeId === schedule.storeId);
                  const changing = mine?.requests.some(r => ['PENDING_MANAGER', 'PENDING_RECEIVER', 'PENDING_REQUESTER', 'READY_FOR_REVIEW'].includes(r.status) && (r.source.id === slot.id || r.target?.id === slot.id));
                  return <div className="schedule-coworkers-slot" key={slot.id}>
                    <strong>{slot.shiftCode}</strong><span>{hours(slot)}</span>
                    {slot.shiftName !== slot.shiftCode && slot.shiftName !== `Ca ${slot.shiftCode}` && <small>{slot.shiftName}</small>}
                    {changing && <small>Đang có yêu cầu đổi / nhận thay</small>}
                    {person.id === employeeId && own && canRequest && future(own) && <button className="btn" disabled={busy || changing} onClick={() => onRequest(own)}>Xin đổi / nhận ca thay</button>}
                  </div>;
                })}</td>;
              })}
            </tr>)}</tbody>
          </table>
        </div>
      </>}
    </>}
  </section>;
}
