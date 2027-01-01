import { Component } from 'react';
import type { RefObject } from 'react';

/** Whether someone reads the newest lines of the list: its end is on the screen, or nearly. */
export function nearBottom(list: HTMLElement | null) {
  return !list || list.scrollHeight - list.scrollTop - list.clientHeight < 120;
}

/**
 * Rows come under a message, or go: someone reading the newest line keeps seeing the end of the list, and anyone further
 * up stays where they are. `rows` is another value whenever the rows may have changed.
 *
 * Where the reader is, is asked right before the change is drawn. A height kept from an earlier drawing is not enough:
 * a narrower window or a late picture makes the list taller without a drawing. Only a class can ask at that moment.
 */
export class KeepEnd extends Component<{ list: RefObject<HTMLElement | null>; rows: unknown }> {
  override getSnapshotBeforeUpdate(before: Readonly<{ rows: unknown }>) {
    const list = this.props.list.current;
    return list && before.rows !== this.props.rows && nearBottom(list) ? list.scrollHeight : null;
  }
  override componentDidUpdate(_props: unknown, _state: unknown, height: number | null) {
    const list = this.props.list.current;
    if (list && height !== null && list.scrollHeight > height) list.scrollTop = list.scrollHeight;
  }
  override render() { return null; }
}

