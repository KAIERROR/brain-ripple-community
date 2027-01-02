// One piece of work on one line: a picture, its title, who has it and where it stands, and under the title a note while
// there is something to say. Pressing the line opens the rest in place. A plain <details>, so the keyboard works and a live update leaves an opened line open.
// What nobody may miss (a failure, a wait, an approval to give) goes beside the row, never inside it.
import type { ReactNode } from 'react';

export function WorkRow({ icon, title, meta, time, note, children }: {
  icon?: ReactNode; title: ReactNode; meta: ReactNode; time?: ReactNode; note?: ReactNode; children: ReactNode;
}) {
  return (
    <details className="work-row">
      <summary>
        {icon ?? <span className="work-row-no-icon" aria-hidden="true" />}
        <span className="work-row-text">
          <span className="work-row-title">{title}</span>
          <span className="work-row-meta">{meta}</span>
          {time}
          {note && <span className="work-row-note">{note}</span>}
        </span>
      </summary>
      <div className="work-row-details">{children}</div>
    </details>
  );
}
