const plain = (text: unknown) => String(text || '').replace(/[#*`_]/g,'').replace(/\s+/g,' ').trim();
// A report often uses the same summary as both its title and its body.
// Keep a distinct heading, but never print an identical paragraph twice.
export function progressHeading(title: unknown, text: unknown) {
  const heading=plain(title), body=plain(text);
  if (!heading || body===heading) return '';
  if (body.startsWith(heading) && /^[\s:\u2014\u2013-]/.test(body.slice(heading.length))) return '';
  return String(title);
}
