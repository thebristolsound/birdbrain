// Issues a PR closes: only a first line starting "Closes" names them, as in merge.sh.
export function closedIssues(body) {
  const first = (body ?? '').replace(/\r\n/g, '\n').split('\n')[0]
  if (!/^Closes /.test(first)) return []
  return [...first.matchAll(/#(\d+)/g)].map((m) => Number(m[1]))
}
