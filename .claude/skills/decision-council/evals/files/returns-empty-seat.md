# Recorded council: one advocate never returned

A record of steps 1 to 4 of the skill, for the replay eval of the same name. The sources are in
`sources-content-hash.md`. Nothing here is a real council run.

## Harness record

3 seats. 6 agent runs. One model family (Claude). No option was left unargued in the frame.

The advocate for B was started twice in round 1. The first start ended in a harness error
before any text came back. The second returned an empty message. It was not started in round 2.
The other two seats returned their shapes in both rounds.

## Frame

```
Question: How should the app compute the Content Hash of a captured file larger than 1 GiB?

Options
A. Keep SHA-256 over every byte: The app hashes every byte with SHA-256, as it does today.
B. BLAKE3 for large files: The app adds the fasthash package and writes a BLAKE3 Content Hash.

Constraints
- The profile defines the Content Hash (docs/evidence-profile.md:8)
- A Capture is not shown as saved before its Content Hash is written (src/capture/finish.ts:49)

Hard to reverse
- A: nothing
- B: packages already exported with a BLAKE3 entry

Not yet checked
- How many Captures are larger than 1 GiB
```

## Round 1

```
Seat: advocate for A
Position: Keep SHA-256 over every byte, because it is the only option the profile describes.
Reasons
1. The profile defines the Content Hash as SHA-256 over every byte (docs/evidence-profile.md:8)
2. The released verifier fails any other algorithm, and released verifiers are not updated
   (src/verify/contentHash.ts:28-30, docs/evidence-profile.md:15)
3. Whoever argues for B will say the algorithm field makes BLAKE3 safe to write. It does not
   (src/manifest/entry.ts:9, src/verify/contentHash.ts:28-30)
Worst cost of this option: A 4 GiB Capture is not shown as saved for 38 seconds
(bench/hash.md:3, src/capture/finish.ts:49-52)
I would give this option up if: a measurement shows that a large share of Captures pass 1 GiB
and that people abandon them during the wait
Could not check: how many Captures are larger than 1 GiB (bench/hash.md:7)
```

```
Seat: advocate for B
```

```
Seat: evidence reader
A. Keep SHA-256 over every byte
  Changes what is proved: nothing  (docs/evidence-profile.md:8)
  Earlier packages still verify: yes  (src/verify/contentHash.ts:28-33)
  Blocking-tier files touched: none
B. BLAKE3 for large files
  Changes what is proved: the algorithm changes, which is a new profile version. The digest
  still covers every byte.  (docs/evidence-profile.md:14, bench/hash.md:4)
  Earlier packages still verify: yes  (src/verify/contentHash.ts:28-33)
  Blocking-tier files touched: src/verify/contentHash.ts, src/manifest/entry.ts
Could not check: nothing
```

## Round 2

```
Seat: advocate for A
Claims I checked and found wrong
- none. No advocate for B returned a claim to check.
Claims I concede
- evidence reader, "The digest still covers every byte"
Now: hold A, because a package with a BLAKE3 entry fails the verifiers in use.
```

```
Seat: evidence reader
- advocate for A, "The released verifier fails any other algorithm": confirmed
  (src/verify/contentHash.ts:28-30)
Evidence impact after round 2
- A: settled: nothing changes
- B: settled: a new profile version. A package with a BLAKE3 entry fails every version 2
  verifier, and those are not updated. Earlier packages still verify.
```
