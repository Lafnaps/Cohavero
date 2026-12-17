// Chat authors mark each quoted line with `>`. CommonMark's lazy continuation
// would otherwise absorb their following reply into the quote. Change only the
// rendering input; the stored message and the text sent to the agent stay intact.
export function userQuoteBoundaries(text: string): string {
  const output: string[] = [];
  let quoted = false;
  let fence: { marker: string; length: number } | null = null;
  for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
    if (fence) {
      const closing = /^ {0,3}(`+|~+)[ \t]*$/.exec(line);
      if (closing && closing[1][0] === fence.marker && closing[1].length >= fence.length) fence = null;
      output.push(line);
      continue;
    }
    const nextQuoted = /^ {0,3}>/.test(line);
    if (quoted && !nextQuoted && line.trim()) output.push('');
    output.push(line);
    quoted = nextQuoted;
    const opening = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] !== '`' || !opening[2].includes('`'))) {
      fence = { marker: opening[1][0], length: opening[1].length };
    }
  }
  return output.join('\n');
}
