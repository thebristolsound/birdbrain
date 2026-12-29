// Reads what one copy holds, through the calls the app's own screens make.

export async function readView(copy, caseId) {
  const captures = []
  const tags = []
  const pins = []
  for (const { id } of await copy.api('captures.list', caseId)) {
    const [verification, captureTags, bundle] = await Promise.all([
      copy.api('captures.verify', id),
      copy.api('tags.getForCapture', id),
      copy.api('annotations.get', id)
    ])
    captures.push({ id, status: verification?.status })
    tags.push({ captureId: id, names: captureTags.map((tag) => tag.name) })
    // The app gives a verdict on other members' pins only, so a copy's own are checked where the
    // others read them. Nobody reads the ones a revoked member adds afterwards.
    for (const pin of bundle.pins) pins.push({ id: pin.id, body: pin.body, signed: true })
    for (const other of bundle.others ?? [])
      for (const pin of other.pins)
        pins.push({ id: pin.id, body: pin.body, signed: other.verified })
  }
  const notes = (await copy.api('notes.list', caseId)).map(({ id, title, body, captureId }) => ({
    id,
    title,
    body,
    captureId
  }))
  const manifest = await copy.api('manifest.snapshot', caseId)
  return {
    code: copy.code,
    captures,
    notes,
    tags,
    pins,
    chain: manifest.chain,
    entries: manifest.entries.length,
    evidencePackage: await copy.verifyExport(caseId)
  }
}
