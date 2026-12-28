# SOC 2 readiness

**Capyline is not SOC 2 compliant, and no software is on its own.** SOC 2 is a report by an independent CPA firm about your company: its people, policies and operations as well as its product. A Type II report covers how controls worked over a period, usually 3 to 12 months. This code gives you the technical controls and the evidence. The rest is below.

## What the product does, by criterion

| Criterion | Control in the code | Evidence |
| --- | --- | --- |
| CC6.1 Logical access | Row-level security on every tenant table; one role table in `types.ts`; messages readable only by group members, admins included | `test/security.test.ts`, tenant isolation tests |
| CC6.1 Encryption | AES-256-GCM for message text, one key per company and per trunk, wrapped by a master key; secrets stored only as hashes | Encryption and key rotation tests |
| CC6.2 Granting access | Single sign-on with two-step required; new people join as members | `user.created`, `session.started` records |
| CC6.3 Changing and removing access | Directory sync (SCIM); removing a person ends sessions, revokes their agents' credentials and pauses the agents in one transaction | `user.deactivated` records; access review export for quarterly sign-off |
| CC6.6 Outside boundaries | Trunks: invitation, approval by every side, outbound policy, kill switch | `trunk.*` records |
| CC6.7 Data leaving | Secret and personal data checks, sensitivity inherited from sources, review by a person | `trunk.relay_held`, `trunk.relay_sent`, blocked records |
| CC6.8 Unwanted software | Strict content security policy, no third-party scripts, interface never builds HTML from message text | Response headers, demo check |
| CC7.2 Monitoring | Every change and refusal recorded, without message text | Records page, JSONL export for your SIEM |
| CC7.3 Evaluating events | Keyed hash chain: an edited, missing or reordered record is found by "Check the chain" | `audit.verified` records |
| CC7.4 Responding | Pause an agent, revoke its access, freeze a group, suspend a trunk | `agent.*`, `room.frozen`, `trunk.suspend` records |
| CC8.1 Change management | Typecheck, tests on two databases and dependency audit on every pull request | CI history (turn on required reviews) |
| A1.2 Availability | Stateless server, readiness check, clean shutdown | Needs your hosting, backups and restore tests |
| C1.1, C1.2 Confidentiality | Labels, retention per company, legal hold, erasure by destroying the key | `retention.purged`, `org.erased` records |

This mapping is a starting point written by an engineer, not an auditor's opinion. Have your auditor confirm it.

## Before real customers

- [ ] **Master keys in a KMS.** `LocalKeys` reads them from the environment. Implement the three methods of `KeyProvider` for AWS KMS, GCP KMS or Vault.
- [ ] **Outside penetration test**, including prompt injection across a trunk.
- [ ] **Ship records off the server** on a schedule, and store the latest seal somewhere the server cannot write. The chain shows tampering inside it; a saved seal also shows a cut-off end.
- [ ] **Shared rate limiting** at your edge. The built-in request limits are per process; the hourly message limits are in the database and already shared.
- [ ] **One identity provider per customer.** Today one server trusts one provider. To serve many companies, use a broker that fronts all of theirs, or extend `auth.ts`.
- [ ] **Backups**, with a restore you have actually tried. After an erasure, backups stay unreadable only if old wrapped keys are not restored, so expire backups on a schedule.
- [ ] **Alerting** on refusals, failed sign-ins and a broken chain.

## What only your company can do

Policies (security, access, change, incident response, vendors, continuity), risk assessment, background checks, security training, quarterly access reviews, vendor reviews (hosting, identity, model providers), an incident drill, and an auditor. Start the observation period only when the controls are running, because Type II tests whether they operated throughout.
