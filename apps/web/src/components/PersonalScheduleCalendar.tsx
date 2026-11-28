import type { PersonalSchedule } from '@hr-blockbot/contracts';

type Assignment = PersonalSchedule['assignments'][number];

const weekdays = ['Thứ Hai', 'Thứ Ba', 'Thứ Tư', 'Thứ Năm', 'Thứ Sáu', 'Thứ Bảy', 'Chủ nhật'];
const shortDate = (day: string) => `${day.slice(8, 10)}/${day.slice(5, 7)}`;
const number = new Intl.NumberFormat('vi-VN', { maximumFractionDigits: 2 });

export function PersonalScheduleCalendar({ days, currentDate, schedule, canRequest, busy, hours, future, onRequest }: {
  days: string[];
  currentDate: string;
  schedule: PersonalSchedule | null;
  canRequest: boolean;
  busy: boolean;
  hours: (assignment: Assignment) => string;
  future: (assignment: Assignment) => boolean;
  onRequest: (assignment: Assignment) => void;
}) {
  const assignments = schedule?.assignments ?? [];
  const stores = new Map(assignments.map(assignment => [assignment.storeId, assignment.storeName]));
  const oneStore = stores.size === 1;
  const totalHours = assignments.reduce((total, assignment) => total + assignment.intervals.reduce(
    (minutes, interval) => minutes + interval.endMinute - interval.startMinute, 0,
  ), 0) / 60;
  const changingAssignments = new Set((schedule?.requests ?? [])
    .filter(request => ['PENDING_MANAGER', 'PENDING_RECEIVER', 'PENDING_REQUESTER', 'READY_FOR_REVIEW'].includes(request.status))
    .flatMap(request => [request.source.id, ...(request.target ? [request.target.id] : [])]));

  return <section className="schedule-personal-section" aria-label="Lịch cá nhân đã công bố">
    <header className="schedule-personal-heading">
      <div>
        <h3>Lịch của tôi</h3>
        <p>{shortDate(days[0])} – {shortDate(days[6])}/{days[6].slice(0, 4)}</p>
        {oneStore && <p className="schedule-personal-store">{stores.values().next().value}</p>}
      </div>
      <p className="schedule-personal-summary"><strong>{assignments.length}</strong> ca làm<span aria-hidden="true">·</span><strong>{number.format(totalHours)}</strong> giờ</p>
    </header>
    <p className="schedule-personal-note">Lịch đã công bố · Giờ Việt Nam</p>
    {!assignments.length && <div className="empty"><h3>Chưa có ca đã công bố trong tuần này</h3><p>Liên hệ quản lý cửa hàng nếu bạn đang chờ lịch.</p></div>}
    <div className="schedule-personal" role="list" aria-label="Lịch làm 7 ngày">
      {days.map((day, index) => {
        const slots = assignments.filter(assignment => assignment.date === day)
          .sort((a, b) => a.intervals[0].startMinute - b.intervals[0].startMinute);
        const isToday = day === currentDate;
        return <section className={`schedule-personal-day${isToday ? ' schedule-personal-day--today' : ''}`} role="listitem" aria-label={`${weekdays[index]} ${shortDate(day)}`} key={day}>
          <header className="schedule-personal-date" aria-current={isToday ? 'date' : undefined}>
            <span>{weekdays[index]}</span>
            <time dateTime={day}>{shortDate(day)}</time>
            {isToday && <small>Hôm nay</small>}
          </header>
          <div className="schedule-personal-slots">
            {!slots.length && <p className="schedule-personal-empty">Chưa có ca công bố</p>}
            {slots.map(assignment => {
              const start = assignment.intervals[0].startMinute % 1440;
              const tone = start < 720 ? 'morning' : start < 1080 ? 'afternoon' : 'evening';
              const changing = changingAssignments.has(assignment.id);
              return <article className={`schedule-personal-slot schedule-personal-slot--${tone}`} key={assignment.weekId + assignment.id}>
                <span className="schedule-personal-code">{assignment.shiftCode}</span>
                <strong className="schedule-personal-hours">{hours(assignment)}</strong>
                {assignment.shiftName !== `Ca ${assignment.shiftCode}` && assignment.shiftName !== assignment.shiftCode && <p>{assignment.shiftName}</p>}
                {!oneStore && <p className="schedule-personal-store">{assignment.storeName}</p>}
                {assignment.source?.kind === 'LEGACY_MATCHED' && <small>Đối chiếu lịch cũ</small>}
                {changing && <p className="schedule-personal-pending">Đang có yêu cầu đổi / nhận thay</p>}
                {canRequest && future(assignment) && <button className="btn schedule-personal-change" disabled={busy || changing} onClick={() => onRequest(assignment)}>Xin đổi / nhận ca thay</button>}
              </article>;
            })}
          </div>
        </section>;
      })}
    </div>
  </section>;
}
