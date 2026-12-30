/** Text that keeps its lines. A line too long for its place goes on further in, so only the start of a line is at the left edge. */
export function LinedText({ text }: { text: string }) {
  const lines = text.split('\n');
  // The line end stays in the page: it gives an empty line its height, and a copy of the text keeps its lines.
  return <span className="lined-text">{lines.map((line, index) => (
    <span key={index}>{index < lines.length - 1 ? line + '\n' : line}</span>
  ))}</span>;
}

