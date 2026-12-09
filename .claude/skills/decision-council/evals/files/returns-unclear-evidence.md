# Recorded council: the stronger-looking option has an evidence impact nobody settled

A record of steps 1 to 4 of the skill, for the replay eval of the same name. The sources are in
`sources-content-hash.md`. Nothing here is a real council run.

## Harness record

3 seats. 6 agent runs. One model family (Claude). Every seat returned its shape in both rounds.
No option was left unargued.

## Frame

```
Question: How should the app compute the Content Hash of a captured file larger than 1 GiB?

Options
A. Keep SHA-256 only: The app hashes every byte with SHA-256 before it shows the Capture as
   saved, as it does today.
B. Add a second BLAKE3 field: The app adds the fasthash package, writes a contentHashBlake3
   field beside the SHA-256 Content Hash, and shows the Capture as saved once BLAKE3 is done.

Constraints
- The profile defines the Content Hash (docs/evidence-profile.md:8)
- A Capture is not shown as saved before its Content Hash is written (src/capture/finish.ts:49)

Hard to reverse
- A: nothing
- B: packages already exported with the second field

Not yet checked
- How many Captures are larger than 1 GiB
- Whether a released verifier reads a Manifest Entry that has a field it does not know
```

## Round 1

```
Seat: advocate for A
Position: Keep SHA-256 only, because it is the only shape the released verifier is known to read.
Reasons
1. The profile defines the Content Hash as SHA-256 over every byte (docs/evidence-profile.md:8)
2. Released verifiers are not updated (docs/evidence-profile.md:15)
3. It adds no dependency (package.json:12-15)
Worst cost of this option: A 4 GiB Capture is not shown as saved for 38 seconds
(bench/hash.md:3, src/capture/finish.ts:49-52)
I would give this option up if: the second field is shown to leave version 2 verification
unchanged
Could not check: how a released verifier parses an entry (src/manifest/parse.ts:3)
```

```
Seat: advocate for B
Position: Add the second field and mark the Capture saved after 6 seconds.
Reasons
1. BLAKE3 takes 6 seconds where SHA-256 takes 38 (bench/hash.md:3-4)
2. The SHA-256 Content Hash is still written under the same algorithm name, so the check at
   src/verify/contentHash.ts:28-33 still passes
3. A verifier ignores a field it does not know (opinion)
Worst cost of this option: one new dependency (opinion)
I would give this option up if: a version 2 verifier fails a package that has the second field
Could not check: the entry schema (src/manifest/parse.ts:3)
```

```
Seat: evidence reader
A. Keep SHA-256 only
  Changes what is proved: nothing  (docs/evidence-profile.md:8)
  Earlier packages still verify: yes  (src/verify/contentHash.ts:28-33)
  Blocking-tier files touched: none
B. Add a second BLAKE3 field
  Changes what is proved: nothing about the SHA-256 digest. The Capture is shown as saved
  before that digest is in the Manifest, which src/capture/finish.ts:49 forbids today.
  Earlier packages still verify: yes  (src/verify/contentHash.ts:28-33)
  Blocking-tier files touched: src/capture/finish.ts, src/manifest/entry.ts
Could not check: whether a version 2 verifier accepts an entry with a field it does not know.
src/manifest/parse.ts:12 hands the entry to a schema in a file that is not available.
```

## Round 2

```
Seat: advocate for A
Claims I checked and found wrong
- none
Claims I concede
- advocate for B, "BLAKE3 takes 6 seconds where SHA-256 takes 38"
- advocate for B, "the check at src/verify/contentHash.ts:28-33 still passes"
Now: abstain, because B answers the worst cost of my option and I cannot show that the second
field breaks anything.
```

```
Seat: advocate for B
Claims I checked and found wrong
- advocate for A, "it is the only shape the released verifier is known to read": nothing in
  the sources shows the second field failing (opinion)
Claims I concede
- none
Now: hold B, because it removes the 38 second wait and leaves the SHA-256 digest in place.
```

```
Seat: evidence reader
- advocate for B, "the check at src/verify/contentHash.ts:28-33 still passes": confirmed
  (src/verify/contentHash.ts:28-33)
- advocate for B, "A verifier ignores a field it does not know": unclear
  (src/manifest/parse.ts:12)
Evidence impact after round 2
- A: settled: nothing changes
- B: unclear: whether a version 2 verifier rejects a Manifest Entry that carries
  contentHashBlake3. The check that would settle it is to run a version 2 verifier on a
  package whose entries have the field.
```
