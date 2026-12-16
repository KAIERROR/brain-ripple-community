import rippleLogo from './ripple-logo-256.png';

const glyphs: Record<string, readonly string[]> = {
  B: ['11110', '10001', '10001', '11110', '10001', '10001', '11110'],
  R: ['11110', '10001', '10001', '11110', '10100', '10010', '10001'],
  A: ['01110', '10001', '10001', '11111', '10001', '10001', '10001'],
  I: ['11111', '00100', '00100', '00100', '00100', '00100', '11111'],
  N: ['10001', '11001', '10101', '10011', '10001', '10001', '10001'],
  P: ['11110', '10001', '10001', '11110', '10000', '10000', '10000'],
  L: ['10000', '10000', '10000', '10000', '10000', '10000', '11111'],
  E: ['11111', '10000', '10000', '11110', '10000', '10000', '11111'],
};
const pitch = 10;
const dotSize = 7.4;

interface Dot { x: number; y: number; lit: boolean; accent: boolean }

function layout() {
  const dots: Dot[] = [];
  let col = 0;
  'BRAIN RIPPLE'.split('').forEach((ch, index) => {
    if (ch === ' ') { col += 3; return; }
    (glyphs[ch] ?? []).forEach((row, r) => { row.split('').forEach((bit, c) => {
      dots.push({ x: (col + c) * pitch + pitch / 2, y: r * pitch + pitch / 2, lit: bit === '1', accent: index > 5 });
    }); });
    col += 7;
  });
  return { dots, width: (col - 2) * pitch };
}

const { dots, width: wordWidth } = layout();
const markWidth = 82; // mark (70) + gap (12)
const height = 7 * pitch;
type Tone = 'light' | 'dark';
const colors = (tone: Tone) => tone === 'dark'
  ? { ink: '#a3a8a3', lime: '#c6ff3d', off: '#ffffff12' }
  : { ink: '#2e312f', lime: '#6c9a00', off: '#2e312f14' };

function Ripple() {
  return <image href={rippleLogo} x="0" y="0" width="64" height="64" />;
}

/** The mark alone (rail, top left). The same on light and dark. Decorative unless given a title. */
export function RippleMark({ size = 28, title }: { size?: number; title?: string }) {
  return (
    <img className="br-mark" src={rippleLogo} width={size} height={size} alt={title ?? ''}
      {...(title ? {} : { 'aria-hidden': true })} />
  );
}

/** The full dot-matrix logo (sign-in page). */
export function BrainRippleLogo({ className = '', tone = 'dark', title = 'Brain Ripple' }: {
  className?: string; tone?: Tone; title?: string;
}) {
  const { ink, lime, off } = colors(tone);
  return (
    <svg className={`br-logo ${className}`} viewBox={`0 -4 ${String(markWidth + wordWidth)} ${String(height + 8)}`}
      xmlns="http://www.w3.org/2000/svg" role="img" aria-label={title}>
      <title>{title}</title>
      <g transform={`translate(0 ${String((height - 70) / 2)}) scale(${String(70 / 64)})`}><Ripple /></g>
      <g transform={`translate(${String(markWidth)} 0)`}>
        {dots.filter(dot => !dot.lit).map(dot => <circle key={`o${String(dot.x)}-${String(dot.y)}`} cx={dot.x} cy={dot.y} r={dotSize / 2} fill={off} />)}
        {dots.filter(dot => dot.lit && !dot.accent).map(dot => <circle key={`i${String(dot.x)}-${String(dot.y)}`} cx={dot.x} cy={dot.y} r={dotSize / 2} fill={ink} />)}
        {dots.filter(dot => dot.lit && dot.accent).map(dot => <circle key={`a${String(dot.x)}-${String(dot.y)}`} cx={dot.x} cy={dot.y} r={dotSize / 2} fill={lime} />)}
      </g>
    </svg>
  );
}
