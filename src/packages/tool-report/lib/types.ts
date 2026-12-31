export interface AdapterDescription {
  id: string
  version: number
  tool: string
  identifierKind: 'handle' | 'mail-address'
}

export interface ToolReportRecord {
  site: string
  address: string | null
  identifier: string | null
  // Whether the tool marked the row as a page of accounts with similar names, and not as the
  // account of the identifier. null: the tool states neither.
  similar: boolean | null
  // The first physical source line of the row, starting at 1.
  line: number
}

export interface ToolReportRefusal {
  kind:
    | 'empty-file'
    | 'unknown-format'
    | 'ambiguous-format'
    | 'invalid-record'
    | 'size-limit'
    | 'record-limit'
  message: string
  line?: number
}

export interface ToolReportSuccess {
  ok: true
  adapter: AdapterDescription
  records: ToolReportRecord[]
}

export type ToolReport = ToolReportSuccess | { ok: false; refusal: ToolReportRefusal }

export type DecodedRecords =
  ToolReportSuccess | { ok: false; error: { kind: 'invalid-stored-records'; message: string } }

export interface Adapter {
  description: AdapterDescription
  // null: the file is not this adapter's format.
  // A refusal: the file is this adapter's format and a line is bad.
  read(bytes: Uint8Array): ToolReportRecord[] | ToolReportRefusal | null
}
