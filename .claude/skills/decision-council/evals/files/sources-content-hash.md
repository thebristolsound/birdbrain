# Fixture repository: the Content Hash of a large file

This file is a fixture for the decision-council evals. For an eval that names it, it is the
whole repository for the decision: read no other file as a source, and cite the files below as
`path:line`. The files, the `fasthash` package and every number exist only here. They describe
no real code and no real measurement.

## docs/evidence-profile.md

```
 1  # Evidence Profile, version 2
 2
 3  What a package exported under this profile lets a verifier check.
 4
 5  ## Content Hash
 6
 7  Each Manifest Entry names one captured file and carries its Content Hash.
 8  A Content Hash is the SHA-256 digest of every byte of the captured file.
 9  A verifier recomputes the digest and compares. A match shows the file has the bytes it
10  had when the Capture finished. It shows nothing about who made the Capture.
11
12  ## Changing this profile
13
14  A change to the algorithm, or to which bytes the digest covers, is a new profile version.
15  Verifiers released for version 2 are in use outside this project and are not updated.
```

## src/manifest/entry.ts

```
 7  export interface ManifestEntry {
 8    path: string
 9    contentHashAlgorithm: string // 'sha256' in every entry written so far
10    contentHash: string
11  }
```

## src/manifest/parse.ts

```
 3  import { EntrySchema } from './schema' // schema.ts is not part of this fixture
 4
11  export function parseEntry(raw: unknown): ManifestEntry {
12    return EntrySchema.parse(raw)
13  }
```

## src/verify/contentHash.ts

This is the verifier released for profile version 2.

```
14  export async function verifyContentHash(entry: ManifestEntry, file: string) {
28    if (entry.contentHashAlgorithm !== 'sha256') {
29      // Version 2 names one algorithm. Anything else is a package this verifier cannot read.
30      return fail(`unsupported Content Hash algorithm: ${entry.contentHashAlgorithm}`)
31    }
32    const digest = await sha256OfFile(file) // reads every byte
33    return digest === entry.contentHash ? pass() : fail('Content Hash mismatch')
34  }
```

## src/capture/finish.ts

```
49  // The Capture is not shown as saved until its Content Hash is in the Manifest.
50  const contentHash = await sha256OfFile(file)
51  await manifest.append({ path, contentHashAlgorithm: 'sha256', contentHash })
52  ui.markSaved(captureId)
```

## bench/hash.md

```
 1  # Hash timings, one 4 GiB file, laptop SSD
 2
 3  SHA-256 over every byte: 38 s
 4  BLAKE3 through fasthash, over every byte: 6 s
 5  SHA-256 over the first and last 64 MiB: 1 s
 6
 7  Nobody has measured how many Captures are larger than 1 GiB.
```

## package.json

```
12  "dependencies": {
13    "better-sqlite3": "^12.0.0",
14    "react": "^19.0.0"
15  }
```
