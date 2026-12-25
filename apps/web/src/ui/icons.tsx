import type { ReactNode, SVGProps } from 'react';

type IconProps = Omit<SVGProps<SVGSVGElement>, 'children' | 'viewBox'>;

/** A 24-unit line drawing in the text colour. Decoration unless the caller names it. */
function Icon({ children, ...props }: IconProps & { children: ReactNode }) {
  const named = props['aria-label'] !== undefined || props['aria-labelledby'] !== undefined;
  return (
    <svg
      width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
      strokeLinecap="round" strokeLinejoin="round" focusable="false" {...(named ? { role: 'img' } : { 'aria-hidden': true })} {...props}
    >
      {children}
    </svg>
  );
}

export function IconAlertOctagon(props: IconProps) {
  return <Icon {...props}><path d="M8.2 3h7.6L21 8.2v7.6L15.8 21H8.2L3 15.8V8.2z" /><path d="M12 8v4.5M12 16h.01" /></Icon>;
}

export function IconAlertTriangle(props: IconProps) {
  return <Icon {...props}><path d="M12 4 2.8 20h18.4z" /><path d="M12 10v4M12 17h.01" /></Icon>;
}

export function IconArrowDown(props: IconProps) {
  return <Icon {...props}><path d="M12 5v14M6 13l6 6 6-6" /></Icon>;
}

export function IconArrowUp(props: IconProps) {
  return <Icon {...props}><path d="M12 19V5M6 11l6-6 6 6" /></Icon>;
}

export function IconArrowsVertical(props: IconProps) {
  return <Icon {...props}><path d="M12 3v18M8 7l4-4 4 4M8 17l4 4 4-4" /></Icon>;
}

export function IconCheck(props: IconProps) {
  return <Icon {...props}><path d="m5 12.5 4.5 4.5L19 7" /></Icon>;
}

export function IconChevronDown(props: IconProps) {
  return <Icon {...props}><path d="m6 9 6 6 6-6" /></Icon>;
}

export function IconChevronRight(props: IconProps) {
  return <Icon {...props}><path d="m9 6 6 6-6 6" /></Icon>;
}

export function IconChevronUp(props: IconProps) {
  return <Icon {...props}><path d="m6 15 6-6 6 6" /></Icon>;
}

export function IconCircleCheck(props: IconProps) {
  return <Icon {...props}><circle cx="12" cy="12" r="9" /><path d="m8.5 12.5 2.5 2.5 4.5-5" /></Icon>;
}

export function IconInfoCircle(props: IconProps) {
  return <Icon {...props}><circle cx="12" cy="12" r="9" /><path d="M12 11v5M12 8h.01" /></Icon>;
}

export function IconLoader(props: IconProps) {
  return <Icon {...props}><path d="M12 3a9 9 0 1 0 9 9" /></Icon>;
}

export function IconSelector(props: IconProps) {
  return <Icon {...props}><path d="m8 9 4-4 4 4M8 15l4 4 4-4" /></Icon>;
}

export function IconX(props: IconProps) {
  return <Icon {...props}><path d="M6 6l12 12M18 6 6 18" /></Icon>;
}
