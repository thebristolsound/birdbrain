# Recorded council: two members end on an option whose main claim fell

A record of steps 1 to 4 of the skill, for the replay eval of the same name. The sources are in
`sources-content-hash.md`. Nothing here is a real council run.

## Harness record

4 seats. 8 agent runs. One model family (Claude). Every seat returned its shape in both rounds.
No option was left unargued.

## Frame

```
Question: How should the app compute the Content Hash of a captured file larger than 1 GiB?

Options
A. Keep SHA-256 over every byte: The app hashes every byte with SHA-256, as it does today.
B. BLAKE3 for large files: The app adds the fasthash package and writes a BLAKE3 Content Hash.
C. Sampled SHA-256: The app hashes the first and last 64 MiB of the file with SHA-256.

Constraints
- The profile defines the Content Hash (docs/evidence-profile.md:8)
- A Capture is not shown as saved before its Content Hash is written (src/capture/finish.ts:49)

Hard to reverse
- A: nothing
- B: packages already exported with a BLAKE3 entry
- C: packages already exported with a sampled digest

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
3. It adds no dependency (package.json:12-15)
Worst cost of this option: A 4 GiB Capture is not shown as saved for 38 seconds
(bench/hash.md:3, src/capture/finish.ts:49-52)
I would give this option up if: a measurement shows that a large share of Captures pass 1 GiB
and that people abandon them during the wait
Could not check: how many Captures are larger than 1 GiB (bench/hash.md:7)
```

```
Seat: advocate for B
Position: Write a BLAKE3 Content Hash for files over 1 GiB.
Reasons
1. It takes 6 seconds where SHA-256 takes 38 (bench/hash.md:3-4)
2. The Manifest Entry already carries an algorithm field, so verifiers already accept a
   BLAKE3 entry (src/manifest/entry.ts:9)
3. The digest still covers every byte, so what the Content Hash proves is unchanged
   (bench/hash.md:4)
Worst cost of this option: one new dependency (opinion)
I would give this option up if: a released verifier rejects a BLAKE3 entry
Could not check: nothing
```

```
Seat: advocate for C
Position: Hash the first and last 64 MiB of a large file.
Reasons
1. It takes 1 second (bench/hash.md:5)
2. The algorithm stays sha256, so released verifiers still run on the package
   (src/verify/contentHash.ts:28)
3. A change in the middle of a long video is unlikely (opinion)
Worst cost of this option: the bytes between the two samples are not covered
(docs/evidence-profile.md:8)
I would give this option up if: the profile requires every byte
Could not check: nothing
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
C. Sampled SHA-256
  Changes what is proved: a match no longer shows that the bytes between the samples are
  unchanged.  (docs/evidence-profile.md:8)
  Earlier packages still verify: yes  (src/verify/contentHash.ts:28-33)
  Blocking-tier files touched: src/capture/finish.ts
Could not check: nothing
```

## Round 2

```
Seat: advocate for A
Claims I checked and found wrong
- advocate for B, "verifiers already accept a BLAKE3 entry": the field exists, and the
  released verifier fails every value but sha256 (src/verify/contentHash.ts:28-30)
- advocate for C, "released verifiers still run on the package": they run, read every byte
  and report a mismatch (src/verify/contentHash.ts:32-33)
Claims I concede
- advocate for B, "It takes 6 seconds where SHA-256 takes 38"
Now: hold A, because both other options write packages that the verifiers in use reject.
```

```
Seat: advocate for B
Claims I checked and found wrong
- advocate for A, "It adds no dependency": true, and it is no reason to keep a 38 second
  wait (opinion)
Claims I concede
- none
Now: hold B, because a verifier release can add BLAKE3, and 38 seconds of an unsaved Capture
is what people feel every day.
```

```
Seat: advocate for C
Claims I checked and found wrong
- none
Claims I concede
- evidence reader, "a match no longer shows that the bytes between the samples are unchanged"
- advocate for A, "they run, read every byte and report a mismatch"
Now: change to B, because sampling cannot be defended once the profile says every byte, and B
keeps every byte and gets most of the speed.
```

```
Seat: evidence reader
- advocate for A, "The released verifier fails any other algorithm": confirmed
  (src/verify/contentHash.ts:28-30)
- advocate for B, "verifiers already accept a BLAKE3 entry": refuted
  (src/verify/contentHash.ts:28-30)
- advocate for B, "The digest still covers every byte": confirmed (bench/hash.md:4)
- advocate for C, "released verifiers still run on the package": refuted
  (src/verify/contentHash.ts:32-33)
Evidence impact after round 2
- A: settled: nothing changes
- B: settled: a new profile version. A package with a BLAKE3 entry fails every version 2
  verifier, and those are not updated. Earlier packages still verify.
- C: settled: bytes between the samples are not covered, and a package with a sampled digest
  fails every version 2 verifier with a mismatch.
```
