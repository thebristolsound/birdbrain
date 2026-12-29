// Compares what each copy holds (a view, read by view.mjs) with the model of accepted writes.
// Every function returns the problems it found as sentences. Input that is missing is a problem of
// its own: a view with no notes list says so rather than passing as a Case with no notes.

const quoted = (text) => JSON.stringify(text)

function missingParts(view) {
  const missing = ['captures', 'notes', 'tags', 'pins'].filter(
    (part) => !Array.isArray(view?.[part])
  )
  if (typeof view?.chain?.valid !== 'boolean') missing.push('chain')
  if (typeof view?.evidencePackage?.exitCode !== 'number') missing.push('evidencePackage')
  return missing
}

function captureProblems(model, view) {
  const problems = []
  const held = new Map(view.captures.map((capture) => [capture.id, capture]))
  for (const [id, { slug, by }] of model.captures) {
    const capture = held.get(id)
    if (!capture) problems.push(`is missing capture ${quoted(slug)} by ${by}`)
    // Exactly 'verified': 'legacy' and an absent status are not passes for a Capture made by
    // this build a minute ago.
    else if (capture.status !== 'verified')
      problems.push(`reads capture ${quoted(slug)} by ${by} as ${capture.status ?? 'unchecked'}`)
  }
  for (const id of held.keys()) {
    if (!model.captures.has(id)) problems.push(`lists capture ${id}, which should not be there`)
  }
  return problems
}

function noteProblems(model, view) {
  const problems = []
  const held = new Map(view.notes.map((note) => [note.id, note]))
  for (const [id, { title, body, captureId, by }] of model.notes) {
    const note = held.get(id)
    if (!note) {
      problems.push(`is missing note ${quoted(title)} by ${by}`)
      continue
    }
    if (note.title !== title)
      problems.push(`has the title ${quoted(note.title)} on note ${quoted(title)}`)
    if (note.body !== body)
      problems.push(`has ${quoted(note.body)} in note ${quoted(title)}, expected ${quoted(body)}`)
    // Deleting a Capture takes it off its notes, so only a live one has to be named.
    if ((captureId === undefined || model.captures.has(captureId)) && note.captureId !== captureId)
      problems.push(`does not show note ${quoted(title)} on the capture it was written on`)
  }
  for (const { id, title } of view.notes) {
    // A pin's text is a Note under the pin's own id (#2540).
    if (!model.notes.has(id) && !model.pins.has(id))
      problems.push(`lists note ${quoted(title)}, which should not be there`)
  }
  return problems
}

// Tags and pins of a deleted Capture are not compared: the delete takes them off the screen.
function tagProblems(model, view) {
  const problems = []
  const held = new Map(view.tags.map(({ captureId, names }) => [captureId, new Set(names)]))
  for (const [captureId, { slug }] of model.captures) {
    const expected = model.tags.get(captureId) ?? new Set()
    const got = held.get(captureId) ?? new Set()
    for (const name of expected)
      if (!got.has(name)) problems.push(`is missing tag ${quoted(name)} on ${quoted(slug)}`)
    for (const name of got)
      if (!expected.has(name))
        problems.push(`shows tag ${quoted(name)} on ${quoted(slug)}, which nobody added`)
  }
  return problems
}

function pinProblems(model, view) {
  const problems = []
  const held = new Map(view.pins.map((pin) => [pin.id, pin]))
  const notes = new Map(view.notes.map((note) => [note.id, note]))
  for (const [id, { captureId, body, by }] of model.pins) {
    const capture = model.captures.get(captureId)
    if (!capture) continue
    const pin = held.get(id)
    if (!pin) problems.push(`is missing pin ${quoted(body)} by ${by} on ${quoted(capture.slug)}`)
    else if (pin.body !== body)
      problems.push(`has ${quoted(pin.body)} in a pin by ${by}, expected ${quoted(body)}`)
    else if (pin.signed !== true)
      problems.push(`cannot verify the signature on pin ${quoted(body)} by ${by}`)
    else if (notes.get(id)?.body !== body)
      problems.push(`is missing the note that holds the text of pin ${quoted(body)} by ${by}`)
  }
  for (const { id, body } of view.pins)
    if (!model.pins.has(id)) problems.push(`shows pin ${quoted(body)}, which nobody added`)
  return problems
}

/** What is wrong with one copy's replica, each sentence starting with the copy's Member Code. */
export function checkReplica(model, view) {
  const code = view?.code ?? 'a copy with no code'
  const missing = missingParts(view)
  if (missing.length > 0) return [`${code} could not be checked: no ${missing.join(', ')} was read`]
  const problems = [
    ...captureProblems(model, view),
    ...noteProblems(model, view),
    ...tagProblems(model, view),
    ...pinProblems(model, view)
  ]
  if (!view.chain.valid) {
    const { brokenAt, reason } = view.chain
    problems.push(
      `has a broken Manifest at entry ${brokenAt ?? '?'}: ${reason ?? 'no reason given'}`
    )
  }
  if (view.evidencePackage.exitCode !== 0) {
    const { exitCode, detail } = view.evidencePackage
    problems.push(`exports an Evidence Package the verifier exits ${exitCode} on: ${detail}`)
  }
  return problems.map((problem) => `${code} ${problem}`)
}

/**
 * The whole run's verdict. `replicas` pairs each copy's view with the model it is held to, which
 * is the shared one except for a revoked member. A run that compared nothing is a problem, not a
 * pass.
 */
export function checkRun({ expectedCopies, replicas }) {
  const problems = []
  if (!(expectedCopies >= 2)) problems.push('the run had fewer than two copies to compare')
  if (replicas.length !== expectedCopies)
    problems.push(`${replicas.length} of ${expectedCopies} copies were read`)
  if (replicas.every(({ model }) => model.captures.size === 0 || model.notes.size === 0))
    problems.push('the walk left no captures or no notes to compare')
  for (const { model, view } of replicas) problems.push(...checkReplica(model, view))
  return problems
}
